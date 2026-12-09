import fs from "fs";
import path from "path";
import zlib from "zlib";
import { SourceMap, cleanSource, decodeMappings } from "../../sourcemaps/sourcemap";
import { bundlePath, symbolicateStack } from "../../sourcemaps/store";
import { groupingFor } from "../../issues/fingerprint";

// cart.min.js is src/cart.js run through `uglifyjs -c -m --toplevel`: every
// function renamed, and readItems/checkout inlined away.
const fixture = (f: string) => fs.readFileSync(path.join(__dirname, "fixtures", f), "utf8");
const MAP = fixture("cart.min.js.map");

const docs = [{ appName: "shop", release: "1.0.0", file: "assets/cart.min.js", data: zlib.gzipSync(MAP) }];
jest.mock("../../config/db", () => ({
	services: {
		orm: {
			em: {
				getCollection: () => ({
					find: (q: any) => ({ toArray: async () => docs.filter((d) => d.appName === q.appName && d.release === q.release) }),
					findOne: async (q: any) => docs.find((d) => d.appName === q.appName && d.release === q.release && d.file === q.file) || null,
				}),
			},
		},
	},
}));

describe("decodeMappings", () => {
	it("decodes VLQ differences into absolute positions", () => {
		// "AAAA" = [0,0,0,0]; "EAAE" = [+2,0,0,+2]; ";" = next output line;
		// "AACA" = [0,0,+1,0] → line 1 of the source. The output column resets
		// on a new line; the source column doesn't, so it stays 2.
		expect(decodeMappings("AAAA,EAAE;AACA")).toEqual([
			[
				{ col: 0, source: 0, line: 0, srcCol: 0, name: -1 },
				{ col: 2, source: 0, line: 0, srcCol: 2, name: -1 },
			],
			[{ col: 0, source: 0, line: 1, srcCol: 2, name: -1 }],
		]);
	});

	it("reads negative and multi-character numbers", () => {
		// "gB" = 16: "g" sets the continuation bit, "B" carries the rest.
		expect(decodeMappings("gBAAA")[0][0].col).toBe(16);
		// "E" = +2, "D" = -1: the source column goes 2, then back to 1.
		const [[a, b]] = decodeMappings("AAAE,CAAD");
		expect([a.srcCol, b.srcCol]).toEqual([2, 1]);
	});

	it("rejects garbage", () => {
		expect(() => decodeMappings("A!AA")).toThrow(/Bad character/);
	});
});

describe("SourceMap.lookup (real uglify output)", () => {
	const map = new SourceMap(MAP);

	it("maps a minified position back to the original line and identifier", () => {
		// Column 45 of cart.min.js is `.items` in `t.items`.
		expect(map.lookup(1, 45)).toMatchObject({
			file: "src/cart.js",
			line: 7,
			name: "items",
			sourceLine: "  return cart.items.filter(function (item) { return item.owner === userId; });",
		});
	});

	it("returns null outside the mapped code", () => {
		expect(map.lookup(99, 1)).toBeNull();
	});
});

describe("cleanSource", () => {
	it("tidies the paths different bundlers write", () => {
		expect(cleanSource("webpack://shop/./src/cart.ts")).toBe("src/cart.ts");
		expect(cleanSource("../../src/cart.ts")).toBe("src/cart.ts");
		expect(cleanSource("../node_modules/react-dom/cjs/react-dom.js")).toBe("node_modules/react-dom/cjs/react-dom.js");
		expect(cleanSource("cart.ts", "/src/")).toBe("src/cart.ts");
	});
});

describe("bundlePath", () => {
	it("reduces URLs and paths to the same form", () => {
		expect(bundlePath("https://shop.test/assets/a.js?v=2")).toBe("assets/a.js");
		expect(bundlePath("/assets/a.js")).toBe("assets/a.js");
	});
});

describe("symbolicateStack", () => {
	// What Chrome reports when the button is clicked and `cart` is null.
	const stack = `TypeError: Cannot read properties of null (reading 'items')
    at n (https://shop.test/assets/cart.min.js:1:45)
    at HTMLButtonElement.<anonymous> (https://shop.test/assets/cart.min.js:1:165)`;

	it("rewrites frames to original files, lines and function names", async () => {
		const out = await symbolicateStack("shop", "1.0.0", stack);
		expect(out.mapped).toBe(2);
		expect(out.stack.split("\n")).toEqual([
			"TypeError: Cannot read properties of null (reading 'items')",
			// Named from the caller's position, where the call said `loadCart(42)`.
			"    at loadCart (src/cart.js:7:15)",
			"    at <anonymous> (src/cart.js:10:15)",
		]);
		expect(out.sourceLine).toContain("cart.items");
	});

	it("matches a site served under a sub-path", async () => {
		const out = await symbolicateStack("shop", "1.0.0", stack.replace(/shop\.test\//g, "shop.test/store/"));
		expect(out.mapped).toBe(2);
	});

	it("leaves the stack alone without a map for that release", async () => {
		const out = await symbolicateStack("shop", "2.0.0", stack);
		expect(out).toEqual({ stack, mapped: 0, sourceLine: undefined });
	});

	it("gives issues readable, build-independent grouping", async () => {
		const out = await symbolicateStack("shop", "1.0.0", stack);
		const g = groupingFor({ level: "error", key: "BROWSER_ERROR", error: { stack: out.stack } })!;
		expect(g.culprit).toBe("loadCart (src/cart.js)");
	});
});
