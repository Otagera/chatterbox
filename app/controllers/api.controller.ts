import { NextFunction, Request, Response } from "express";
import express from "express";
import Router from "express-promise-router";
import { ZodError, z } from "zod";

import { services } from "../config/db";
import { ILog } from "../interfaces";
import { AppKey, AppKeyStatus, IssueStatus, User } from "../entities";
import { HTTPError } from "../utils/error.util";
import constantsUtil from "../utils/constants.util";
import { apiAuthMiddleware } from "../middlewares/auth.middleware";
import { decryptObj, encrypt, encryptObj } from "../utils/security.util";
import { validateSpec } from "../utils/validate.util";
import { Grouping, groupingFor } from "../issues/fingerprint";
import { recordIssues } from "../issues/issue.service";
import { bundlePath, listSourceMaps, saveSourceMap } from "../sourcemaps/store";
import {
	OTPService,
	createApplication,
	generateSaveAndSendOTP,
	issueApiSession,
	rotateApiSecret,
	userForApiSession,
} from "./services";
import logger from "../utils/logger.util";

const { HTTP_STATUS_CODES } = constantsUtil;
const router = Router();

const Keys = z.union([z.string(), z.number(), z.symbol()]);
const AnyObject = z.record(Keys, z.unknown());
const logSpec = z.object({
	level: z.string(),
	name: z.string(),
	context: z.union([AnyObject.optional(), z.string()]).optional(),
	time: z.union([z.date(), z.number()]),
	data: z.union([AnyObject, z.string()]).optional(),
	traceId: z.string().optional(),
	request: z.union([
		z
			.object({
				id: z.string(),
				method: z.string(),
				url: z.string(),
				query: AnyObject.optional(),
				params: AnyObject.optional(),
				headers: z.string().optional(),
				remoteAddress: z.string().optional(),
				remotePort: z.string().optional(),
			})
			.optional(),
		z.string(),
	]),
	response: z.union([
		z
			.object({
				statusCode: z.number(),
				headers: z.string(),
			})
			.optional(),
		z.string(),
	]),
	error: z
		.object({
			type: z.string().optional(),
			message: z.string().optional(),
			stack: z.string().optional(),
		})
		.optional(),
	// Accepts a number of ms, a Date, or a string like "42ms"; normalized to a
	// number before storage so latency can be aggregated.
	timeTaken: z.union([z.date(), z.number(), z.string()]).optional(),
	// Version of the sending app (e.g. a git sha): shows which deploy an
	// error first appeared in.
	release: z.string().max(100).optional(),
	// Optional custom grouping, e.g. ["payments", "timeout"]: errors with the
	// same value become one issue whatever their stack says.
	fingerprint: z.union([z.string(), z.array(z.string())]).optional(),
	key: z.string(),
	appName: z.string(),
});

/**
 * Normalizes a log before storage so it can be aggregated later:
 * - `request`/`response` sent as JSON strings become objects, letting Mongo
 *   group on `request.url` and `response.statusCode` for endpoint metrics.
 * - `timeTaken` becomes a number of milliseconds.
 * Values that don't parse are left untouched rather than dropped.
 */
const normalizeLogForStorage = <T extends Record<string, any>>(log: T): T => {
	for (const field of ["request", "response"] as const) {
		const value = log[field];
		if (typeof value === "string") {
			try {
				const parsed = JSON.parse(value);
				if (parsed && typeof parsed === "object") {
					(log as Record<string, any>)[field] = parsed;
				}
			} catch {
				/* not JSON — keep the original string */
			}
		}
	}

	const taken = log.timeTaken;
	if (typeof taken === "string") {
		const ms = parseFloat(taken);
		if (!Number.isNaN(ms)) (log as Record<string, any>).timeTaken = ms;
	} else if (taken instanceof Date) {
		(log as Record<string, any>).timeTaken = taken.getTime();
	}

	return log;
};

type LogInput = z.infer<typeof logSpec>;

/**
 * Stores a batch of logs for one app: encrypts `data`, works out which
 * issue each error belongs to, then updates the issues. Grouping is
 * best-effort: if it fails the logs are still stored.
 */
