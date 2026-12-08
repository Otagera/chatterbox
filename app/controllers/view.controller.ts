import { Request, Response } from "express";
import Router from "express-promise-router";

import fs from "fs";
import path from "path";
import { ZodError, z } from "zod";

import { services } from "../config/db";
import {
	authMiddleware,
	sessionIsVerified,
} from "../middlewares/auth.middleware";

import {
	AlertMetric,
	AlertRule,
	AppKey,
	Issue,
	IssueStatus,
	Log,
	LogRollup,
} from "../entities";
import { setIssueStatus } from "../issues/issue.service";
import { listSourceMaps } from "../sourcemaps/store";
import { createBrowserKey, decryptObj, hashLogintoken, maskKey } from "../utils/security.util";
import config from "../config/config";
import { normalizeOrigin } from "./browser.controller";
import { escapeHtml as esc } from "../utils/html.util";
import logger from "../utils/logger.util";
import {
	OTPService,
	createApplication,
	rotateApiSecret,
	generateSaveAndSendOTP,
	loginService,
} from "./services";
import {
	LogLevelConfigItem,
	LOG_LEVEL_CONFIG,
	KNOWN_LEVEL_KEYS,
	LevelKey,
	LogVolumeAggregate,
	ChartDataset,
	ChartData,
} from "../interfaces/IUtil";
import { validateSpec } from "../utils/validate.util";

const svgPath = path.join(__dirname, "../../../views/assets/copy.svg");
const svgContent = fs.readFileSync(svgPath, "utf8");

const router = Router();
const LIMIT = 20;

// Helper for consistent error message styling
const renderError = (message: string): string => {
	logger.error(message, "UI-RENDER-ERROR");
	return `<div class="cb-error-box">${esc(message)}</div>`;
};

/* ============================================================
   Dashboard data + rendering helpers
   ============================================================ */

// Relative time windows for the range selector, in minutes.
const RANGES: Record<string, number> = { "15m": 15, "1h": 60, "24h": 1440, "7d": 10080 };
const normalizeRange = (r?: unknown) =>
	typeof r === "string" && RANGES[r] ? r : "24h";
const sinceFor = (range: string) => new Date(Date.now() - RANGES[range] * 60_000);

// Charts bucket by hour for short windows and by day for longer ones, so a
// 15-minute range doesn't collapse into a single daily bar.
type BucketUnit = "hour" | "day";
const bucketFor = (range: string): BucketUnit =>
	RANGES[range] <= 1440 ? "hour" : "day";
const bucketLabel = (d: Date | string, unit: BucketUnit) => {
	const iso = new Date(d).toISOString();
	return unit === "hour" ? iso.slice(11, 16) : iso.slice(0, 10);
};

const LEVEL_KEYS = ["info", "warn", "error", "fatal", "debug", "trace"];
const levelClass = (level: string) => {
	const l = String(level || "").toLowerCase();
	return ["info", "warn", "error", "fatal", "debug"].includes(l) ? l : "debug";
};

