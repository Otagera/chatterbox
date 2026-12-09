/**
 * Error events from web pages.
 *
 * An app secret can't go into a web page: anyone could view-source it, and
 * app secrets can read logs back. So browsers use a separate *browser key*
 * (chbxpk_…) that is public by design and limited in three ways:
 *   1. It can only write, and only error-shaped events (no reading).
 *   2. It's accepted only from the origins listed on the app. Browsers
 *      always send the page's real Origin header and page scripts can't
 *      change it, so another website can't use your key from its pages.
 *      (A script outside a browser can fake the header; that's why the key
 *      can't do anything worth stealing.)
 *   3. It's rate limited per key and per visitor.
 *
 * The key goes in the URL rather than a header so pages can send with
 * navigator.sendBeacon (no custom headers), which still gets through while
 * the page is closing. Bodies arrive as text/plain for the same reason:
 * text/plain POSTs skip the CORS preflight request.
 */
import express, { NextFunction, Request, Response } from "express";
import Router from "express-promise-router";
import { ZodError, z } from "zod";

import { services } from "../config/db";
import config from "../config/config";
import { AppKey, AppKeyStatus } from "../entities";
import logger from "../utils/logger.util";
import { browserLimiter } from "../utils/rateLimiter.util";
import { storeLogs } from "./api.controller";
import { symbolicateStack } from "../sourcemaps/store";

const router = Router();

export const MAX_EVENTS_PER_REQUEST = 20;
const MAX_DATA_CHARS = 4000;

const browserEvent = z.object({
	level: z.enum(["fatal", "error", "warn", "info"]).default("error"),
	type: z.string().max(200).optional(),
	message: z.string().max(2000).optional(),
	stack: z.string().max(16_000).optional(),
	key: z
		.string()
		.regex(/^[\w.:-]{1,64}$/, "key may only contain letters, numbers and _ . : -")
		.optional(),
	url: z.string().max(2000).optional(),
	release: z.string().max(100).optional(),
	fingerprint: z
		.union([z.string().max(200), z.array(z.string().max(200)).max(10)])
		.optional(),
	data: z
		.record(z.string(), z.unknown())
		.refine((d) => JSON.stringify(d).length <= MAX_DATA_CHARS, `data must be under ${MAX_DATA_CHARS} characters`)
		.optional(),
});
const browserBatch = z.object({
	events: z.array(browserEvent).min(1).max(MAX_EVENTS_PER_REQUEST),
});
export type BrowserEvent = z.infer<typeof browserEvent>;

/** "https://Site.test:443/x" → "https://site.test". Null if not a URL. */
export const normalizeOrigin = (value: string): string | null => {
	try {
		const u = new URL(value.trim());
		if (u.protocol !== "http:" && u.protocol !== "https:") return null;
		return u.origin;
	} catch {
		return null;
	}
};

/** Page URL without query string or hash: those often carry tokens. */
const pageWithoutQuery = (url?: string) => {
	if (!url) return undefined;
	try {
		const u = new URL(url);
		return `${u.origin}${u.pathname}`;
	} catch {
		return undefined;
	}
};

/** Turns one browser event into the same shape server logs are stored in. */
export const toLog = (e: BrowserEvent, appName: string, userAgent?: string) => {
	const isError = e.level === "error" || e.level === "fatal";
	// captureMessage("…", { level: "info" }) is a message, not an error.
	const hasError = Boolean(e.stack || e.type || (isError && e.message));
	return {
		level: e.level,
		name: "browser",
		key: e.key || (isError ? "BROWSER_ERROR" : "BROWSER_EVENT"),
		appName,
		time: Date.now(),
		// Unencrypted, for display: where and in what browser.
		context: {
			source: "browser",
			page: pageWithoutQuery(e.url),
			userAgent: userAgent?.slice(0, 300),
		},
		// Encrypted at rest like any log's data; the full URL goes here.
		data: {
			...(e.data || {}),
			...(!hasError && e.message ? { message: e.message } : {}),
			...(e.url ? { url: e.url } : {}),
		},
		error: hasError
			? ({ type: e.type, message: e.message, stack: e.stack } as {
					type?: string;
					message?: string;
					stack?: string;
					minifiedStack?: string;
					sourceLine?: string;
			  })
			: undefined,
		release: e.release,
		fingerprint: e.fingerprint,
		request: undefined,
		response: undefined,
	};
};

