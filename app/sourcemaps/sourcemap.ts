/**
 * Reading source maps (version 3), from scratch.
 *
 * A bundler turns   src/cart.ts line 12  `function loadCart() { return cart.items }`
 * into              assets/index-3f9a.js line 1, column 48211  `function Xe(){return t.items}`
 * and writes a .map file recording, for positions in the output, where they
 * came from. A browser stack trace only knows the output position; the map
 * takes us back.
 *
 * The map is JSON:
 *   {
 *     "version": 3,
 *     "sources": ["../src/cart.ts", ...],     // original files
 *     "sourcesContent": ["...", ...],          // optional: their text
 *     "names": ["loadCart", "cart", ...],      // original identifiers
 *     "mappings": "AAAA,SAASA,GAAG;AACZ..."    // the position table
 *   }
 *
 * `mappings` is the interesting part. Lines of the OUTPUT are separated by
 * ";". Within a line, "," separates *segments*. Each segment is 1, 4 or 5
 * numbers:
 *   [output column, source index, source line, source column, name index]
 * meaning "from this output column on, the code came from that place".
 *
 * Two tricks keep it small:
 *   1. Every number is stored as the DIFFERENCE from the previous segment's
 *      value (output column resets on each new line; the others never reset).
 *      Neighbouring positions are close, so the differences are small.
 *   2. Each number is written as base64 "VLQ" (variable-length quantity):
 *      a base64 character holds 6 bits; 5 carry data and the 6th says
 *      "more characters follow". The lowest data bit of the first character
 *      is the sign. Small numbers take one character: "A" = 0, "C" = 1,
 *      "D" = -1, "E" = 2 ...
 */
import { cleanPath } from "../issues/fingerprint";

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_VALUE = new Int8Array(128).fill(-1);
for (let i = 0; i < B64.length; i++) B64_VALUE[B64.charCodeAt(i)] = i;

/** One decoded segment, every value absolute and 0-based. -1 = absent. */
export type Segment = {
	col: number; // output column
	source: number; // index into sources
	line: number; // original line
	srcCol: number; // original column
	name: number; // index into names
};

/** Decodes `mappings` into segments per output line (sorted by column). */
export const decodeMappings = (mappings: string): Segment[][] => {
	const lines: Segment[][] = [];
	let line: Segment[] = [];
	// Running totals: each segment stores differences from these.
	let col = 0;
	let source = 0;
	let srcLine = 0;
	let srcCol = 0;
	let name = 0;

	let i = 0;
	const values: number[] = [];
	while (i <= mappings.length) {
		const ch = mappings[i];
		if (i === mappings.length || ch === ";" || ch === ",") {
			if (values.length) {
				col += values[0];
				if (values.length >= 4) {
					source += values[1];
					srcLine += values[2];
					srcCol += values[3];
					if (values.length >= 5) name += values[4];
					line.push({ col, source, line: srcLine, srcCol, name: values.length >= 5 ? name : -1 });
				}
				// A 1-value segment marks output with no original (generated code).
				else line.push({ col, source: -1, line: -1, srcCol: -1, name: -1 });
				values.length = 0;
			}
			if (ch !== ",") {
				// End of an output line (or of the whole string).
				line.sort((a, b) => a.col - b.col);
				lines.push(line);
				line = [];
				col = 0;
			}
			i++;
			continue;
		}

		// One VLQ number.
		let value = 0;
		let shift = 0;
		let digit: number;
		do {
			digit = B64_VALUE[mappings.charCodeAt(i++)];
			if (digit === undefined || digit < 0) throw new Error(`Bad character in mappings at ${i - 1}`);
			value += (digit & 31) * 2 ** shift; // 5 data bits
			shift += 5;
		} while (digit & 32); // 6th bit: continues
		values.push(value & 1 ? -Math.floor(value / 2) : Math.floor(value / 2)); // lowest bit: sign
	}
	return lines;
};

/**
 * Tidies a map's source path the way stack paths are tidied, so issues
 * read "src/cart.ts" whether the bundler wrote "webpack://shop/./src/cart.ts"
 * or "../../src/cart.ts".
 */
export const cleanSource = (source: string, sourceRoot = ""): string => {
	let s = sourceRoot && !/^[a-z][\w+.-]*:/i.test(source) ? `${sourceRoot.replace(/\/$/, "")}/${source}` : source;
	s = s.replace(/^[a-z][\w+.-]*:\/\/[^/]*\/?/i, ""); // webpack://shop/, file:///
	s = s.replace(/^(\.{1,2}\/)+/, "").replace(/\/\.\//g, "/");
	return cleanPath(s.startsWith("/") ? s : `/${s}`).replace(/^\//, "") || s;
};

export type OriginalPosition = {
	file: string;
	line: number; // 1-based
	column: number; // 1-based
	name?: string; // the original identifier at this exact spot, if any
	sourceLine?: string; // that line of the original file, if the map has sourcesContent
};

type RawMap = {
	version: number;
	sources?: string[];
	sourceRoot?: string;
	sourcesContent?: (string | null)[];
	names?: string[];
	mappings?: string;
	sections?: unknown;
};

/** A parsed source map that answers "where did output line:col come from?" */
export class SourceMap {
	private lines: Segment[][];
	private sources: string[];
	private names: string[];
	private content: (string | null)[];

	constructor(json: string | RawMap) {
		const raw: RawMap = typeof json === "string" ? JSON.parse(json) : json;
		if (raw.version !== 3) throw new Error("Only version 3 source maps are supported.");
		if (raw.sections) throw new Error("Indexed source maps (with sections) aren't supported.");
		if (typeof raw.mappings !== "string") throw new Error("Source map has no mappings.");
		this.lines = decodeMappings(raw.mappings);
		this.sources = (raw.sources || []).map((s) => cleanSource(s || "", raw.sourceRoot));
		this.names = raw.names || [];
		this.content = raw.sourcesContent || [];
	}

	/** Output position (1-based line and column, as in stack traces) → original. */
	lookup(line: number, column: number): OriginalPosition | null {
		const segments = this.lines[line - 1];
		if (!segments?.length) return null;
		const col = column - 1;
		// Binary search: the last segment starting at or before this column.
		let lo = 0;
		let hi = segments.length - 1;
		let found = -1;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			if (segments[mid].col <= col) {
				found = mid;
				lo = mid + 1;
			} else hi = mid - 1;
		}
		const seg = segments[found];
		if (!seg || seg.source < 0) return null;
		const text = this.content[seg.source];
		return {
			file: this.sources[seg.source] ?? "",
			line: seg.line + 1,
			column: seg.srcCol + 1,
			name: seg.name >= 0 ? this.names[seg.name] : undefined,
			sourceLine: text ? text.split("\n")[seg.line]?.slice(0, 300) : undefined,
		};
	}
}