// Logs written before request/response were stored structured still hold a JSON
// string, so accept either shape.
const tryParseObj = (s?: unknown): any => {
	if (!s) return null;
	if (typeof s === "object") return s;
	if (typeof s !== "string") return null;
	try {
		const parsed = JSON.parse(s);
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
};

const fmtDuration = (t: unknown): string => {
	if (t == null || t === "") return "";
	if (typeof t === "number") return `${t}ms`;
	return String(t);
};

const relTime = (d: Date | string): string => {
	const secs = Math.max(0, Math.floor((Date.now() - new Date(d).getTime()) / 1000));
	if (secs < 60) return `${secs}s ago`;
	const mins = Math.floor(secs / 60);
	if (mins < 60) return `${mins}m ago`;
	const hrs = Math.floor(mins / 60);
	if (hrs < 24) return `${hrs}h ago`;
	return `${Math.floor(hrs / 24)}d ago`;
};

// Where-clause shared by the initial page load and the stream endpoint.
const buildLogFilter = (
	appName: string,
	since: Date,
	level?: string,
	q?: string
) => {
	const filter: Record<string, any> = { appName, createdAt: { $gte: since } };
	if (level && level !== "all" && LEVEL_KEYS.includes(level)) filter.level = level;
	if (q) filter.key = { $re: q };
	return filter;
};

const getLevelCounts = async (appName: string, since: Date) => {
	const rows: { _id: string; n: number }[] = await services.orm.em.aggregate(Log, [
		{ $match: { appName, createdAt: { $gte: since } } },
		{ $group: { _id: "$level", n: { $sum: 1 } } },
	]);
	const counts: Record<string, number> = {};
	let total = 0;
	rows.forEach((r) => {
		counts[r._id] = r.n;
		total += r.n;
	});
	return { counts, total };
};

// Compact inline sparkline (error rate over the last few days) as an SVG string.
const sparklineSVG = (values: number[]): string => {
	const w = 132;
	const h = 30;
	const n = values.length;
	if (n < 2) return "";
	const max = Math.max(...values, 1);
	const pts = values.map((v, i): [number, number] => [
		(i / (n - 1)) * (w - 2) + 1,
		h - 4 - (v / max) * (h - 8),
	]);
	const line = pts
		.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`)
		.join(" ");
	const area = `${line} L${w - 1} ${h} L1 ${h} Z`;
	const [ex, ey] = pts[pts.length - 1];
	return `<svg class="cb-spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" fill="none" aria-hidden="true">
		<path d="${area}" fill="color-mix(in oklab, var(--tone) 14%, transparent)"/>
		<path d="${line}" stroke="var(--tone)" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>
		<circle cx="${ex.toFixed(1)}" cy="${ey.toFixed(1)}" r="2.6" fill="var(--tone)"/>
	</svg>`;
};

// Error-rate percentage at or above which the tile turns red; anything above
// zero but below it is amber, and zero stays neutral.
const ERROR_RATE_ALARM_PCT = 5;
const errorTone = (rate: number): "ok" | "warn" | "err" =>
	rate <= 0 ? "ok" : rate < ERROR_RATE_ALARM_PCT ? "warn" : "err";

const getOverview = async (appName: string, since: Date) => {
	const { counts, total } = await getLevelCounts(appName, since);
	const errors = (counts.error || 0) + (counts.fatal || 0);
	const errorRate = total ? (errors / total) * 100 : 0;
	let sparkData: number[] = [];
	try {
		const er = await aggregateErrorRate(
			appName,
			new Date(Date.now() - 7 * 24 * 60 * 60_000)
		);
		sparkData = (er.datasets?.[0]?.data as number[]) || [];
	} catch {
		/* sparkline is best-effort */
	}
	return {
		total,
		counts,
		errors,
		warnings: counts.warn || 0,
		errorRate,
		errorTone: errorTone(errorRate),
		sparkData,
	};
};

// Ordered segments for the level-distribution bar + legend.
const buildLevelBar = (counts: Record<string, number>, total: number) =>
	["info", "debug", "warn", "error", "fatal", "trace"]
		.filter((l) => counts[l])
		.map((l) => ({ level: l, count: counts[l], pct: total ? (counts[l] / total) * 100 : 0 }));

// One log row for the stream. Renders gracefully whether or not the log carries
// request/response/trace/duration metadata.
const renderLogRow = (log: any): string => {
	const lc = levelClass(log.level);
	const id = String(log._id ?? log.id ?? "");
	const when = log.time || log.createdAt;
	const req = tryParseObj(log.request);
	const res = tryParseObj(log.response);
	const msg = req && req.method && req.url ? `${req.method} ${req.url}` : "";
	const status = res ? res.statusCode ?? res.status : undefined;
	const tags = [
		status != null ? `<span class="cb-tag">${esc(status)}</span>` : "",
		log.timeTaken != null && log.timeTaken !== ""
			? `<span class="cb-tag">${esc(fmtDuration(log.timeTaken))}</span>`
			: "",
		log.traceId ? `<span class="cb-tag">${esc(String(log.traceId).slice(0, 8))}</span>` : "",
	].join("");
	return `<div class="cb-row cb-row--${lc}" role="button" tabindex="0" hx-get="/view/get-log-data/${encodeURIComponent(
		id
	)}" hx-target="#cb-drawer" hx-swap="innerHTML">
		<span class="t" title="${esc(when || "")}">${esc(relTime(when))}</span>
		<span class="cb-lvlcell"><span class="lvl lvl--${lc}"><span class="lvl-dot"></span>${esc(
		String(log.level).toUpperCase()
	)}</span></span>
		<span class="kk">${esc(log.key)}</span>
		<span class="m">${esc(msg)}</span>
		<span class="meta">${tags}</span>
	</div>`;
};

// The infinite-scroll sentinel carries the active filters so the next page keeps them.
const streamSentinel = (p: { range: string; level: string; q: string; cursor: string }) => {
	const qs = new URLSearchParams();
	qs.set("range", p.range);
	if (p.level && p.level !== "all") qs.set("level", p.level);
	if (p.q) qs.set("q", p.q);
	qs.set("cursor", p.cursor);
	return `<div class="cb-streamfoot" hx-get="/view/stream?${qs.toString()}" hx-trigger="revealed" hx-swap="outerHTML" hx-target="this">Loading more…</div>`;
};

const renderStream = (
	items: any[],
	opts: {
		range: string;
		level: string;
		q: string;
		hasNextPage: boolean;
		endCursor: string | null;
	}
): string => {
	if (!items.length) {
		return `<div class="cb-streamfoot">No events match these filters in this window.</div>`;
	}
	let html = items.map(renderLogRow).join("");
	html +=
		opts.hasNextPage && opts.endCursor
			? streamSentinel({ range: opts.range, level: opts.level, q: opts.q, cursor: opts.endCursor })
			: `<div class="cb-streamfoot">— end of range —</div>`;
	return html;
};

// Full detail for the side drawer.
const renderDrawer = (log: any, decrypted: any): string => {
	const lc = levelClass(log.level);
	const when = log.time || log.createdAt;
	const whenStr = when ? new Date(when).toLocaleString() : "N/A";
	const req = tryParseObj(log.request);
	const res = tryParseObj(log.response);

	const fields: [string, string][] = [
		["Level", String(log.level).toUpperCase()],
		["Time", whenStr],
	];
	if (log.traceId) fields.push(["Trace", String(log.traceId)]);
	if (log.timeTaken != null && log.timeTaken !== "")
		fields.push(["Duration", fmtDuration(log.timeTaken)]);
	const fieldsHtml = fields
		.map(([k, v]) => `<span class="fk">${esc(k)}</span><span class="fv">${esc(v)}</span>`)
		.join("");

	const reqHtml =
		req && req.method
			? `<div class="cb-dsec"><div class="cb-dlbl">Request</div><div class="cb-code">${esc(
					req.method
			  )} ${esc(req.url || "")}${
					res && (res.statusCode ?? res.status) != null
						? " → " + esc(res.statusCode ?? res.status)
						: ""
			  }</div></div>`
			: "";

	const dataStr =
		typeof decrypted === "object" && decrypted !== null
			? JSON.stringify(decrypted, null, 2)
			: String(decrypted ?? "");
	const dataHtml = dataStr
		? `<div class="cb-dsec"><div class="cb-dlbl">Data (decrypted)</div><pre class="cb-code">${esc(
				dataStr
		  )}</pre></div>`
		: "";
	const err = log.error;
	const errHtml =
		err && (err.message || err.stack)
			? `<div class="cb-dsec"><div class="cb-dlbl">Error${
					err.type ? ` · ${esc(err.type)}` : ""
			  }</div><pre class="cb-code">${esc(
					err.stack || err.message
			  )}</pre></div>`
			: "";
	const ctxHtml = log.context
		? `<div class="cb-dsec"><div class="cb-dlbl">Context</div><pre class="cb-code">${esc(
				JSON.stringify(log.context, null, 2)
		  )}</pre></div>`
		: "";

	// Correlated events are the fastest way to debug, so surface the trace jump
	// prominently rather than burying it in the fields list.
	const traceHtml = log.traceId
		? `<div class="cb-dsec"><button type="button" class="cb-btn cb-btn--sm cb-btn--block"
				hx-get="/view/trace/${encodeURIComponent(String(log.traceId))}"
				hx-target="#cb-drawer" hx-swap="innerHTML">View full trace →</button></div>`
		: "";

	return `<div class="cb-dh"><span class="lvl lvl--${lc}"><span class="lvl-dot"></span>${esc(
		String(log.level).toUpperCase()
	)}</span><div class="kk">${esc(log.key)}</div><div class="tt">${esc(whenStr)}</div></div>
		<div class="cb-dsec"><div class="cb-dlbl">Overview</div><div class="cb-fields">${fieldsHtml}</div></div>
		${traceHtml}${errHtml}${reqHtml}${dataHtml}${ctxHtml}`;
};

/**
 * Renders every log sharing a traceId as a request timeline: offsets from the
 * first event, severity, key, and any request line. Each entry links back to
 * its own detail view.
 */
const renderTrace = (traceId: string, logs: any[]): string => {
	if (!logs.length) {
		return `<div class="cb-drawer-empty">No events found for this trace.</div>`;
	}

	const timeOf = (l: any) => new Date(l.time || l.createdAt).getTime();
	const t0 = Math.min(...logs.map(timeOf));
	const span = Math.max(...logs.map(timeOf)) - t0;
	const worst = ["fatal", "error", "warn"].find((lv) =>
		logs.some((l) => levelClass(l.level) === lv)
	);

	const items = logs
		.map((l) => {
			const lc = levelClass(l.level);
			const offset = timeOf(l) - t0;
			const req = tryParseObj(l.request);
			const msg = req && req.method && req.url ? `${req.method} ${req.url}` : "";
			// Position each event along the trace's own duration.
			const pct = span > 0 ? Math.round((offset / span) * 100) : 0;
			return `<button type="button" class="cb-trace-item cb-trace-item--${lc}"
					hx-get="/view/get-log-data/${encodeURIComponent(String(l._id ?? l.id))}"
					hx-target="#cb-drawer" hx-swap="innerHTML">
				<span class="cb-trace-top">
					<span class="cb-trace-off">+${offset}ms</span>
					<span class="lvl lvl--${lc}"><span class="lvl-dot"></span>${esc(
				String(l.level).toUpperCase()
			)}</span>
					${
						l.timeTaken != null && l.timeTaken !== ""
							? `<span class="cb-tag">${esc(fmtDuration(l.timeTaken))}</span>`
							: ""
					}
				</span>
				<span class="cb-trace-key">${esc(l.key)}</span>
				${msg ? `<span class="cb-trace-msg">${esc(msg)}</span>` : ""}
				<span class="cb-trace-rail"><i style="left:${pct}%"></i></span>
			</button>`;
		})
		.join("");

	return `<div class="cb-dh">
			<div class="cb-dlbl">Trace</div>
			<div class="kk">${esc(traceId)}</div>
			<div class="tt">${logs.length} event${logs.length === 1 ? "" : "s"} · ${span}ms${
		worst ? ` · worst: ${esc(worst.toUpperCase())}` : ""
	}</div>
		</div>
		<div class="cb-trace">${items}</div>`;
};

/**
 * Volume + error-rate charts built from hourly rollups instead of raw logs.
 *
 * Returns null when no rollups cover the window (e.g. the job hasn't run yet),
 * so callers can fall back to scanning raw logs.
 */
export const chartsFromRollups = async (
	appName: string,
	since: Date,
	unit: BucketUnit
): Promise<{ volume: ChartData; errorRate: ChartData } | null> => {
	const rows: { _id: { bucket: Date; level: string }; n: number }[] =
		await services.orm.em.aggregate(LogRollup, [
			{ $match: { appName, bucket: { $gte: since } } },
			{
				$group: {
					_id: {
						bucket: { $dateTrunc: { date: "$bucket", unit } },
						level: "$level",
					},
					n: { $sum: "$count" },
				},
			},
			{ $sort: { "_id.bucket": 1 } },
		]);

	if (!rows.length) return null;

	// bucket label -> level -> count
	const byBucket = new Map<string, Record<string, number>>();
	rows.forEach((r) => {
		const label = bucketLabel(r._id.bucket, unit);
		const entry = byBucket.get(label) || {};
		entry[r._id.level] = (entry[r._id.level] || 0) + r.n;
		byBucket.set(label, entry);
	});

	const labels = Array.from(byBucket.keys()).sort();

	const datasets: ChartDataset[] = [];
	KNOWN_LEVEL_KEYS.forEach((levelKey) => {
		const cfg = LOG_LEVEL_CONFIG[levelKey as LevelKey];
		if (!cfg) return;
		datasets.push({
			label: cfg.label,
			data: labels.map((l) => byBucket.get(l)?.[levelKey] || 0),
			backgroundColor: cfg.color,
		});
	});

	const errorRates = labels.map((l) => {
		const entry = byBucket.get(l) || {};
		const total = Object.values(entry).reduce((a, b) => a + b, 0);
		const errors = (entry.error || 0) + (entry.fatal || 0);
		return total ? parseFloat(((errors / total) * 100).toFixed(2)) : 0;
	});

	return {
		volume: { labels, datasets },
		errorRate: {
			labels,
			datasets: [
				{
					label: "Error Rate (%)",
					data: errorRates,
					backgroundColor: "rgba(255, 99, 132, 0.5)",
					borderColor: "rgb(255, 99, 132)",
					tension: 0.1,
					borderWidth: 1,
					fill: true,
				},
			],
		},
	};
};

export type EndpointStat = {
	method: string;
	url: string;
	count: number;
	errors: number;
	errorRate: number;
	p50: number | null;
	p95: number | null;
};

/**
 * RED metrics per endpoint (Rate, Errors, Duration) over a time window.
 *
 * Only logs stored with a structured `request` participate — older rows that
 * hold a JSON string can't be grouped by Mongo. Percentiles use the $percentile
 * accumulator (MongoDB 7+); on older servers we fall back to averages so the
 * table still renders.
 */
export const aggregateEndpoints = async (
	appName: string,
	since: Date,
	limit = 15
): Promise<EndpointStat[]> => {
	const base: any[] = [
		{
			$match: {
				appName,
				createdAt: { $gte: since },
				"request.url": { $exists: true, $ne: null },
			},
		},
	];
	const group: Record<string, any> = {
		_id: { method: "$request.method", url: "$request.url" },
		count: { $sum: 1 },
		errors: {
			$sum: { $cond: [{ $gte: ["$response.statusCode", 400] }, 1, 0] },
		},
	};
	const tail = [{ $sort: { count: -1 } }, { $limit: limit }];

	const withPercentiles = [
		...base,
		{
			$group: {
				...group,
				p50: {
					$percentile: { input: "$timeTaken", p: [0.5], method: "approximate" },
				},
				p95: {
					$percentile: { input: "$timeTaken", p: [0.95], method: "approximate" },
				},
			},
		},
		...tail,
	];

	let rows: any[];
	try {
		rows = await services.orm.em.aggregate(Log, withPercentiles);
	} catch {
		// $percentile unavailable (MongoDB < 7) — degrade to averages.
		rows = await services.orm.em.aggregate(Log, [
			...base,
			{ $group: { ...group, avg: { $avg: "$timeTaken" } } },
			...tail,
		]);
	}

	const num = (v: any): number | null => {
		const n = Array.isArray(v) ? v[0] : v;
		return typeof n === "number" && !Number.isNaN(n) ? Math.round(n) : null;
	};

	return rows.map((r) => ({
		method: r._id?.method || "—",
		url: r._id?.url || "—",
		count: r.count,
		errors: r.errors,
		errorRate: r.count ? (r.errors / r.count) * 100 : 0,
		p50: num(r.p50 ?? r.avg),
		p95: num(r.p95 ?? r.avg),
	}));
};

/**
 * Aggregates log volume per level per day for a given appName and number of past days.
 * Optimized for creating stacked bar/area charts or multi-line charts.
 * @param appName The name of the application.
 * @param days The number of past days to include in the aggregation.
 * @returns ChartData object with labels (dates) and datasets (one per log level).
 */
export const aggregateLogVolume = async (
	appName: string,
	since: Date,
	unit: BucketUnit = "day"
): Promise<ChartData> => {
	const pipeline = [
		{
			$match: {
				createdAt: { $gte: since },
				appName,
			},
		},
		{
			$group: {
				_id: {
					level: "$level",
					day: { $dateTrunc: { date: "$createdAt", unit } },
				},
				logVolume: { $count: {} },
			},
		},
		{
			$project: {
				_id: 0,
				day: "$_id.day",
				level: "$_id.level",
				logVolume: 1,
			},
		},
		{
			// Sort by day first, then by level to ensure consistent processing order
			// though the later processing logic handles unsorted data too.
			$sort: {
				day: 1,
				level: 1,
			},
		},
	];

	const logAggregates: LogVolumeAggregate[] = await services.orm.em.aggregate(
		Log,
		pipeline
	);

	// Key: YYYY-MM-DD date string
	// Value: Record<LevelKey, number> (e.g., { info: 10, error: 2 })
	const dailyLevelCounts = new Map<string, Record<LevelKey, number>>();

	// Populate dailyLevelCounts, ensuring all known levels are initialized for each day
	logAggregates.forEach((agg) => {
		const dateStr = bucketLabel(agg.day, unit);
		if (!dailyLevelCounts.has(dateStr)) {
			const initialCounts = {} as Record<LevelKey, number>;
			KNOWN_LEVEL_KEYS.forEach((levelKey) => {
				initialCounts[levelKey as LevelKey] = 0;
			});
			dailyLevelCounts.set(dateStr, initialCounts);
		}
		// Ensure the level from DB is one of the known keys before assigning
		if (KNOWN_LEVEL_KEYS.includes(agg.level)) {
			dailyLevelCounts.get(dateStr)![agg.level] = agg.logVolume;
		}
	});

	// Get sorted unique date labels
	const dateLabels = Array.from(dailyLevelCounts.keys()).sort();

	const datasets: ChartDataset[] = [];

	// Create a dataset for each known log level
	KNOWN_LEVEL_KEYS.forEach((levelKey) => {
		const config = LOG_LEVEL_CONFIG[levelKey as LevelKey];
		if (config) {
			datasets.push({
				label: config.label,
				data: dateLabels.map(
					(dateStr) =>
						dailyLevelCounts.get(dateStr)?.[levelKey as LevelKey] || 0
				),
				backgroundColor: config.color,
			});
		}
	});

	return {
		labels: dateLabels,
		datasets,
	};
};

/**
 * Aggregates total log volume per level for a given appName and number of past days.
 * Optimized for pie or doughnut charts.
 * @param appName The name of the application.
 * @param days The number of past days to include in the aggregation.
 * @returns ChartData object with labels (log levels) and one dataset.
 */
export const aggregateLogLevels = async (
	appName: string,
	since: Date
): Promise<ChartData> => {
	const pipeline = [
		{
			$match: {
				createdAt: { $gte: since },
				appName,
			},
		},
		{
			$group: {
				_id: "$level",
				logVolume: { $count: {} },
			},
		},
		{
			$project: {
				_id: 0,
				level: "$_id",
				logVolume: 1,
			},
		},
		{
			$sort: { level: 1 },
		},
	];

	type LogLevelAggregate = {
		level: LevelKey;
		logVolume: number;
	};

	const logAggregates: LogLevelAggregate[] = await services.orm.em.aggregate(
		Log,
		pipeline
	);

	const chartLabels: LogLevelConfigItem["label"][] = [];
	const chartDataValues: number[] = [];
	const backgroundColors: string[] = [];

	const levelDataMap = new Map<LevelKey, number>();
	logAggregates.forEach((agg) => {
		if (KNOWN_LEVEL_KEYS.includes(agg.level)) {
			levelDataMap.set(agg.level, agg.logVolume);
		}
	});

	KNOWN_LEVEL_KEYS.forEach((levelKey) => {
		const config = LOG_LEVEL_CONFIG[levelKey as LevelKey];
		const volume = levelDataMap.get(levelKey as LevelKey) || 0;

		// Only add to chart if there's data or you want to show all levels
		if (volume > 0) {
			chartLabels.push(config.label);
			chartDataValues.push(volume);
			backgroundColors.push(config.color);
		}
	});

	return {
		labels: chartLabels,
		datasets: [
			{
				label: "Log Levels",
				data: chartDataValues,
				backgroundColor: backgroundColors,
				hoverOffset: 4,
			},
		],
	};
};

/**
 * Aggregates top log keys by volume for a given appName, number of past days, and limit.
 * @param appName The name of the application.
 * @param days The number of past days to include.
 * @param limit The maximum number of top keys to return.
 * @returns ChartData object for a bar chart.
 */
export const aggregateTopKeys = async (
	appName: string,
	since: Date,
	limit: number
): Promise<ChartData> => {
	const pipeline = [
		{
			$match: {
				createdAt: { $gte: since },
				appName,
			},
		},
		{
			$group: {
				_id: "$key",
				logVolume: { $count: {} },
			},
		},
		{
			$project: {
				_id: 0,
				key: "$_id",
				logVolume: 1,
			},
		},
		{ $sort: { logVolume: -1 } },
		{ $limit: limit },
	];

	type TopKeyAggregate = {
		key: string;
		logVolume: number;
	};

	const logAggregates: TopKeyAggregate[] = await services.orm.em.aggregate(
		Log,
		pipeline
	);

	return {
		labels: logAggregates.map((agg) => agg.key),
		datasets: [
			{
				label: "Top Log Keys",
				data: logAggregates.map((agg) => agg.logVolume),
				// Horizontal bar chart
				axis: "y",
				backgroundColor: "rgba(75, 192, 192, 0.7)",
				borderColor: "rgba(75, 192, 192, 1)",
				borderWidth: 1,
			},
		],
	};
};

/**
 * Aggregates error rate per day for a given appName and number of past days.
 * @param appName The name of the application.
 * @param days The number of past days to include.
 * @returns ChartData object for a line chart.
 */
export const aggregateErrorRate = async (
	appName: string,
	since: Date,
	unit: BucketUnit = "day"
): Promise<ChartData> => {
	const pipeline = [
		{
			$match: {
				createdAt: { $gte: since },
				appName: appName,
			},
		},
		{
			$group: {
				_id: { day: { $dateTrunc: { date: "$createdAt", unit } } },
				totalLogs: { $sum: 1 },
				errorLogs: { $sum: { $cond: [{ $eq: ["$level", "error"] }, 1, 0] } },
			},
		},
		{
			$project: {
				_id: 0,
				day: "$_id.day",
				errorRate: {
					$cond: {
						if: { $eq: ["$totalLogs", 0] },
						then: 0,
						else: {
							$multiply: [{ $divide: ["$errorLogs", "$totalLogs"] }, 100],
						},
					},
				},
			},
		},
		{ $sort: { day: 1 } },
	];

	type ErrorRateAggregate = {
		day: Date;
		errorRate: number;
	};

	const logAggregates: ErrorRateAggregate[] = await services.orm.em.aggregate(
		Log,
		pipeline
	);

	return {
		labels: logAggregates.map((agg) => bucketLabel(agg.day, unit)),
		datasets: [
			{
				label: "Error Rate (%)",
				data: logAggregates.map((agg) => parseFloat(agg.errorRate.toFixed(2))),
				backgroundColor: "rgba(255, 99, 132, 0.5)",
				borderColor: "rgb(255, 99, 132)",
				tension: 0.1,
				borderWidth: 1,
				fill: true,
			},
		],
	};
};

/**
 * @route GET /
 * @description Renders the main page, displaying logs for the authenticated user's application.
 * Requires authentication.
 * @param {Request} req - Express request object. Expects `req.session` to contain `appName`, `user`, and `email`.
 * @param {Response} res - Express response object.
 * @returns {void} Renders the 'index' view with logs, appName, user, email, and masked API key.
 * Sends an error message as HTML if an error occurs.
 */
router.get("/", authMiddleware, async (req: Request, res: Response) => {
	try {
		const { appName, email } = req.session;
		const range = normalizeRange(req.query.range);
		const since = sinceFor(range);

		const overview = await getOverview(appName as string, since);
		const firstPage = await services.logs.findByCursor(
			buildLogFilter(appName as string, since),
			{ first: LIMIT, orderBy: { createdAt: "desc" } }
		);
		const streamHtml = renderStream(firstPage.items, {
			range,
			level: "all",
			q: "",
			hasNextPage: firstPage.hasNextPage,
			endCursor: firstPage.endCursor,
		});

		return res.render("index", {
			title: `Chatterbox · ${appName}`,
			appName,
			email,
			range,
			ranges: Object.keys(RANGES),
			overview,
			levelBar: buildLevelBar(overview.counts, overview.total),
			sparkline: sparklineSVG(overview.sparkData),
			streamHtml,
		});
	} catch (error: any) {
		const message =
			error instanceof ZodError
				? error.errors[0].message
				: error?.message || `Error loading dashboard: ${error}`;
		return res.status(500).send(renderError(message));
	}
});

router.get(
	"/analytics",
	authMiddleware,
	async (req: Request, res: Response) => {
		try {
			const { appName, email } = req.session;
			// Analytics honours the same range selector as the dashboard instead of
			// being pinned to 7 days.
			const range = normalizeRange(req.query.range);
			const since = sinceFor(range);
			const unit = bucketFor(range);

			// Long windows read pre-aggregated rollups; short ones stay on raw logs
			// for freshness. Falls back to raw if rollups don't cover the window yet.
			const rollups =
				unit === "day"
					? await chartsFromRollups(appName as string, since, unit)
					: null;

			const [logVolumeData, logLevelData, topKeysData, errorRateData, endpoints] =
				await Promise.all([
					rollups?.volume ?? aggregateLogVolume(appName as string, since, unit),
					aggregateLogLevels(appName as string, since),
					aggregateTopKeys(appName as string, since, 10),
					rollups?.errorRate ?? aggregateErrorRate(appName as string, since, unit),
					aggregateEndpoints(appName as string, since),
				]);

			const alertRules = await services.alertRules.find(
				{ appName: appName as string },
				{ orderBy: { createdAt: "desc" } }
			);

			return res.render("analytics", {
				title: `Analytics · ${appName}`,
				chartData: {
					logVolume: logVolumeData,
					logLevel: logLevelData,
					topKeys: topKeysData,
					errorRate: errorRateData,
				},
				endpoints,
				alertsHtml: renderAlerts(alertRules),
				range,
				ranges: Object.keys(RANGES),
				appName,
				email,
			});
		} catch (error: any) {
			const message =
				error instanceof ZodError
					? error.errors[0].message
					: error?.message || `Error loading analytics: ${error}`;
			return res.status(500).send(renderError(message));
		}
	}
);

/* ============================================================
   Issues: errors grouped by cause (app/issues/)
   ============================================================ */

const ISSUE_TABS: { key: IssueStatus; label: string }[] = [
	{ key: IssueStatus.UNRESOLVED, label: "Unresolved" },
	{ key: IssueStatus.RESOLVED, label: "Resolved" },
	{ key: IssueStatus.IGNORED, label: "Ignored" },
];

router.get("/issues", authMiddleware, async (req: Request, res: Response) => {
	try {
		const appName = req.session.appName as string;
		const status = ISSUE_TABS.some((t) => t.key === req.query.status)
			? (req.query.status as IssueStatus)
			: IssueStatus.UNRESOLVED;

		const [issues, countRows] = await Promise.all([
			services.issues.find({ appName, status }, { orderBy: { lastSeen: "desc" }, limit: 200 }),
			services.orm.em.aggregate(Issue, [
				{ $match: { appName } },
				{ $group: { _id: "$status", n: { $sum: 1 } } },
			]) as Promise<{ _id: string; n: number }[]>,
		]);
		const counts = Object.fromEntries(countRows.map((r) => [r._id, r.n]));
		const dayAgo = Date.now() - 24 * 60 * 60_000;

		return res.render("issues", {
			title: `Issues · ${appName}`,
			appName,
			status,
			statuses: ISSUE_TABS.map((t) => ({ ...t, count: counts[t.key] || 0 })),
			issues: issues.map((i) => ({
				id: i.id,
				title: i.title,
				culprit: i.culprit,
				level: i.level,
				count: i.count,
				regressions: i.regressions,
				firstRelease: i.firstRelease,
				isNew: i.firstSeen.getTime() > dayAgo,
				lastSeenRel: relTime(i.lastSeen),
				lastSeenIso: i.lastSeen.toISOString(),
				firstSeenRel: relTime(i.firstSeen),
				firstSeenIso: i.firstSeen.toISOString(),
			})),
		});
	} catch (error: any) {
		return res.status(500).send(renderError(error?.message || "Could not load issues."));
	}
});

const renderIssueDrawer = (issue: Issue, latest: Log | null, recent: Log[]): string => {
	const fields: [string, string][] = [
		["Status", issue.status],
		["Events", issue.count.toLocaleString()],
		["First seen", `${relTime(issue.firstSeen)}${issue.firstRelease ? ` · ${issue.firstRelease}` : ""}`],
		["Last seen", `${relTime(issue.lastSeen)}${issue.lastRelease ? ` · ${issue.lastRelease}` : ""}`],
	];
	if (issue.regressions) fields.push(["Came back", `${issue.regressions}×`]);
	fields.push(["Grouped by", issue.via]);
	const fieldsHtml = fields
		.map(([k, v]) => `<span class="fk">${esc(k)}</span><span class="fv">${esc(v)}</span>`)
		.join("");

	const action = (status: IssueStatus, label: string, cls = "") =>
		`<button type="button" class="cb-btn cb-btn--sm ${cls}" hx-post="/view/issues/${encodeURIComponent(
			issue.id
		)}/status" hx-vals='{"status":"${status}"}'>${label}</button>`;
	const actions =
		issue.status === IssueStatus.UNRESOLVED
			? action(IssueStatus.RESOLVED, "Resolve", "cb-btn--primary") + action(IssueStatus.IGNORED, "Ignore")
			: action(IssueStatus.UNRESOLVED, "Reopen");

	const err = latest?.error;
	const fromBrowser = (latest?.context as { source?: string } | undefined)?.source === "browser";
	// Browser stacks: say whether a source map un-minified them, or how to get one.
	const mapNote = !err?.stack || !fromBrowser
		? ""
		: err.minifiedStack
			? `${err.sourceLine ? `<div class="cb-dlbl" style="margin-top:10px">Line that threw</div><pre class="cb-code">${esc(err.sourceLine.trim())}</pre>` : ""}
			   <details style="margin-top:8px"><summary class="cb-note">Un-minified with source maps. Show the minified stack</summary><pre class="cb-code">${esc(err.minifiedStack)}</pre></details>`
			: `<p class="cb-note" style="margin:6px 0 0">${
					latest?.release
						? `No source map matched release <code>${esc(latest.release)}</code>, so this stack is as the browser sent it.`
						: "This event has no release, so source maps can't be applied."
			  } See Browser setup.</p>`;
	const stackHtml = latest
		? err?.stack || err?.message
			? `<pre class="cb-code">${esc(err.stack || err.message)}</pre>${mapNote}`
			: `<p class="cb-note" style="margin:0">The latest event has no error object, only the log key <code>${esc(
					latest.key
			  )}</code>. Send <code>error: { type, message, stack }</code> to get a stack here.</p>`
		: `<p class="cb-note" style="margin:0">The latest event has expired (raw logs are kept for 30 days).</p>`;

	const eventsHtml = recent.length
		? `<ul class="cb-events">${recent
				.map(
					(l) => `<li><a href="#" hx-get="/view/get-log-data/${encodeURIComponent(
						l.id
					)}" hx-target="#cb-drawer" hx-swap="innerHTML">${esc(relTime(l.time || l.createdAt))}</a><span class="cb-tag">${esc(
						l.release || "no release"
					)}</span></li>`
				)
				.join("")}</ul>`
		: `<p class="cb-note" style="margin:0">No events in the last 30 days.</p>`;

	return `<div class="cb-dh"><span class="lvl lvl--${issue.level === "fatal" ? "fatal" : "error"}"><span class="lvl-dot"></span>${esc(
		issue.level.toUpperCase()
	)}</span><div class="kk">${esc(issue.title)}</div><div class="tt">${esc(issue.culprit)}</div></div>
		<div class="cb-dsec"><div class="cb-issue-actions">${actions}</div></div>
		<div class="cb-dsec"><div class="cb-fields">${fieldsHtml}</div></div>
		<div class="cb-dsec"><div class="cb-dlbl">Latest stack trace</div>${stackHtml}</div>
		<div class="cb-dsec"><div class="cb-dlbl">Recent events</div>${eventsHtml}</div>`;
};