const reject = (res: Response, status: number, message: string) =>
	res.status(status).json({ success: false, message });

/** Finds the app for a browser key and checks the page's origin against it. */
const browserKeyMiddleware = async (req: Request, res: Response, next: NextFunction) => {
	const appKey = await services.appKeys.findOne({ browserKey: req.params.browserKey });
	if (!appKey || appKey.status !== AppKeyStatus.ACTIVE) {
		return reject(res, 401, "Unknown or disabled browser key.");
	}
	const origin = req.get("Origin");
	const allowed = (appKey.allowedOrigins || []).includes(normalizeOrigin(origin || "") || "");
	if (!allowed) {
		// Rare and useful when setting up, so log it (without the key).
		logger.warn({ appName: appKey.appName, origin }, "BROWSER-ORIGIN-REFUSED");
		return reject(
			res,
			403,
			origin
				? `${origin} is not an allowed origin for this key. Add it on the Issues page under Browser setup.`
				: "Browser keys only work from web pages (no Origin header was sent)."
		);
	}
	// Allowed: let the page read our response (for fetch; beacons ignore it).
	res.setHeader("Access-Control-Allow-Origin", origin!);
	res.setHeader("Vary", "Origin");
	req.appKey = appKey as AppKey;
	return next();
};

/**
 * Preflight, for pages that send application/json instead of text/plain.
 * Answers for any origin: the POST itself does the real origin check, and
 * the preflight reveals nothing about the key.
 */
router.options("/browser/:browserKey/events", (req: Request, res: Response) => {
	const origin = req.get("Origin");
	if (origin) res.setHeader("Access-Control-Allow-Origin", origin);
	res.setHeader("Vary", "Origin");
	res.setHeader("Access-Control-Allow-Methods", "POST");
	res.setHeader("Access-Control-Allow-Headers", "Content-Type");
	res.setHeader("Access-Control-Max-Age", "86400");
	return res.status(204).end();
});

router.post(
	"/browser/:browserKey/events",
	...(config.env === "test" ? [] : browserLimiter),
	// Beacons send text/plain; parse it as JSON. (JSON bodies were already
	// parsed by the app-wide express.json().)
	express.text({ type: "text/plain", limit: "64kb" }),
	browserKeyMiddleware,
	async (req: Request, res: Response) => {
		try {
			const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body;
			const { events } = browserBatch.parse(body);
			const appName = req.appKey!.appName;
			const ua = req.get("User-Agent");
			const logs = await Promise.all(
				events.map(async (e) => {
					const log = toLog(e, appName, ua);
					// Un-minify BEFORE grouping, so issues group by your real
					// function names. Needs a map uploaded for this release.
					if (log.error?.stack && e.release) {
						try {
							const s = await symbolicateStack(appName, e.release, log.error.stack);
							if (s.mapped) {
								Object.assign(log.error, { minifiedStack: log.error.stack, stack: s.stack, sourceLine: s.sourceLine });
							}
						} catch (error) {
							// A bad map must never cost us the event.
							logger.warn({ appName, release: e.release, reason: (error as Error).message }, "SOURCEMAP-APPLY-FAILED");
						}
					}
					return log;
				})
			);
			await storeLogs(appName, logs as never);
			return res.status(204).end();
		} catch (error) {
			if (error instanceof SyntaxError) return reject(res, 400, "Body must be JSON.");
			if (error instanceof ZodError) {
				return reject(res, 400, error.errors.map((e) => `${e.path.join(".")}: ${e.message}`).join("; "));
			}
			logger.error({ appName: req.appKey?.appName, error }, "BROWSER-INGESTION-FAILED");
			return reject(res, 500, "Could not store events.");
		}
	}
);

export const BrowserController = router;
