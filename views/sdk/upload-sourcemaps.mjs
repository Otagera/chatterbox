#!/usr/bin/env node
/**
 * Uploads a build's source maps to Chatterbox, so browser errors from that
 * release show your original code.
 *
 *   CHATTERBOX_APP_NAME=shop CHATTERBOX_API_SECRET=chbxsk_... \
 *     node upload-sourcemaps.mjs --url https://chatterbox.example \
 *       --release 1.4.2 [--prefix assets/] [--delete] dist
 *
 * Every *.map under the folder is sent as the map for the file it sits next
 * to, named by its path inside the folder: dist/assets/index-3f9a.js.map is
 * the map for "assets/index-3f9a.js". If your site serves the build from a
 * sub-path, that still matches. Use --prefix if the paths inside the folder
 * don't match the URL paths at all.
 *
 * --delete removes each map after it uploads, so it isn't deployed with
 * your site (anyone could otherwise download your original source).
 *
 * Needs Node 18+ (built-in fetch). No dependencies.
 */
import { readdir, readFile, unlink } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const args = process.argv.slice(2);
const flag = (name) => {
	const i = args.indexOf(`--${name}`);
	if (i === -1) return undefined;
	const value = args[i + 1];
	args.splice(i, 2);
	return value;
};
const has = (name) => {
	const i = args.indexOf(`--${name}`);
	if (i !== -1) args.splice(i, 1);
	return i !== -1;
};

const url = (flag("url") || process.env.CHATTERBOX_URL || "").replace(/\/$/, "");
const release = flag("release") || process.env.CHATTERBOX_RELEASE;
const prefix = flag("prefix") || "";
const remove = has("delete");
const dir = args[0];
const appName = process.env.CHATTERBOX_APP_NAME;
const secret = process.env.CHATTERBOX_API_SECRET;

if (!url || !release || !dir || !appName || !secret) {
	console.error(
		"Usage: CHATTERBOX_APP_NAME=… CHATTERBOX_API_SECRET=… node upload-sourcemaps.mjs --url <chatterbox> --release <version> [--prefix <path/>] [--delete] <build dir>"
	);
	process.exit(2);
}

const findMaps = async (folder) => {
	const out = [];
	for (const entry of await readdir(folder, { withFileTypes: true })) {
		const path = join(folder, entry.name);
		if (entry.isDirectory()) out.push(...(await findMaps(path)));
		else if (entry.name.endsWith(".js.map") || entry.name.endsWith(".mjs.map")) out.push(path);
	}
	return out;
};

const maps = await findMaps(dir);
if (!maps.length) {
	console.error(`No .js.map files under ${dir}. Is source map output turned on in your build?`);
	process.exit(1);
}

let failed = 0;
for (const mapPath of maps) {
	const file = prefix + relative(dir, mapPath).split(sep).join("/").replace(/\.map$/, "");
	const endpoint = `${url}/api/sourcemaps?release=${encodeURIComponent(release)}&file=${encodeURIComponent(file)}`;
	try {
		const res = await fetch(endpoint, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${secret}`,
				appName,
				// Not application/json: maps are often bigger than the server's
				// JSON body limit.
				"Content-Type": "application/octet-stream",
			},
			body: await readFile(mapPath),
		});
		const body = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(body.message || `HTTP ${res.status}`);
		console.log(`✓ ${file}`);
		if (remove) await unlink(mapPath);
	} catch (error) {
		failed++;
		console.error(`✗ ${file}: ${error.message}`);
	}
}
console.log(`${maps.length - failed}/${maps.length} maps uploaded for ${appName} ${release}.`);
process.exit(failed ? 1 : 0);