router.get("/view/issues/:id", authMiddleware, async (req: Request, res: Response) => {
	try {
		const appName = req.appName as string;
		const issue = await services.issues.findOne({ id: req.params.id, appName });
		if (!issue) return res.status(404).send(renderError("Issue not found."));

		const [latest, recent] = await Promise.all([
			issue.lastLogId ? services.logs.findOne({ id: issue.lastLogId, appName }) : null,
			services.logs.find(
				{ appName, fingerprint: issue.fingerprint },
				{ orderBy: { createdAt: "desc" }, limit: 10 }
			),
		]);
		return res.send(renderIssueDrawer(issue, latest, recent));
	} catch (error: any) {
		return res.status(500).send(renderError(error?.message || "Could not load that issue."));
	}
});

router.post("/view/issues/:id/status", authMiddleware, async (req: Request, res: Response) => {
	try {
		const status = z.nativeEnum(IssueStatus).parse(req.body.status);
		const issue = await setIssueStatus(req.appName as string, req.params.id, status);
		if (!issue) return res.status(404).send(renderError("Issue not found."));
		logger.info({ appName: req.appName, issueId: issue.id, status }, "UI-ISSUE-STATUS-CHANGED");
		// The issue moves to another tab: reload rather than patch the list.
		res.setHeader("HX-Refresh", "true");
		return res.send();
	} catch (error: any) {
		return res.status(400).send(renderError(error?.message || "Could not update the issue."));
	}
});

