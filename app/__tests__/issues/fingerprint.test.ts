import {
	cleanPath,
	groupingFor,
	normalizeMessage,
	parseStack,
} from "../../issues/fingerprint";

const nodeStack = (line: number, userId = 41) => `TypeError: Cannot read properties of undefined (reading 'email') for user ${userId}
    at loadUser (/app/dist/src/server/users.js:${line}:17)
    at async handler (/app/dist/src/server/routes.js:88:5)
    at Layer.handle (/app/node_modules/express/lib/router/layer.js:95:5)
    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)`;

const err = (stack: string, message = "boom") => ({
	level: "error",
	key: "REQUEST_FAILED",
	error: { message, stack },
});

describe("parseStack", () => {
	it("reads V8 frames, marks library and node frames as not in-app", () => {
		const frames = parseStack(nodeStack(12));
		expect(frames.map((f) => [f.fn, f.file, f.inApp])).toEqual([
			["loadUser", "src/server/users.js", true],
			["handler", "src/server/routes.js", true],
			["Layer.handle", "node_modules/express/lib/router/layer.js", false],
			["process.processTicksAndRejections", "node:internal/process/task_queues", false],
		]);
	});

	it("reads Firefox/Safari frames", () => {
		const [f] = parseStack("save@https://site.test/assets/main-3f9a1c2b.js:1:200");
		expect(f).toMatchObject({ fn: "save", file: "assets/main.js", inApp: true });
	});
});

describe("browser stacks", () => {
	it("never counts browser-extension frames as your code", () => {
		const [ext, mine] = parseStack(`TypeError: x
    at inject (chrome-extension://abcdef/content.js:1:20)
    at save (https://site.test/assets/app.js:10:5)`);
		expect(ext).toMatchObject({ file: "content.js", inApp: false });
		expect(mine.inApp).toBe(true);
	});

	it("groups minified errors across builds by file and message, not renamed functions", () => {
		const build = (hash: string, fn: string, col: number) => ({
			level: "error",
			key: "BROWSER_ERROR",
			error: {
				type: "TypeError",
				message: "Cannot read properties of null (reading 'id')",
				stack: `TypeError: Cannot read properties of null (reading 'id')
    at ${fn} (https://site.test/assets/index-${hash}.js:1:${col})`,
			},
		});
		const a = groupingFor(build("3f9a1c2b", "Xe", 48211))!;
		const b = groupingFor(build("77d0e4aa", "Qt", 50102))!;
		expect(a.fingerprint).toBe(b.fingerprint);

		const other = groupingFor({
			...build("3f9a1c2b", "Xe", 48211),
			error: { type: "TypeError", message: "x is not a function", stack: "TypeError\n    at Xe (https://site.test/assets/index-3f9a1c2b.js:1:48211)" },
		})!;
		expect(other.fingerprint).not.toBe(a.fingerprint);
	});

	it("still uses function names for readable code, anonymous frames included", () => {
		const a = groupingFor(err("Error\n    at /app/src/a.js:3:1\n    at run (/app/src/b.js:9:2)", "one"))!;
		const b = groupingFor(err("Error\n    at /app/src/a.js:4:1\n    at run (/app/src/b.js:9:2)", "two"))!;
		expect(a.fingerprint).toBe(b.fingerprint);
	});
});

describe("cleanPath", () => {
	it("makes laptop and container paths agree", () => {
		expect(cleanPath("/Users/me/proj/src/a.ts")).toBe("src/a.ts");
		expect(cleanPath("/app/dist/src/a.js")).toBe("src/a.js");
		expect(cleanPath("/home/ci/work/tools/bin/cli.js")).toBe("tools/bin/cli.js");
	});
});

describe("normalizeMessage", () => {
	it("replaces ids, numbers, quoted values and emails", () => {
		expect(normalizeMessage("User 4821 not found")).toBe("User <n> not found");
		expect(normalizeMessage(`No such key 'abc' for a@b.co`)).toBe("No such key <str> for <email>");
		expect(normalizeMessage("doc 64b7f0c2a1e4d93b2c8f1a77 missing")).toBe("doc <id> missing");
	});
});

describe("groupingFor", () => {
	it("ignores logs below error level", () => {
		expect(groupingFor({ level: "warn", key: "SLOW" })).toBeNull();
	});

	it("groups the same crash together even when line numbers and ids change", () => {
		const a = groupingFor(err(nodeStack(12, 41)))!;
		const b = groupingFor(err(nodeStack(15, 99)))!;
		expect(a.via).toBe("stack");
		expect(a.fingerprint).toBe(b.fingerprint);
		expect(a.culprit).toBe("loadUser (src/server/users.js)");
		expect(a.title).toBe("TypeError: boom");
	});

	it("keeps crashes in different functions apart", () => {
		const other = nodeStack(12).replace("loadUser", "saveUser");
		expect(groupingFor(err(nodeStack(12)))!.fingerprint).not.toBe(
			groupingFor(err(other))!.fingerprint
		);
	});

	it("falls back to the normalized message when there's no stack", () => {
		const a = groupingFor({ level: "error", key: "K", error: { type: "DbError", message: "Row 7 locked" } })!;
		const b = groupingFor({ level: "error", key: "K", error: { type: "DbError", message: "Row 9 locked" } })!;
		expect(a.via).toBe("message");
		expect(a.fingerprint).toBe(b.fingerprint);
	});

	it("falls back to the log key for a bare error log", () => {
		const g = groupingFor({ level: "fatal", key: "UPLOAD_FAILED" })!;
		expect(g.via).toBe("key");
		expect(g.title).toBe("UPLOAD_FAILED");
	});

	it("trusts a fingerprint sent by the app", () => {
		const a = groupingFor({ ...err(nodeStack(1)), fingerprint: ["payments", "timeout"] })!;
		const b = groupingFor({ ...err(nodeStack(1).replace("loadUser", "x")), fingerprint: ["payments", "timeout"] })!;
		expect(a.via).toBe("custom");
		expect(a.fingerprint).toBe(b.fingerprint);
	});
});
