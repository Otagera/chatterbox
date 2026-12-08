/**
 * Error grouping: turning many error events into a few "issues".
 *
 * Ten thousand copies of the same crash should be one line on a page and one
 * email, not ten thousand log rows. To get there, every error event gets a
 * *fingerprint*: a hash of the parts that stay the same each time that bug
 * fires, and leave out the parts that change (user ids, timestamps, line
 * numbers that move when you edit unrelated code). Events with the same
 * fingerprint belong to the same issue.
 *
 * Choosing what goes into the hash is the whole game:
 *   - Too much detail (full message, line numbers) splits one bug into many
 *     issues: "User 41 not found" and "User 42 not found" become two.
 *   - Too little (just the error type) merges unrelated bugs: every
 *     TypeError in the app becomes one issue.
 *
 * The strategy here, in order of preference (similar to Sentry's defaults):
 *   1. The sender supplied a fingerprint: trust it. It knows best.
 *   2. There's a stack trace: error type + the top few frames that are *your*
 *      code (function name and file, no line numbers).
 *   3. Only a message: error type + the message with variable bits replaced
 *      by placeholders.
 *   4. Only a log key (an error-level log with no error object): the key.
 *
 * Everything in this file is pure (no database), so it's easy to test and to
 * experiment with.
 */
import crypto from "crypto";

export type StackFrame = {
	fn: string; // function name, or "" if anonymous
	file: string; // cleaned-up file path
	line?: number;
	col?: number;
	inApp: boolean; // your code, as opposed to node internals or node_modules
};

export type ErrorLike = {
	type?: string;
	message?: string;
	stack?: string;
};

export type GroupableLog = {
	level: string;
	key: string;
	error?: ErrorLike;
	fingerprint?: string | string[];
};

export type Grouping = {
	fingerprint: string;
	/** Short headline for lists, e.g. "TypeError: Cannot read properties of undefined". */
	title: string;
	/** Where it happened, e.g. "loadUser (src/server/users.ts)". */
	culprit: string;
	/** Which rule produced the fingerprint; handy when a grouping looks wrong. */
	via: "custom" | "stack" | "message" | "key";
};

/** How many in-app frames identify a crash site. */
const FRAMES_IN_FINGERPRINT = 3;

// V8 (Node, Chrome):  "    at fn (file:line:col)"  or  "    at file:line:col"
const V8_FRAME = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/;
// Firefox / Safari:   "fn@file:line:col"
const GECKO_FRAME = /^\s*(.*?)@(.+?):(\d+):(\d+)\s*$/;

/**
 * Strips the parts of a path that differ between machines and builds, so the
 * same file on a laptop and in a container fingerprints the same:
 *   /app/dist/src/x.js         → src/x.js
 *   file:///Users/me/proj/x.ts → x.ts (anything before a known root)
 *   https://site/assets/main-3f9a1c.js?v=2 → assets/main.js
 */