/* ============================================================
   Browser error capture setup (see browser.controller.ts)
   ============================================================ */

/** Where pages should load the script from and send events to. */
const publicBase = (req: Request) => config.publicUrl || `${req.protocol}://${req.get("host")}`;

type MapRelease = { release: string; files: string[]; uploadedAt: Date };
const renderBrowserPanel = (appKey: AppKey, base: string, note = "", maps: MapRelease[] = []): string => {
	const mapsHtml = maps.length
		? `<div class="cb-dlbl" style="margin-top:10px">Uploaded</div><ul class="cb-events">${maps
				.slice(0, 5)
				.map(
					(m) =>
						`<li><span><code>${esc(m.release)}</code> · ${m.files.length} file${m.files.length === 1 ? "" : "s"}</span><span class="cb-tag">${esc(relTime(m.uploadedAt))}</span></li>`
				)
				.join("")}</ul>`
		: `<p class="cb-note" style="margin:6px 0 0">No maps uploaded yet.</p>`;
	const origins = appKey.allowedOrigins || [];
	const head = `<div class="cb-dh"><div class="kk">Browser errors</div><div class="tt">Catch errors from your web pages with a public, write-only key.</div></div>`;
	const noteHtml = note ? `<div class="cb-dsec"><p class="cb-ok-note" style="margin:0">${esc(note)}</p></div>` : "";

	if (!appKey.browserKey) {
		return `${head}${noteHtml}<div class="cb-dsec">
			<p class="cb-note" style="margin:0 0 10px">Browser keys are safe to put in a web page: they can only send errors, only from the sites you list, and can't read anything back. Your API secret must never go in a page.</p>
			<button type="button" class="cb-btn cb-btn--primary cb-btn--sm" hx-post="/view/browser/key" hx-target="#cb-drawer" hx-swap="innerHTML">Create browser key</button>
		</div>`;
	}

	const snippet = `<script src="${base}/sdk/browser.js"
  data-key="${appKey.browserKey}"
  data-release="YOUR_APP_VERSION"></script>`;
	const originsWarning = origins.length
		? ""
		: `<p class="cb-error-box" style="margin:0 0 8px">No sites allowed yet, so every event is refused. Add your site's origin below.</p>`;

	return `${head}${noteHtml}
	<div class="cb-dsec"><div class="cb-dlbl">1. Allowed sites</div>${originsWarning}
		<form hx-post="/view/browser/origins" hx-target="#cb-drawer" hx-swap="innerHTML">
			<textarea name="origins" rows="3" class="cb-input" style="width:100%;font-family:var(--cb-mono, monospace)" placeholder="https://myapp.com&#10;http://localhost:5173">${esc(origins.join("\n"))}</textarea>
			<p class="cb-note" style="margin:4px 0 8px">One per line: scheme, host and port only, exactly as in the address bar.</p>
			<button type="submit" class="cb-btn cb-btn--sm cb-btn--primary">Save sites</button>
		</form>
	</div>
	<div class="cb-dsec"><div class="cb-dlbl">2. Add to every page, as early as possible in &lt;head&gt;</div>
		<pre class="cb-code">${esc(snippet)}</pre>
		<p class="cb-note" style="margin:6px 0 0">Uncaught errors and unhandled promise rejections are sent automatically. Report caught ones with <code>Chatterbox.captureError(err)</code>. They show up here under Issues.</p>
	</div>
	<div class="cb-dsec"><div class="cb-dlbl">3. Optional: upload source maps for readable stacks</div>
		<p class="cb-note" style="margin:0 0 6px">Build with source maps (Vite: <code>build.sourcemap: "hidden"</code>), then after each build, with your server's API secret:</p>
		<pre class="cb-code">${esc(`curl -sO ${base}/sdk/upload-sourcemaps.mjs
CHATTERBOX_APP_NAME="${appKey.appName}" CHATTERBOX_API_SECRET=chbxsk_… \\
  node upload-sourcemaps.mjs --url ${base} --release YOUR_APP_VERSION --delete dist`)}</pre>
		<p class="cb-note" style="margin:6px 0 0">Use the same release as <code>data-release</code>. <code>--delete</code> removes the maps from <code>dist</code> once uploaded, so they aren't published with your site. Errors that arrive before their maps stay minified.</p>
		${mapsHtml}
	</div>
	<div class="cb-dsec"><div class="cb-dlbl">Key</div>
		<div class="cb-keybox"><code>${esc(appKey.browserKey)}</code></div>
		<p class="cb-note" style="margin:6px 0 8px">Replacing it stops the old key at once, so update your pages first.</p>
		<button type="button" class="cb-btn cb-btn--sm" hx-post="/view/browser/key" hx-target="#cb-drawer" hx-swap="innerHTML" hx-confirm="Replace the browser key? Pages using the current key stop reporting errors until you update them.">Replace key</button>
	</div>`;
};

