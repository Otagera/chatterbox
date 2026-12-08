/**
 * Storing source maps and using them to un-minify browser stack traces.
 */
import zlib from "zlib";
import { services } from "../config/db";
import { SourceMapFile } from "../entities";
import { matchFrame } from "../issues/fingerprint";
import { SourceMap } from "./sourcemap";

/** Releases kept per app; uploading a newer one drops maps beyond this. */
export const RELEASES_KEPT = 10;
/** Mongo documents max out at 16 MB; leave room for the other fields. */
const MAX_STORED_BYTES = 15 * 1024 * 1024;

const collection = () => services.orm.em.getCollection<any>(SourceMapFile);

/**
 * "https://site.test/app/assets/x.js?v=2" → "app/assets/x.js". Uploads and
 * stack frames both go through this, so they meet in the middle.
 */
export const bundlePath = (urlOrPath: string): string => {
	let p = urlOrPath.trim();
	try {
		if (/^[a-z][\w+.-]*:\/\//i.test(p)) p = new URL(p).pathname;
	} catch {
		/* not a URL */
	}
	return decodeURIComponent(p.replace(/[?#].*$/, "")).replace(/^\/+/, "");
};

/* ---------- caches (per process) ---------- */

// Parsing a big map takes tens of milliseconds, so keep a few parsed ones.
const PARSED_KEPT = 8;
const parsed = new Map<string, SourceMap>();
// Which files have maps, per release, so a stack with no map costs one
// query a minute rather than one per event.
const FILES_TTL_MS = 60_000;
const fileLists = new Map<string, { files: string[]; at: number }>();

const forget = (appName: string, release: string) => {
	const prefix = `${appName}\0${release}\0`;
	fileLists.delete(`${appName}\0${release}`);
	for (const k of parsed.keys()) if (k.startsWith(prefix)) parsed.delete(k);
};

/* ---------- upload / list ---------- */

export const saveSourceMap = async (appName: string, release: string, file: string, json: string) => {
	// Parse once now so a broken map is refused at upload, not at crash time.
	new SourceMap(json);
	const data = zlib.gzipSync(json);
	if (data.length > MAX_STORED_BYTES) {
		throw new Error(`That map is ${Math.round(data.length / 1e6)} MB even compressed; the limit is 15 MB.`);
	}
	const now = new Date();
	await collection().updateOne(
		{ appName, release, file },
		{
			$set: { size: Buffer.byteLength(json), data, updatedAt: now },
			$setOnInsert: { createdAt: now },
		},
		{ upsert: true }
	);
	forget(appName, release);
	await pruneOldReleases(appName);
};

/** Deletes maps for all but the RELEASES_KEPT most recently uploaded releases. */
const pruneOldReleases = async (appName: string) => {
	const releases = await collection()
		.aggregate([
			{ $match: { appName } },
			{ $group: { _id: "$release", last: { $max: "$updatedAt" } } },
			{ $sort: { last: -1 } },
			{ $skip: RELEASES_KEPT },
		])
		.toArray();
	if (releases.length) {
		await collection().deleteMany({ appName, release: { $in: releases.map((r) => r._id) } });
	}
};

export const listSourceMaps = async (appName: string) =>
	collection()
		.aggregate([
			{ $match: { appName } },
			{ $group: { _id: "$release", files: { $push: "$file" }, bytes: { $sum: "$size" }, last: { $max: "$updatedAt" } } },
			{ $sort: { last: -1 } },
		])
		.toArray()
		.then((rows) => rows.map((r) => ({ release: r._id as string, files: r.files as string[], bytes: r.bytes as number, uploadedAt: r.last as Date })));

/* ---------- lookup ---------- */

const filesFor = async (appName: string, release: string) => {
	const key = `${appName}\0${release}`;
	const hit = fileLists.get(key);
	if (hit && Date.now() - hit.at < FILES_TTL_MS) return hit.files;
	const rows = await collection().find({ appName, release }, { projection: { file: 1 } }).toArray();
	const files = rows.map((r) => r.file as string);
	fileLists.set(key, { files, at: Date.now() });
	return files;
};

/**
 * The map for the bundle a frame points at. Matches on the end of the path
 * so a site served under /shop/ still finds a map uploaded as assets/x.js.
 */
const mapFor = async (appName: string, release: string, frameFile: string) => {
	const path = bundlePath(frameFile);
	const files = await filesFor(appName, release);
	const file = files
		.filter((f) => path === f || path.endsWith(`/${f}`))
		.sort((a, b) => b.length - a.length)[0];
	if (!file) return null;

	const key = `${appName}\0${release}\0${file}`;
	let map = parsed.get(key);
	if (map) {
		parsed.delete(key); // re-insert: Map order doubles as least-recently-used order
		parsed.set(key, map);
		return map;
	}
	const doc = await collection().findOne({ appName, release, file });
	if (!doc?.data) return null;
	// The driver hands Buffers back wrapped in a BSON Binary.
	const buf: Buffer = Buffer.isBuffer(doc.data) ? doc.data : Buffer.from(doc.data.buffer);
	map = new SourceMap(zlib.gunzipSync(buf).toString("utf8"));
	parsed.set(key, map);
	if (parsed.size > PARSED_KEPT) parsed.delete(parsed.keys().next().value!);
	return map;
};

export type Symbolicated = {
	stack: string;
	/** Frames that a map resolved. 0 means the stack came back unchanged. */
	mapped: number;
	/** The original source line of the top resolved frame, if the map has it. */
	sourceLine?: string;
};

/**
 * Rewrites a minified stack into original files, lines and names.
 *
 * Function names take one more trick. A frame's own position is *inside*
 * the function, and the map only names identifiers at exact spots, so it
 * can't tell us what the function was called. But the frame below it
 * points at the line that CALLED this function, and the identifier there
 * is the function's original name. So frame i is named by looking up frame
 * i+1's position. The bottom frame has no caller and stays anonymous.
 */
export const symbolicateStack = async (appName: string, release: string, stack: string): Promise<Symbolicated> => {
	const lines = stack.split("\n");
	const frames = lines.map((l) => matchFrame(l));

	const positions = await Promise.all(
		frames.map(async (f) => {
			if (!f) return null;
			const map = await mapFor(appName, release, f.file);
			return map ? map.lookup(f.line, f.col) : null;
		})
	);

	let mapped = 0;
	let sourceLine: string | undefined;
	const out = lines.map((line, i) => {
		const pos = positions[i];
		if (!frames[i] || !pos) return line;
		mapped++;
		if (sourceLine === undefined) sourceLine = pos.sourceLine;
		// The next frame line down is the caller.
		let caller: number | undefined;
		for (let j = i + 1; j < frames.length; j++) if (frames[j]) { caller = j; break; }
		const name = (caller !== undefined && positions[caller]?.name) || "<anonymous>";
		return `    at ${name} (${pos.file}:${pos.line}:${pos.column})`;
	});

	return { stack: mapped ? out.join("\n") : stack, mapped, sourceLine };
};