export const storeLogs = async (appName: string, logs: LogInput[]) => {
	const grouped: { grouping: Grouping; entity: { id?: string }; level: string; release?: string }[] = [];

	for (const log of logs) {
		const grouping = groupingFor({
			level: String(log.level).toLowerCase(),
			key: log.key,
			error: log.error,
			fingerprint: log.fingerprint,
		});
		if (log.data) {
			log.data =
				typeof log.data === "string" ? encrypt(log.data, appName) : encryptObj(log.data, appName);
		}
		// The stored fingerprint is always ours (a hash), never the raw value sent.
		const entity = services.logs.create({
			...normalizeLogForStorage(log),
			fingerprint: grouping?.fingerprint,
		} as unknown as ILog);
		if (grouping) {
			grouped.push({ grouping, entity, level: String(log.level).toLowerCase(), release: log.release });
		}
	}
	await services.em.flush();

	try {
		await recordIssues(
			appName,
			grouped.map((g) => ({
				grouping: g.grouping,
				logId: String(g.entity?.id ?? ""),
				level: g.level,
				release: g.release,
			}))
		);
	} catch (error) {
		logger.error({ appName, error }, "ISSUE-GROUPING-FAILED");
	}
};

/**
 * @route POST /logs
 * @description Creates a single log entry. Requires authentication.
 * Encrypts log data if an appKey is found.
 */
router.post("/logs", apiAuthMiddleware, async (req: Request, res: Response) => {
	try {
		const logParam = req.body?.log;
		type specType = z.infer<typeof logSpec>;
		const log = validateSpec<specType>(logSpec, logParam);
		const appKey = req.appKey!;

		await storeLogs(appKey.appName, [log]);
		logger.info({ appName: appKey?.appName }, "LOG-INGESTION-SUCCESS");
		return res
			.status(HTTP_STATUS_CODES.OK)
			.json({ success: true, message: "Logged successfully" });
	} catch (error) {
		logger.error(
			{ appName: req.appKey?.appName, error },
			"LOG-INGESTION-FAILED"
		);
		if (error instanceof HTTPError) {
			return res.status(error?.statusCode).json({
				success: false,
				message: error?.message,
			});
		} else if (error instanceof ZodError) {
			return res.status(HTTP_STATUS_CODES.BAD_REQUEST).json({
				success: false,
				message: JSON.parse(error?.message),
			});
		} else {
			return res.status(HTTP_STATUS_CODES.BAD_REQUEST).json({
				success: false,
				message: "Invalid API secret",
			});
		}
	}
});

/**
 * @route POST /logs/bulk
 * @description Creates multiple log entries from an array of logs.
 */
router.post(
	"/logs/bulk",
	apiAuthMiddleware,
	async (req: Request, res: Response) => {
		try {
			const logsParam = req.body?.logs;
			const logsSpec = z.array(logSpec);
			type specType = z.infer<typeof logsSpec>;
			const logs = validateSpec<specType>(logsSpec, logsParam);

			const appKey = req.appKey!;

			await storeLogs(appKey.appName, logs);

			// I am commenting this out because it creates a circular logging call.
			// logger.info(
			// 	{ appName: appKey?.appName, count: logs.length },
			// 	"BULK-LOG-INGESTION-SUCCESS"
			// );
			return res
				.status(HTTP_STATUS_CODES.OK)
				.json({ success: true, message: "Bulk Logs successfully" });
		} catch (error) {
			logger.error(
				{ appName: req.appKey?.appName, error },
				"BULK-LOG-INGESTION-FAILED"
			);
			if (error instanceof HTTPError) {
				return res.status(error?.statusCode).json({
					success: false,
					message: error?.message,
				});
			} else if (error instanceof ZodError) {
				return res.status(HTTP_STATUS_CODES.BAD_REQUEST).json({
					success: false,
					message: JSON.parse(error?.message),
				});
			} else {
				return res.status(HTTP_STATUS_CODES.BAD_REQUEST).json({
					success: false,
					message: "Invalid API secret",
				});
			}
		}
	}
);

/**
 * @route GET /logs
 * @description Reads this app's logs back, newest first, with `data`
 * decrypted. Same auth as ingestion (Bearer secret + appName header), so a
 * service can check its own wiring from a terminal.
 *
 * Query: `since` (ISO date, epoch ms, or a duration such as 15m / 2h / 7d;
 * default 1h), `level`, `key` (exact), `traceId`, `fingerprint` (an issue's
 * events), `limit` (1-200, default 50),
 * `cursor` (the previous page's `nextCursor`).
 */
const DURATION_RE = /^(\d+)(m|h|d)$/;
const DURATION_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const parseSince = (since?: string): Date => {
	if (!since) return new Date(Date.now() - DURATION_MS.h);
	const rel = DURATION_RE.exec(since);
	if (rel) return new Date(Date.now() - Number(rel[1]) * DURATION_MS[rel[2]]);
	const asDate = /^\d+$/.test(since) ? new Date(Number(since)) : new Date(since);
	if (Number.isNaN(asDate.getTime())) {
		throw new HTTPError({
			statusCode: HTTP_STATUS_CODES.BAD_REQUEST,
			message: "since must be an ISO date, epoch milliseconds, or a duration like 15m, 2h, 7d.",
		});
	}
	return asDate;
};