const currentAppKey = (req: Request) =>
	services.appKeys.findOneOrFail({ appName: req.appName as string });

/** @route GET /view/browser @description Browser capture setup, in the drawer. */
router.get("/view/browser", authMiddleware, async (req: Request, res: Response) => {
	const appKey = await currentAppKey(req);
	return res.send(renderBrowserPanel(appKey, publicBase(req), "", await listSourceMaps(appKey.appName)));
});

/** @route POST /view/browser/key @description Creates or replaces the browser key. */
router.post("/view/browser/key", authMiddleware, async (req: Request, res: Response) => {
	const appKey = await currentAppKey(req);
	const replaced = Boolean(appKey.browserKey);
	appKey.browserKey = createBrowserKey();
	await services.em.flush();
	logger.warn({ appName: appKey.appName, replaced }, "UI-BROWSER-KEY-ISSUED");
	return res.send(
		renderBrowserPanel(
			appKey,
			publicBase(req),
			replaced ? "New key issued. The old one no longer works." : "",
			await listSourceMaps(appKey.appName)
		)
	);
});

/** @route POST /view/browser/origins @description Sets the sites allowed to use the browser key. */
router.post("/view/browser/origins", authMiddleware, async (req: Request, res: Response) => {
	const appKey = await currentAppKey(req);
	const lines = String(req.body.origins || "")
		.split(/[\s,]+/)
		.map((l) => l.trim())
		.filter(Boolean);
	const bad = lines.filter((l) => !normalizeOrigin(l));
	if (bad.length) {
		return res.send(
			renderBrowserPanel(appKey, publicBase(req)).replace(
				'<div class="cb-dsec"><div class="cb-dlbl">1. Allowed sites</div>',
				`<div class="cb-dsec"><div class="cb-dlbl">1. Allowed sites</div><p class="cb-error-box" style="margin:0 0 8px">Not a site origin: ${esc(
					bad.join(", ")
				)}. Use the form https://example.com.</p>`
			)
		);
	}
	appKey.allowedOrigins = [...new Set(lines.map((l) => normalizeOrigin(l)!))].slice(0, 20);
	await services.em.flush();
	logger.info({ appName: appKey.appName, origins: appKey.allowedOrigins }, "UI-BROWSER-ORIGINS-SET");
	return res.send(renderBrowserPanel(appKey, publicBase(req), "Sites saved.", await listSourceMaps(appKey.appName)));
});

/**
 * @route GET /login
 * @description Renders the login page.
 * @param {Request} req - Express request object.
 * @param {Response} res - Express response object.
 * @returns {void} Renders the 'login' view.
 * Sends an error message as HTML if an error occurs.
 */
router.get("/login", async (req: Request, res: Response) => {
	try {
		// Already proved this email: show its apps instead of asking again, so
		// switching apps doesn't cost another OTP email.
		if (req.session.email && (await sessionIsVerified(req.session))) {
			const user = await services.users.findOne({ email: req.session.email });
			if (user) {
				const apps = await services.appKeys.find({ user });
				return res.render("login", {
					panelHtml: appsPanel(apps, "", user.email),
				});
			}
		}
		return res.render("login");
	} catch (error: any) {
		const message =
			error instanceof ZodError
				? error.errors[0].message
				: error?.message || "Something went wrong!!!";
		return res.status(500).send(renderError(message));
	}
});

/**
 * @route GET /view/stream
 * @description Returns a page of log rows (+ an infinite-scroll sentinel) for the
 * dashboard stream. One endpoint serves the initial load, the level facets, the
 * key search, and pagination — filters travel in the query string so nothing is
 * held in shared server state. Scoped to the session's appName.
 */
router.get("/view/stream", authMiddleware, async (req: Request, res: Response) => {
	try {
		const appName = req.session.appName as string;
		const range = normalizeRange(req.query.range);
		const level = typeof req.query.level === "string" ? req.query.level : "all";
		const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
		const cursor = typeof req.query.cursor === "string" ? req.query.cursor : undefined;
		const since = sinceFor(range);

		const result = await services.logs.findByCursor(
			buildLogFilter(appName, since, level, q),
			{ first: LIMIT, after: cursor, orderBy: { createdAt: "desc" } }
		);

		return res.send(
			renderStream(result.items, {
				range,
				level,
				q,
				hasNextPage: result.hasNextPage,
				endCursor: result.endCursor,
			})
		);
	} catch (error: any) {
		const message =
			error instanceof ZodError
				? error.errors[0].message
				: error?.message || "Something went wrong fetching logs.";
		return res.status(500).send(renderError(message));
	}
});

const ALERT_METRIC_LABELS: Record<string, string> = {
	error_rate: "Error rate >",
	error_count: "Error count >",
	fatal_count: "Fatal count >",
};

/** The alert-rules panel: current rules plus the form to add one. */
const renderAlerts = (rules: AlertRule[]): string => {
	const rows = rules.length
		? rules
				.map(
					(r) => `<li class="cb-list-item">
			<span>
				<span class="cb-alert-rule">${esc(ALERT_METRIC_LABELS[r.metric] || r.metric)} ${esc(
						r.metric === "error_rate" ? `${r.threshold}%` : r.threshold
					)}</span>
				<span class="cb-note"> over ${esc(r.windowMinutes)}m → ${esc(r.email)}</span>
				${
					r.lastFiredAt
						? `<span class="cb-note"> · last fired ${esc(relTime(r.lastFiredAt))}</span>`
						: ""
				}
			</span>
			<button type="button" class="cb-btn cb-btn--danger cb-btn--sm"
				hx-delete="/view/alerts/${encodeURIComponent(String(r._id ?? r.id))}"
				hx-target="#cb-alerts" hx-swap="innerHTML">Remove</button>
		</li>`
				)
				.join("")
		: `<li class="cb-note" style="padding:11px 0">No alert rules yet.</li>`;

	return `<ul class="cb-list">${rows}</ul>
		<form class="cb-alert-form" hx-post="/view/alerts" hx-target="#cb-alerts" hx-swap="innerHTML">
			<select class="cb-input" name="metric" aria-label="Metric">
				<option value="error_rate">Error rate &gt; (%)</option>
				<option value="error_count">Error count &gt;</option>
				<option value="fatal_count">Fatal count &gt;</option>
			</select>
			<input class="cb-input" type="number" name="threshold" placeholder="Threshold" min="0" step="any" required />
			<input class="cb-input" type="number" name="windowMinutes" placeholder="Window (min)" min="1" value="15" required />
			<input class="cb-input" type="email" name="email" placeholder="Notify email" required />
			<button class="cb-btn cb-btn--primary" type="submit">Add rule</button>
		</form>`;
};