export const cleanPath = (raw: string): string => {
	let p = raw.replace(/^file:\/\//, "").replace(/[?#].*$/, "");
	p = p.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\//i, ""); // drop scheme + host
	const nm = p.lastIndexOf("node_modules/");
	const roots = ["/src/", "/app/", "/lib/", "/dist/", "/build/"];
	if (nm !== -1) p = p.slice(nm);
	else for (const root of roots) {
		const i = p.lastIndexOf(root);
		if (i !== -1) {
			p = p.slice(i + 1);
			break;
		}
	}
	// No known root: keep the last three segments so a machine-specific prefix
	// (/home/ci/…, /Users/me/…) doesn't split one issue into several.
	if (p.startsWith("/")) p = p.split("/").slice(-3).join("/");
	// Bundlers add content hashes to file names; they change on every build.
	p = p.replace(/[-.][0-9a-f]{6,}(?=\.\w+$)/i, "");
	// A page's own inline <script> reports the page URL, which for the home
	// page cleans down to nothing.
	return p || "/";
};

// Browser extensions inject scripts into pages and their errors land in your
// handlers too; they are never your code.
const EXTENSION_URL = /^(chrome|moz|safari(-web)?|ms-browser)-extension:/;

const isInApp = (file: string) =>
	!EXTENSION_URL.test(file) &&
	!file.includes("node_modules") &&
	!file.startsWith("node:") &&
	!file.startsWith("internal/") &&
	file !== "<anonymous>" &&
	file !== "native";

/** One stack line's raw parts (file not cleaned), or null if it isn't a frame. */
export const matchFrame = (line: string) => {
	const m = V8_FRAME.exec(line) || GECKO_FRAME.exec(line);
	if (!m) return null;
	const [, fn = "", file, ln, col] = m;
	return { fn: fn.replace(/^async /, "").trim(), file, line: Number(ln), col: Number(col) };
};

/** Parses a JavaScript stack trace into frames, top (most recent) first. */
export const parseStack = (stack?: string): StackFrame[] => {
	if (!stack) return [];
	const frames: StackFrame[] = [];
	for (const line of stack.split("\n")) {
		const m = V8_FRAME.exec(line) || GECKO_FRAME.exec(line);
		if (!m) continue; // the "TypeError: message" header, or noise
		const [, fn = "", file, ln, col] = m;
		const cleanFn = fn.replace(/^async /, "").replace(/^new /, "").trim();
		frames.push({
			fn: cleanFn === "<anonymous>" ? "" : cleanFn,
			file: cleanPath(file),
			line: Number(ln),
			col: Number(col),
			inApp: isInApp(file),
		});
	}
	return frames;
};

/**
 * Replaces the parts of a message that vary between occurrences of the same
 * bug with placeholders, so they group together:
 *   "User 4821 not found"            → "User <n> not found"
 *   "Timeout after 3012ms on /a/9f2" → "Timeout after <n>ms on <path>"
 */
export const normalizeMessage = (message: string): string =>
	message
		.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
		.replace(/\b[0-9a-f]{24}\b/gi, "<id>") // Mongo ObjectIds
		.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>")
		.replace(/\bhttps?:\/\/\S+/g, "<url>")
		.replace(/(^|\s)\/[\w./-]+/g, "$1<path>")
		.replace(/(["'`]).*?\1/g, "<str>")
		.replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
		.replace(/\d+(\.\d+)?/g, "<n>")
		.replace(/\s+/g, " ")
		.trim();

const hash = (parts: string[]) =>
	crypto.createHash("sha1").update(parts.join("\u0000")).digest("hex");

/**
 * Minified browser bundles rename functions on every build ("t", "Xe"), so a
 * frame's function name can't identify a crash site there. One- or two-letter
 * names, or code squeezed onto line 1, give minification away. (Anonymous
 * functions don't: they're common in ordinary code.)
 */
export const looksMinified = (f: StackFrame) =>
	/^[\w$]{1,2}$/.test(f.fn) || (f.line === 1 && (f.col ?? 0) > 300);

// A minified name ("Xe") tells you nothing, so show just the file then.
const frameLabel = (f: StackFrame) => (f.fn && !looksMinified(f) ? `${f.fn} (${f.file})` : f.file);

/** First line of the message, capped, for the issue's headline. */
const headline = (type: string | undefined, message: string | undefined, fallback: string) => {
	const msg = (message || "").split("\n")[0].trim().slice(0, 200);
	if (type && msg) return `${type}: ${msg}`;
	return type || msg || fallback;
};

const isErrorLevel = (level: string) => level === "error" || level === "fatal";

/**
 * Works out which issue a log belongs to, or null if it isn't an error.
 * Only error and fatal logs are grouped.
 */
export const groupingFor = (log: GroupableLog): Grouping | null => {
	if (!isErrorLevel(log.level)) return null;

	const err = log.error || {};
	// The header line of a stack ("TypeError: boom") names the type when the
	// sender didn't send one separately.
	const type = err.type || /^(\w*Error|\w*Exception)\b/.exec(err.stack || "")?.[1];
	const frames = parseStack(err.stack);
	const appFrames = frames.filter((f) => f.inApp);
	// No frames from your code (e.g. it died inside a library)? Use the raw
	// top frames rather than nothing.
	const keyFrames = (appFrames.length ? appFrames : frames).slice(0, FRAMES_IN_FINGERPRINT);
	const culprit = keyFrames[0] ? frameLabel(keyFrames[0]) : log.key;
	const title = headline(type, err.message, log.key);

	// 1. Sender's own fingerprint.
	if (log.fingerprint && log.fingerprint.length) {
		const parts = Array.isArray(log.fingerprint) ? log.fingerprint : [log.fingerprint];
		return { fingerprint: hash(["custom", ...parts]), title, culprit, via: "custom" };
	}

	// 2. Stack trace: type + top in-app frames, without line numbers.
	if (keyFrames.length) {
		// Minified code: function names change every build, so use file names
		// only. Those alone would lump a whole bundle's errors together, so
		// the normalized message joins the hash. (Real trackers un-minify with
		// source maps instead; this is the cheap approximation.)
		if (keyFrames.some(looksMinified)) {
			const parts = keyFrames.map((f) => f.file);
			const msg = normalizeMessage(err.message || "");
			return { fingerprint: hash(["stack-min", type || "", msg, ...parts]), title, culprit, via: "stack" };
		}
		const parts = keyFrames.map((f) => `${f.fn}@${f.file}`);
		return { fingerprint: hash(["stack", type || "", ...parts]), title, culprit, via: "stack" };
	}

	// 3. Message only.
	if (err.message) {
		return {
			fingerprint: hash(["message", type || "", normalizeMessage(err.message)]),
			title,
			culprit,
			via: "message",
		};
	}

	// 4. Just the log key.
	return { fingerprint: hash(["key", log.key]), title, culprit, via: "key" };
};