router.get("/logs", apiAuthMiddleware, async (req: Request, res: Response) => {
	try {
		const spec = z.object({
			since: z.string().optional(),
			level: z.string().optional(),
			key: z.string().optional(),
			traceId: z.string().optional(),
			fingerprint: z.string().optional(),
			limit: z.coerce.number().int().min(1).max(200).default(50),
			cursor: z.string().optional(),
		});
		type specType = z.infer<typeof spec>;
		const query = validateSpec<specType>(spec, req.query);
		const appName = req.appKey!.appName;

		const where: Record<string, any> = {
			appName,
			createdAt: { $gte: parseSince(query.since) },
		};
		if (query.level) where.level = query.level;
		if (query.key) where.key = query.key;
		if (query.traceId) where.traceId = query.traceId;
		if (query.fingerprint) where.fingerprint = query.fingerprint;

		const page = await services.logs.findByCursor(where, {
			first: query.limit,
			after: query.cursor,
			orderBy: { createdAt: "desc" },
		});

		const logs = page.items.map((log) => {
			let data: unknown = log.data;
			if (typeof data === "string") {
				try {
					data = decryptObj(data, appName);
				} catch {
					data = { decryption_error: "Could not decrypt data." };
				}
			}
			return {
				id: log.id,
				time: log.time,
				createdAt: log.createdAt,
				level: log.level,
				key: log.key,
				name: log.name,
				data,
				context: log.context,
				traceId: log.traceId,
				request: log.request,
				response: log.response,
				timeTaken: log.timeTaken,
				error: log.error,
				release: log.release,
				fingerprint: log.fingerprint,
			};
		});

		return res.status(HTTP_STATUS_CODES.OK).json({
			success: true,
			count: logs.length,
			logs,
			nextCursor: page.hasNextPage ? page.endCursor : null,
		});
	} catch (error) {
		if (error instanceof HTTPError) {
			return res
				.status(error.statusCode)
				.json({ success: false, message: error.message });
		}
		if (error instanceof ZodError) {
			return res
				.status(HTTP_STATUS_CODES.BAD_REQUEST)
				.json({ success: false, message: JSON.parse(error.message) });
		}
		logger.error({ appName: req.appKey?.appName, error }, "LOG-READ-FAILED");
		return res
			.status(HTTP_STATUS_CODES.SERVER_ERROR)
			.json({ success: false, message: "Could not read logs." });
	}
});

/**
 * @route GET /issues
 * @description This app's issues (grouped errors), most recently seen
 * first. Same auth as /logs. Query: `status` (unresolved | resolved |
 * ignored | all; default unresolved), `limit` (1-100, default 25).
 * Each issue's events can be read with GET /logs and its `fingerprint`.
 */
router.get("/issues", apiAuthMiddleware, async (req: Request, res: Response) => {
	try {
		const query = z
			.object({
				status: z.enum(["unresolved", "resolved", "ignored", "all"]).default("unresolved"),
				limit: z.coerce.number().int().min(1).max(100).default(25),
			})
			.parse(req.query);
		const appName = req.appKey!.appName;
		const issues = await services.issues.find(
			query.status === "all" ? { appName } : { appName, status: query.status as IssueStatus },
			{ orderBy: { lastSeen: "desc" }, limit: query.limit }
		);
		return res.status(HTTP_STATUS_CODES.OK).json({
			success: true,
			count: issues.length,
			issues: issues.map((i) => ({
				id: i.id,
				title: i.title,
				culprit: i.culprit,
				level: i.level,
				status: i.status,
				count: i.count,
				firstSeen: i.firstSeen,
				lastSeen: i.lastSeen,
				firstRelease: i.firstRelease,
				lastRelease: i.lastRelease,
				regressions: i.regressions,
				fingerprint: i.fingerprint,
			})),
		});
	} catch (error) {
		return sendError(res, error, "Could not read issues.");
	}
});

/**
 * @route POST /sourcemaps?release=…&file=…
 * @description Uploads the source map for one bundle file of one release,
 * so browser errors from it show your original code. Body: the map itself,
 * sent as application/octet-stream (up to 60 MB). `file` is the bundle's
 * path as served, e.g. assets/index-3f9a1c2b.js (a trailing .map is
 * dropped). Uploading the same release and file again replaces it. Maps of
 * all but the 10 most recent releases are deleted.
 */