/**
 * @route GET /view/alerts
 * @description Alert rules for the current application.
 */
router.get("/view/alerts", authMiddleware, async (req: Request, res: Response) => {
	try {
		const appName = req.session.appName as string;
		const rules = await services.alertRules.find(
			{ appName },
			{ orderBy: { createdAt: "desc" } }
		);
		return res.send(renderAlerts(rules));
	} catch (error: any) {
		return res.status(500).send(renderError(error?.message || "Could not load alerts."));
	}
});

/**
 * @route POST /view/alerts
 * @description Creates an alert rule for the current application.
 */
router.post("/view/alerts", authMiddleware, async (req: Request, res: Response) => {
	const appName = req.session.appName as string;
	try {
		const spec = z.object({
			metric: z.enum(["error_rate", "error_count", "fatal_count"]),
			threshold: z.coerce.number().min(0),
			windowMinutes: z.coerce.number().int().min(1).max(1440).default(15),
			email: z.string().email(),
			cooldownMinutes: z.coerce.number().int().min(1).default(60),
		});
		type specType = z.infer<typeof spec>;
		const body = validateSpec<specType>(spec, req.body);

		const user = req.session.email
			? await services.users.findOne({ email: req.session.email })
			: null;

		const rule = new AlertRule(
			appName,
			body.metric as AlertMetric,
			body.threshold,
			body.email,
			body.windowMinutes,
			body.cooldownMinutes,
			user || undefined
		);
		await services.em.persistAndFlush(rule);

		logger.info({ appName, metric: body.metric }, "ALERT-RULE-CREATED");
		const rules = await services.alertRules.find(
			{ appName },
			{ orderBy: { createdAt: "desc" } }
		);
		return res.send(renderAlerts(rules));
	} catch (error: any) {
		const message =
			error instanceof ZodError
				? error.errors.map((e) => e.message).join(", ")
				: error?.message || "Could not create that alert rule.";
		const rules = await services.alertRules.find({ appName });
		return res.status(400).send(renderError(message) + renderAlerts(rules));
	}
});

/**
 * @route DELETE /view/alerts/:id
 * @description Removes an alert rule belonging to the current application.
 */
router.delete(
	"/view/alerts/:id",
	authMiddleware,
	async (req: Request, res: Response) => {
		const appName = req.session.appName as string;
		try {
			// Scope by appName so a rule can't be deleted across tenants.
			const rule = await services.alertRules.findOne({
				id: req.params.id,
				appName,
			});
			if (rule) await services.em.removeAndFlush(rule);

			const rules = await services.alertRules.find(
				{ appName },
				{ orderBy: { createdAt: "desc" } }
			);
			return res.send(renderAlerts(rules));
		} catch (error: any) {
			return res
				.status(500)
				.send(renderError(error?.message || "Could not remove that rule."));
		}
	}
);

/**
 * @route GET /view/trace/:traceId
 * @description Returns every log correlated by traceId as a request timeline.
 * Scoped to the session's appName so traces can't be read across tenants.
 */
router.get(
	"/view/trace/:traceId",
	authMiddleware,
	async (req: Request, res: Response) => {
		try {
			const appName = req.session.appName as string;
			const traceId = req.params.traceId;

			const logs = await services.logs.find(
				{ appName, traceId },
				{ orderBy: { time: "asc" }, limit: 200 }
			);

			return res.send(renderTrace(traceId, logs));
		} catch (error: any) {
			const message =
				error instanceof ZodError
					? error.errors[0].message
					: error?.message || "Could not load that trace.";
			return res.status(500).send(renderError(message));
		}
	}
);

/**
 * @route GET /view/get-log-data/:id
 * @description Fetches and returns detailed data for a specific log entry (HTMX).
 * Requires authentication.
 * @param {Request} req - Express request object. Expects `req.params.id` for the log ID and `req.appName` from session/middleware.
 * @param {Response} res - Express response object.
 * @returns {void} Sends an HTML string containing a table cell with formatted log data.
 * Sends an error message as HTML if the log is not found or another error occurs.
 */
router.get(
	"/view/get-log-data/:id",
	authMiddleware,
	async (req: Request, res: Response) => {
		const id = req.params.id;
		try {
			// Scope by the session's app: an id alone would let one app's session
			// read another app's request/response/error metadata.
			const log = await services.logs.findOneOrFail({
				id,
				appName: req.appName as string,
			});

			const possibleEncryptedData = log.data;
			let decryptedData: any = possibleEncryptedData;
			if (typeof possibleEncryptedData === "string") {
				try {
					decryptedData = decryptObj(possibleEncryptedData, req.appName || "");
				} catch (decryptionError) {
					logger.warn(
						`Failed to decrypt log data for log ID ${id}: ${decryptionError}`,
						"LOG-DECRYPTION-FAILED"
					);
					decryptedData = {
						decryption_error: "Could not decrypt data.",
						original_data_preview:
							possibleEncryptedData.substring(0, 100) + "...",
					};
				}
			}

			return res.send(renderDrawer(log, decryptedData));
		} catch (error: any) {
			const message =
				error instanceof ZodError
					? error.errors[0].message
					: error?.message || "Something went wrong fetching log data!!!";
			return res.status(500).send(renderError(message));
		}
	}
);

/**
 * Generates HTML for a list of applications.
 * @param {AppKey[]} apps - An array of AppKey entities.
 * @param {string} loginToken - The user's login token.
 * @param {string} email - The user's email.
 * @returns {string} An HTML string representing the list of applications.
 */
const getApps = (apps: AppKey[], loginToken: string, email: string): string => {
	if (apps.length === 0) {
		return `<li class="cb-note" style="padding:11px 0">No applications yet — add one below.</li>`;
	}
	return apps
		.map((app, index) => {
			const encodedAppName = encodeURIComponent(app.appName);
			const encodedLoginToken = encodeURIComponent(loginToken);
			const encodedEmail = encodeURIComponent(email);
			return `
      <li class="cb-list-item">
        <span
          class="cb-applink"
          hx-trigger="click"
          hx-target="#appsListContainer"
          hx-swap="innerHTML"
          hx-get="/view/apps?appName=${encodedAppName}&loginToken=${encodedLoginToken}">${esc(
				app.appName
			)}</span>
        <div id="app-delete-box-${index}">
          <button
            type="button"
            class="cb-btn cb-btn--danger cb-btn--sm"
            hx-trigger="click"
            hx-target="#app-delete-box-${index}"
            hx-swap="innerHTML"
            hx-get="/view/apps/delete-confirmation?appName=${encodedAppName}&loginToken=${encodedLoginToken}&email=${encodedEmail}&appIndex=${index}">Delete</button>
        </div>
      </li>`;
		})
		.join("");
};

// The applications panel shown after login (and after create/delete).
const appsPanel = (
	apps: AppKey[],
	loginToken: string,
	email: string,
	notice = "",
	noticeType: "ok" | "error" = "ok"
): string => {
	const encodedLoginToken = encodeURIComponent(loginToken);
	const encodedEmail = encodeURIComponent(email);
	const errorTop = notice && noticeType === "error" ? renderError(notice) : "";
	const okBottom =
		notice && noticeType === "ok"
			? `<p class="cb-ok-note" style="margin-top:12px">${esc(notice)}</p>`
			: "";
	return `
    <div id="appsListContainer">
      ${errorTop}
      <h2 class="cb-h2">Your applications</h2>
      <p class="cb-note" style="margin:0 0 14px">Choose an app to view its logs, or add a new one.</p>
      <ul class="cb-list">${getApps(apps, loginToken, email)}</ul>
      <button
          type="button"
          class="cb-btn cb-btn--primary cb-btn--block"
          style="margin-top:16px"
          hx-trigger="click"
          hx-target="#appsListContainer"
          hx-swap="innerHTML"
          hx-get="/view/apps?newEmail=${encodedEmail}&loginToken=${encodedLoginToken}">Add application</button>
      ${okBottom}
    </div>`;
};

/**
 * @route POST /view/login
 * @description Handles user login. Expects email in `req.body`.
 * On successful login, it generates a list of user's applications or an option to add a new one.
 * Sets `req.session.email`.
 * @param {Request} req - Express request object, expects `req.body` with user credentials (e.g., email).
 * @param {Response} res - Express response object.
 * @returns {void} Sends an HTML string containing the list of apps or an add new app link.
 * Sends an error message as HTML if login fails or another error occurs.
 */
router.post("/view/login", async (req: Request, res: Response) => {
	try {
		const { email, existingApps, loginToken } = await loginService(req.body);
		if (req.session.verifiedEmail && req.session.verifiedEmail !== email) {
			delete req.session.verifiedEmail;
			delete req.session.appName;
			delete req.session.user;
		}
		req.session.email = email;

		logger.info({ email }, "UI-LOGIN-INITIATED");
		return res.send(appsPanel(existingApps, loginToken, email));
	} catch (error: any) {
		let errorMessage = "Login failed. Please try again.";
		if (error instanceof ZodError) {
			errorMessage = error.errors.map((e) => e.message).join(", ");
		} else if (error && error.message) {
			errorMessage = error.message;
		}

		return res.send(`
      <form hx-post="/view/login" hx-swap="outerHTML">
        <label class="cb-label" for="email">Email</label>
        <input class="cb-input" type="email" placeholder="you@example.com" name="email" id="email" required autocomplete="email" />
        <button class="cb-btn cb-btn--primary cb-btn--block" type="submit" style="margin-top:16px">Continue</button>
        ${renderError(errorMessage)}
      </form>
    `);
	}
});

/**
 * @route POST /view/logout
 * @description Handles user logout by destroying the session.
 * @param {Request} req - Express request object.
 * @param {Response} res - Express response object.
 * @returns {void} Sends an empty response with an 'HX-Redirect' header to '/'.
 * Sends an error message as HTML if an error occurs during session destruction.
 */
router.post("/view/logout", async (req: Request, res: Response) => {
	try {
		if (req.session) {
			req.session.destroy((err: any) => {
				if (err) {
					res.setHeader("HX-Redirect", "/login");
					return res
						.status(500)
						.send(renderError("Could not log out properly."));
				}
				res.setHeader("HX-Redirect", "/");
				return res.send();
			});
		} else {
			res.setHeader("HX-Redirect", "/");
			res.send();
		}
	} catch (error: any) {
		const message =
			error instanceof ZodError
				? error.errors[0].message
				: error?.message || "Something went wrong during logout!!!";
		return res.status(500).send(renderError(message));
	}
});

/**
 * The user an apps-panel action acts for. A session that proved `email` with
 * an OTP needs nothing else; otherwise the loginToken from POST /view/login
 * must match. That token is handed to whoever types the email, so it only
 * gates actions that end in an OTP email to the real owner.
 */
const panelUser = async (
	req: Request,
	email: string | undefined,
	loginToken: string | undefined
) => {
	if (!email) return null;
	if (req.session.email === email && (await sessionIsVerified(req.session))) {
		return services.users.findOne({ email });
	}
	if (!loginToken) return null;
	return services.users.findOne({ email, loginToken: hashLogintoken(loginToken) });
};

/**
 * Generates an HTML form for OTP verification for a specific app.
 * @param {string} appName - The name of the application.
 * @param {string} loginToken - The user's login token.
 * @returns {Promise<string>} A promise that resolves to an HTML string for the OTP form.
 * @throws {Error} If the user or app is not found, or if login token is invalid.
 */
const getViewApps = async (
	appName: string,
	loginToken: string,
	userEmail?: string
): Promise<string> => {
	const user = await services.users.findOne({
		email: userEmail,
		loginToken: hashLogintoken(loginToken as string),
	});

	if (!user) {
		throw new Error(
			"User authentication failed or user not found for this app."
		);
	}
	const app = await services.appKeys.findOne({
		appName: appName as string,
		user,
	});

	if (!app) {
		throw new Error("Application not found.");
	}

	await generateSaveAndSendOTP(user, appName);

	const displayEmail = userEmail || user.email;
	const encodedAppName = encodeURIComponent(appName);

	return otpForm(appName, displayEmail);
};

// Shared OTP form markup (used for the initial prompt and the retry-on-error case).
const otpForm = (appName: string, displayEmail: string, errorMessage = ""): string => {
	const encodedAppName = encodeURIComponent(appName);
	return `
    <div id="otpFormContainer">
      <h2 class="cb-h2">Verify access for ${esc(appName)}</h2>
      <p class="cb-note" style="margin:0 0 16px">A one-time code was sent to ${esc(
				displayEmail
			)}.</p>
      <form hx-post="/view/otp?appName=${encodedAppName}" hx-swap="innerHTML" hx-target="#otpFormContainer">
        <input type="email" name="email" value="${esc(displayEmail)}" style="display:none" />
        <label class="cb-label" for="otp">Enter code</label>
        <input class="cb-input" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="6-digit code" name="otp" id="otp" required />
        <button class="cb-btn cb-btn--primary cb-btn--block" type="submit" style="margin-top:16px">Verify &amp; continue</button>
      </form>
      <div id="otpErrorMsg" style="margin-top:12px">${
				errorMessage ? renderError(errorMessage) : ""
			}</div>
    </div>`;
};

// Shared "create application" form markup.
const newAppForm = (
	email: string,
	loginToken: string,
	appNameValue = "",
	errorMessage = ""
): string => {
	const encodedLoginToken = encodeURIComponent(loginToken);
	return `
    <div id="newAppFormContainer">
      <h2 class="cb-h2">Create application</h2>
      <p class="cb-note" style="margin:0 0 16px">For ${esc(email)}</p>
      <form hx-post="/view/apps?loginToken=${encodedLoginToken}" hx-swap="innerHTML" hx-target="#newAppFormContainer">
        <input type="email" name="email" value="${esc(email)}" style="display:none" />
        <label class="cb-label" for="appNameInput">Application name</label>
        <input class="cb-input" type="text" placeholder="e.g. web-app" name="appName" id="appNameInput" value="${esc(
					appNameValue
				)}" required />
        <button class="cb-btn cb-btn--primary cb-btn--block" type="submit" style="margin-top:16px">Create application</button>
      </form>
      <div id="newAppErrorMsg" style="margin-top:12px">${
				errorMessage ? renderError(errorMessage) : ""
			}</div>
    </div>`;
};

/**
 * @route GET /view/apps
 * @description Handles viewing a specific app (requires OTP) or creating a new app form.
 * Query parameters determine the action:
 * - `appName` and `loginToken`: Shows OTP form for the app.
 * - `newEmail` and `loginToken`: Shows form to create a new app for the user.
 * @param {Request} req - Express request object. Expects query parameters `appName`, `newEmail`, `loginToken`.
 * @param {Response} res - Express response object.
 * @returns {void} Sends HTML content for either OTP form or new app form.
 * Sends an error message as HTML if an error occurs.
 */
router.get("/view/apps", async (req: Request, res: Response) => {
	try {
		const spec = z.object({
			appName: z.string().optional(),
			// Empty for verified sessions, which don't need one.
			loginToken: z.string().default(""),
			newEmail: z.string().email().optional(),
		});
		type specType = z.infer<typeof spec>;
		const query = validateSpec<specType>(spec, req.query);
		const { appName, newEmail, loginToken } = query;
		if (appName && req.session.email && (await sessionIsVerified(req.session))) {
			const user = await services.users.findOne({ email: req.session.email });
			const app = user && (await services.appKeys.findOne({ appName, user }));
			if (!app) throw new Error("Application not found.");
			req.session.appName = appName;
			res.setHeader("HX-Redirect", "/");
			return res.send();
		}
		if (appName && loginToken) {
			const userEmailFromSession = req.session.email;
			const appsHTML = await getViewApps(
				appName as string,
				loginToken as string,
				userEmailFromSession
			);
			return res.send(appsHTML);
		} else if (newEmail) {
			const user = await panelUser(req, newEmail, loginToken);

			if (!user)
				throw new Error(
					"User not found for creating a new app. Please log in again."
				);

			return res.send(newAppForm(user.email, loginToken as string));
		} else {
			throw new Error(
				"Invalid parameters. Please select an app or choose to create a new one."
			);
		}
	} catch (error: any) {
		const message =
			error instanceof ZodError
				? error.errors[0].message
				: error?.message || "Something went wrong navigating apps section!!!";
		// Target for this error message might need to be specific if this is within an HTMX swap
		return res.send(renderError(message));
	}
});

/**
 * @route POST /view/apps
 * @description Handles creation of a new application.
 * Expects `loginToken` in query and app details (email, appName) in `req.body`.
 * After creating the app, it shows the OTP form for the newly created app.
 * @param {Request} req - Express request object. Query: `loginToken`. Body: `email`, `appName`.
 * @param {Response} res - Express response object.
 * @returns {void} Sends HTML content for the OTP form of the newly created app.
 * Sends an error message as HTML if an error occurs.
 */
router.post("/view/apps", async (req: Request, res: Response) => {
	const querySpec = z.object({ loginToken: z.string().default("") });
	type querySpecType = z.infer<typeof querySpec>;
	const query = validateSpec<querySpecType>(querySpec, req.query);

	const bodySpec = z
		.object({
			email: z.string().email(),
			appName: z.string(),
		})
		.required();
	type bodySpecType = z.infer<typeof bodySpec>;
	const body = validateSpec<bodySpecType>(bodySpec, req.body);
	const { loginToken } = query;
	try {
		const user = await panelUser(req, body.email, loginToken);
		if (!user) throw new Error("Your sign-in has expired. Please log in again.");

		const { appName } = await createApplication(body);

		// A verified session opens the new app straight away.
		if (req.session.email === user.email && (await sessionIsVerified(req.session))) {
			req.session.appName = appName;
			res.setHeader("HX-Redirect", "/");
			return res.send();
		}
		const appsHTML = await getViewApps(appName, loginToken, user.email);
		return res.send(appsHTML);
	} catch (error: any) {
		const message =
			error instanceof ZodError
				? error.errors.map((e) => e.message).join(", ")
				: error?.message || "Failed to create application.";
		return res.send(
			newAppForm(body.email, loginToken as string, body.appName || "", message)
		);
	}
});

/**
 * @route GET /view/apps/delete-confirmation
 * @description Provides confirmation buttons (Cancel/Delete) for deleting an application (HTMX).
 * @param {Request} req - Express request object. Expects query parameters: `appName`, `loginToken`, `email`, `appIndex`.
 * @param {Response} res - Express response object.
 * @returns {void} Sends HTML with "Cancel" and "Delete" options.
 * Sends an error message as HTML if an error occurs.
 */