router.post(
	"/sourcemaps",
	apiAuthMiddleware,
	express.raw({ type: () => true, limit: "60mb" }),
	async (req: Request, res: Response) => {
		try {
			const { release, file } = z
				.object({ release: z.string().min(1).max(100), file: z.string().min(1).max(500) })
				.parse(req.query);
			const path = bundlePath(file).replace(/\.map$/, "");
			if (!path) throw new HTTPError({ statusCode: HTTP_STATUS_CODES.BAD_REQUEST, message: "file must be a bundle path." });
			// Small JSON bodies were already parsed by the app-wide JSON parser.
			const json = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : JSON.stringify(req.body);
			try {
				await saveSourceMap(req.appKey!.appName, release, path, json);
			} catch (error) {
				throw new HTTPError({
					statusCode: HTTP_STATUS_CODES.BAD_REQUEST,
					message: `Not a usable source map: ${(error as Error).message}`,
				});
			}
			logger.info({ appName: req.appKey!.appName, release, file: path, bytes: json.length }, "SOURCEMAP-UPLOADED");
			return res.status(HTTP_STATUS_CODES.CREATED).json({ success: true, release, file: path, size: json.length });
		} catch (error) {
			return sendError(res, error, "Could not store the source map.");
		}
	}
);

/** @route GET /sourcemaps @description Releases with uploaded maps, newest first. */
router.get("/sourcemaps", apiAuthMiddleware, async (req: Request, res: Response) => {
	const releases = await listSourceMaps(req.appKey!.appName);
	return res.status(HTTP_STATUS_CODES.OK).json({ success: true, releases });
});

/* ============================================================
   Account & app management (for scripts and CLIs)

   1. POST /users/login {email}        → emails a 6-digit code
   2. POST /users/otp {email, otp}     → { loginToken, expiresAt, apps }
   3. With "Authorization: Bearer <loginToken>":
      GET  /users/apps                  → your apps
      POST /users/apps {appName}        → creates an app, returns apiSecret
      POST /users/apps/:appName/secret  → new apiSecret (old one stops working)
   ============================================================ */

const sendError = (res: Response, error: unknown, fallback: string) => {
	if (error instanceof HTTPError) {
		return res.status(error.statusCode).json({ success: false, message: error.message });
	}
	if (error instanceof ZodError) {
		return res
			.status(HTTP_STATUS_CODES.BAD_REQUEST)
			.json({ success: false, message: error.errors.map((e) => e.message).join(", ") });
	}
	// Anything else is internal: log it, don't echo it.
	logger.error({ error }, "API-REQUEST-FAILED");
	return res.status(HTTP_STATUS_CODES.SERVER_ERROR).json({ success: false, message: fallback });
};

/** Requires a sign-in token from POST /users/otp; sets req.apiUser. */
const apiUserMiddleware = async (req: Request, res: Response, next: NextFunction) => {
	const [scheme, token] = (req.headers.authorization || "").split(" ");
	const user = scheme === "Bearer" && token ? await userForApiSession(token) : null;
	if (!user) {
		return res.status(HTTP_STATUS_CODES.UNAUTHORIZED).json({
			success: false,
			message: "Sign in first: POST /api/users/login, then /api/users/otp.",
		});
	}
	req.apiUser = user;
	return next();
};

/**
 * @route POST /users/login
 * @description Emails a sign-in code. The reply is the same whether or not
 * the account exists, so it can't be used to probe for users.
 */
router.post("/users/login", async (req: Request, res: Response) => {
	try {
		const { email } = validateSpec<{ email: string }>(
			z.object({ email: z.string().email() }),
			req.body
		);
		let user = await services.users.findOne({ email });
		if (!user) {
			user = new User(email);
			services.em.persist(user);
			await services.em.flush();
		}
		await generateSaveAndSendOTP(user, "Chatterbox");

		logger.info({ email }, "API-LOGIN-INITIATED");
		return res.status(HTTP_STATUS_CODES.OK).json({
			success: true,
			message: `If ${email} can receive mail, a sign-in code is on its way.`,
		});
	} catch (error) {
		logger.error({ email: req.body?.email, error }, "API-LOGIN-INITIATION-FAILED");
		return sendError(res, error, "Could not start sign-in.");
	}
});

/**
 * @route POST /users/otp
 * @description Exchanges the emailed code for a one-hour sign-in token.
 */
router.post("/users/otp", async (req: Request, res: Response) => {
	try {
		const { email, otp } = validateSpec<{ email: string; otp: string }>(
			z.object({ email: z.string().email(), otp: z.string() }),
			req.body
		);
		await OTPService({ email, otp });
		const user = await services.users.findOneOrFail({ email });
		const { token, expiresAt } = await issueApiSession(user);
		const apps = await services.appKeys.find({ user });

		logger.info({ email }, "API-OTP-VERIFICATION-SUCCESS");
		return res.status(HTTP_STATUS_CODES.OK).json({
			success: true,
			loginToken: token,
			expiresAt,
			apps: apps.map((a) => a.appName),
		});
	} catch (error) {
		logger.warn({ email: req.body?.email, reason: (error as Error)?.message }, "API-OTP-VERIFICATION-FAILED");
		// OTPService only throws user-facing messages (invalid/expired/locked).
		return res.status(HTTP_STATUS_CODES.UNAUTHORIZED).json({
			success: false,
			message: (error as Error)?.message || "Invalid OTP",
		});
	}
});

/** @route GET /users/apps @description Lists the signed-in user's apps. */
router.get("/users/apps", apiUserMiddleware, async (req: Request, res: Response) => {
	const apps = await services.appKeys.find({ user: req.apiUser! }, { orderBy: { createdAt: "asc" } });
	return res.status(HTTP_STATUS_CODES.OK).json({
		success: true,
		apps: apps.map((a) => ({ appName: a.appName, status: a.status, createdAt: a.createdAt })),
	});
});

/** @route POST /users/apps @description Creates an app and returns its API secret. */
router.post("/users/apps", apiUserMiddleware, async (req: Request, res: Response) => {
	try {
		const { appName, apiSecret } = await createApplication({
			email: req.apiUser!.email,
			appName: req.body?.appName,
		});
		logger.info({ appName, email: req.apiUser!.email }, "API-APP-CREATION-SUCCESS");
		return res.status(HTTP_STATUS_CODES.CREATED).json({
			success: true,
			message: `Application: ${appName} has been created`,
			apiSecret,
		});
	} catch (error) {
		return sendError(res, error, "Could not create the application.");
	}
});

/**
 * @route POST /users/apps/:appName/secret
 * @description Issues a new API secret for one of your apps (re-enabling it
 * if it was revoked). The previous secret stops working at once.
 */
router.post(
	"/users/apps/:appName/secret",
	apiUserMiddleware,
	async (req: Request, res: Response) => {
		const appKey = await services.appKeys.findOne({
			appName: req.params.appName,
			user: req.apiUser!,
		});
		if (!appKey) {
			return res.status(HTTP_STATUS_CODES.NOTFOUND).json({
				success: false,
				message: `You have no application named ${req.params.appName}.`,
			});
		}
		const apiSecret = await rotateApiSecret(appKey);
		return res.status(HTTP_STATUS_CODES.CREATED).json({
			success: true,
			message: `Application: ${appKey.appName} has a new API secret`,
			apiSecret,
		});
	}
);

/* ============================================================
   Calls made with an app's own secret
   ============================================================ */

/**
 * @route POST /apps/authorize
 * @description Rotates the calling app's API secret and returns the new one.
 * Authenticated with the current secret; the old one stops working at once.
 */
router.post(
	"/apps/authorize",
	apiAuthMiddleware,
	async (req: Request, res: Response) => {
		const apiSecret = await rotateApiSecret(req.appKey as AppKey);
		return res.status(HTTP_STATUS_CODES.CREATED).json({
			success: true,
			message: `Application: ${req.appKey!.appName} has a new API secret`,
			apiSecret,
		});
	}
);

/**
 * @route POST /apps/verify
 * @description Checks a secret without sending a log: same headers as
 * ingestion. 200 if it works, 401 (with the reason) if not.
 */
router.post("/apps/verify", apiAuthMiddleware, async (req: Request, res: Response) => {
	return res.status(HTTP_STATUS_CODES.OK).json({
		success: true,
		message: `API secret is valid for ${req.appKey!.appName}`,
	});
});

/**
 * @route POST /apps/revoke
 * @description Revokes the calling app's own API secret (authenticated with
 * that secret). Issue a new one from the dashboard or
 * POST /users/apps/:appName/secret.
 */
router.post(
	"/apps/revoke",
	apiAuthMiddleware,
	async (req: Request, res: Response) => {
		const appKey = req.appKey!;
		appKey.status = AppKeyStatus.DISABLED;
		await services.em.flush();

		logger.warn({ appName: appKey.appName }, "API-APP-REVOCATION-SUCCESS");
		return res.status(HTTP_STATUS_CODES.OK).json({
			success: true,
			message: `Application: ${appKey.appName} has been revoked`,
		});
	}
);

export const APIController = router;