router.get(
	"/view/apps/delete-confirmation",
	async (req: Request, res: Response) => {
		try {
			const { appName, loginToken, email, appIndex } = req.query;
			if (!appName || !loginToken || !email || appIndex === undefined) {
				throw new Error("Missing parameters for delete confirmation.");
			}
			const encodedAppName = encodeURIComponent(appName as string);
			const encodedLoginToken = encodeURIComponent(loginToken as string);
			const encodedEmail = encodeURIComponent(email as string);

			const confirmationHTML = `
        <div class="cb-confirm">
          <span class="cb-note">Delete ${esc(appName)} and all its logs?</span>
          <button
            type="button"
            class="cb-btn cb-btn--sm"
            hx-trigger="click"
            hx-target="#app-delete-box-${appIndex}"
            hx-swap="innerHTML"
            hx-get="/view/apps/delete-cancel?appName=${encodedAppName}&loginToken=${encodedLoginToken}&email=${encodedEmail}&appIndex=${appIndex}">Cancel</button>
          <button
            type="button"
            class="cb-btn cb-btn--danger cb-btn--sm"
            hx-trigger="click"
            hx-target="#appsListContainer"
            hx-swap="outerHTML"
            hx-delete="/view/apps?appName=${encodedAppName}&loginToken=${encodedLoginToken}&email=${encodedEmail}&appIndex=${appIndex}">Confirm</button>
        </div>
      `;
			return res.send(confirmationHTML);
		} catch (error: any) {
			const message =
				error instanceof ZodError
					? error.errors[0].message
					: error?.message || "Error showing delete confirmation.";
			return res.status(500).send(renderError(message));
		}
	}
);

/**
 * @route GET /view/apps/delete-cancel
 * @description Reverts the delete confirmation UI to the initial "Delete" link (HTMX).
 * @param {Request} req - Express request object. Expects query parameters: `appName`, `loginToken`, `email`, `appIndex`.
 * @param {Response} res - Express response object.
 * @returns {void} Sends HTML for the "Delete" link.
 * Sends an error message as HTML if an error occurs.
 */
router.get("/view/apps/delete-cancel", async (req: Request, res: Response) => {
	try {
		const { appName, loginToken, email, appIndex } = req.query;
		if (!appName || !loginToken || !email || appIndex === undefined) {
			throw new Error("Missing parameters for delete cancellation.");
		}
		const encodedAppName = encodeURIComponent(appName as string);
		const encodedLoginToken = encodeURIComponent(loginToken as string);
		const encodedEmail = encodeURIComponent(email as string);

		const cancelHTML = `
      <button
        type="button"
        class="cb-btn cb-btn--danger cb-btn--sm"
        hx-trigger="click"
        hx-target="#app-delete-box-${appIndex}"
        hx-swap="innerHTML"
        hx-get="/view/apps/delete-confirmation?appName=${encodedAppName}&loginToken=${encodedLoginToken}&email=${encodedEmail}&appIndex=${appIndex}">Delete</button>
      `;
		return res.send(cancelHTML);
	} catch (error: any) {
		const message =
			error instanceof ZodError
				? error.errors[0].message
				: error?.message || "Error cancelling deletion.";
		return res.status(500).send(renderError(message));
	}
});

/**
 * @route DELETE /view/apps
 * @description Deletes a specified application.
 * Expects query parameters `appName`, `loginToken`, `email`.
 * After deletion, it re-fetches and sends the updated list of applications.
 * @param {Request} req - Express request object. Query: `appName`, `loginToken`, `email`.
 * @param {Response} res - Express response object.
 * @returns {void} Sends an HTML string containing the updated list of applications.
 * Sends an error message as HTML if an error occurs (e.g., invalid user, app not found).
 */
router.delete("/view/apps", async (req: Request, res: Response) => {
	const querySpec = z.object({
		appName: z.string(),
		loginToken: z.string().default(""),
		email: z.string().email(),
	});
	type querySpecType = z.infer<typeof querySpec>;
	const query = validateSpec<querySpecType>(querySpec, req.query);
	const { appName, loginToken, email } = query;
	try {
		// Deleting destroys data, so the loginToken (given to anyone who types
		// the email) isn't enough: this session must have passed an OTP.
		const verified =
			req.session.email === email && (await sessionIsVerified(req.session));
		const user = verified ? await services.users.findOne({ email }) : null;
		if (!user) {
			throw new Error(
				"Open one of your apps with its email code first, then delete from the app switcher."
			);
		}

		let appKeyEntry = await services.appKeys.findOne({
			appName: appName as string,
			user: user,
		});

		if (!appKeyEntry) {
			throw new Error("Application not found or does not belong to this user.");
		}

		await services.em.removeAndFlush(appKeyEntry);
		// Data is keyed by appName alone, so it goes with the app: otherwise
		// whoever creates an app with this name next would inherit it.
		await Promise.all([
			services.logs.nativeDelete({ appName }),
			services.logRollups.nativeDelete({ appName }),
			services.alertRules.nativeDelete({ appName }),
			services.issues.nativeDelete({ appName }),
		]);
		if (req.session.appName === appName) delete req.session.appName;
		logger.warn({ email, appName }, "UI-APP-DELETED");

		const existingApps = await services.appKeys.find({ user });
		return res.send(
			appsPanel(
				existingApps,
				loginToken as string,
				user.email,
				`Application '${appName}' deleted.`
			)
		);
	} catch (error: any) {
		const message =
			error instanceof ZodError
				? error.errors[0].message
				: error?.message || "Failed to delete application.";
		const panelOwner = await panelUser(req, req.session.email, loginToken);
		const existingApps = panelOwner
			? await services.appKeys.find({ user: panelOwner })
			: [];
		return res
			.status(400)
			.send(
				appsPanel(existingApps, loginToken as string, req.session.email || "", message, "error")
			);
	}
});

/**
 * @route POST /view/otp
 * @description Verifies the OTP provided by the user.
 * If OTP is valid, it authorizes the application for the session.
 * Sets `req.session.user` (apiSecret) and `req.session.appName`.
 * @param {Request} req - Express request object. Expects `req.body` with OTP and `req.query.appName`. `req.session.email` should be set.
 * @param {Response} res - Express response object.
 * @returns {void} Sends an empty response with 'HX-Redirect' header to '/' on success.
 * Sends an HTML form to re-enter email for login if OTP verification fails.
 */
router.post("/view/otp", async (req: Request, res: Response) => {
	try {
		const userEmailFromSession = req.session.email;
		if (!userEmailFromSession) {
			throw new Error(
				"Session expired or email not found. Please login again."
			);
		}
		const appName = z.string().min(1).parse(req.query.appName);
		await OTPService({ otp: req.body.otp, email: userEmailFromSession });

		const user = await services.users.findOne({ email: userEmailFromSession });
		const app = user && (await services.appKeys.findOne({ appName, user }));
		if (!app) throw new Error("Application not found.");

		logger.info({ email: userEmailFromSession, appName }, "UI-OTP-VERIFICATION-SUCCESS");

		// New session id on privilege change (prevents session fixation). The
		// session then proves the email, not one app: switching apps and other
		// devices' sessions are unaffected by this login.
		await new Promise<void>((resolve, reject) =>
			req.session.regenerate((err) => (err ? reject(err) : resolve()))
		);
		req.session.email = userEmailFromSession;
		req.session.verifiedEmail = userEmailFromSession;
		req.session.appName = appName;

		res.setHeader("HX-Redirect", "/");
		res.send();
	} catch (error: any) {
		logger.warn(
			{ email: req.session.email, error },
			"UI-OTP-VERIFICATION-FAILED"
		);
		let errorMessage = "OTP verification failed. Please try again.";
		if (error instanceof ZodError) {
			errorMessage = error.errors.map((e) => e.message).join(", ");
		} else if (error && error.message) {
			errorMessage = error.message;
		}

		const appNameQuery = req.query.appName as string;
		const userEmailForForm = req.session.email || req.body.email;

		return res
			.status(401)
			.send(otpForm(appNameQuery, userEmailForForm, errorMessage));
	}
});

/**
 * @route POST /view/authorize
 * @description Retrieves and displays the masked API secret key for the current session's application.
 * This is typically used to show the user their key after successful authentication.
 * @param {Request} req - Express request object. Expects `req.session` to contain `email` and `appName`.
 * @param {Response} res - Express response object.
 * @returns {void} Sends HTML displaying the masked API secret key and a copy icon.
 * Sends an error message as HTML if an error occurs.
 */
// POST, not GET: this replaces the live secret, and a GET can be fired by
// link previews or prefetching.
router.post("/view/authorize", authMiddleware, async (req: Request, res: Response) => {
	try {
		const { email, appName } = req.session;
		if (!email || !appName) {
			throw new Error(
				"User session not found or app not selected. Please log in."
			);
		}
		const user = await services.users.findOne({ email });
		const appKey = user && (await services.appKeys.findOne({ appName, user }));
		if (!appKey) throw new Error("Application not found.");
		const apiSecret = await rotateApiSecret(appKey);
		const apiKeyDisplayHTML = `
      <div id="apiKeyDisplaySection" style="max-width:340px">
        <p class="cb-note" style="margin:0 0 6px">API secret for <strong>${esc(
					appName
				)}</strong></p>
        <div class="cb-keybox">
          <code>${esc(maskKey(apiSecret))}</code>
          <button
            type="button"
            title="Copy API secret"
            class="cb-copybtn"
            data-secret="${esc(apiSecret)}"
            data-feedback-id="copyFeedback-${esc(appName)}"
            onclick="(function(btn){ navigator.clipboard.writeText(btn.dataset.secret).then(function(){ var el = document.getElementById(btn.dataset.feedbackId); if(el){ el.textContent = 'Copied!'; setTimeout(function(){ el.textContent=''; }, 2000); } }).catch(function(err){ console.error('Failed to copy: ', err); }); })(this)">${svgContent.replace(
						"<svg",
						'<svg width="18" height="18"'
					)}</button>
        </div>
        <span id="copyFeedback-${esc(
					appName
				)}" class="cb-ok-note" style="display:block; height:16px; margin-top:4px"></span>
      </div>
    `;
		logger.info({ appName, email }, "UI-API-KEY-REVEALED");
		return res.send(apiKeyDisplayHTML);
	} catch (error: any) {
		const message =
			error instanceof ZodError
				? error.errors[0].message
				: error?.message || "Could not retrieve API key.";
		return res.status(500).send(renderError(message));
	}
});

export const ViewController = router;
