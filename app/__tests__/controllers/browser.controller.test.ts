import express from "express";
import request from "supertest";
import { BrowserController, toLog } from "../../controllers/browser.controller";
import { storeLogs } from "../../controllers/api.controller";
import { services } from "../../config/db";

jest.mock("../../controllers/api.controller", () => ({ storeLogs: jest.fn() }));
jest.mock("../../config/db", () => ({ services: { appKeys: { findOne: jest.fn() } } }));
// Building the real limiters opens Redis connections.
jest.mock("../../utils/rateLimiter.util", () => ({ browserLimiter: [] }));

const KEY = "chbxpk_test";
const app = express();
app.use(express.json());
app.use("/api", BrowserController);

const appKey = {
	appName: "shop",
	status: "active",
	browserKey: KEY,
	allowedOrigins: ["https://shop.test"],
};
const findOne = services.appKeys.findOne as jest.Mock;
const event = { message: "boom", type: "TypeError", stack: "TypeError: boom\n    at a (https://shop.test/x.js:1:2)" };

const post = (body: unknown, origin?: string, type = "text/plain") => {
	const r = request(app).post(`/api/browser/${KEY}/events`).set("Content-Type", type);
	if (origin) r.set("Origin", origin);
	return r.send(typeof body === "string" ? body : JSON.stringify(body));
};

describe("POST /api/browser/:key/events", () => {
	beforeEach(() => {
		jest.clearAllMocks();
		findOne.mockImplementation(async (q: { browserKey: string }) => (q.browserKey === KEY ? appKey : null));
	});

	it("stores events sent as text/plain (sendBeacon) from an allowed origin", async () => {
		const res = await post({ events: [event] }, "https://shop.test");
		expect(res.status).toBe(204);
		expect(res.headers["access-control-allow-origin"]).toBe("https://shop.test");
		expect(storeLogs).toHaveBeenCalledTimes(1);
		const [appName, logs] = (storeLogs as jest.Mock).mock.calls[0];
		expect(appName).toBe("shop");
		expect(logs[0]).toMatchObject({ level: "error", key: "BROWSER_ERROR", error: { message: "boom" } });
	});

	it("accepts application/json too", async () => {
		const res = await post({ events: [event] }, "https://shop.test", "application/json");
		expect(res.status).toBe(204);
	});

	it("refuses other sites", async () => {
		const res = await post({ events: [event] }, "https://evil.test");
		expect(res.status).toBe(403);
		expect(res.headers["access-control-allow-origin"]).toBeUndefined();
		expect(storeLogs).not.toHaveBeenCalled();
	});

	it("refuses requests with no Origin (not a web page)", async () => {
		expect((await post({ events: [event] })).status).toBe(403);
	});

	it("refuses unknown and disabled keys", async () => {
		const res = await request(app)
			.post("/api/browser/chbxpk_nope/events")
			.set("Origin", "https://shop.test")
			.send({ events: [event] });
		expect(res.status).toBe(401);

		findOne.mockResolvedValueOnce({ ...appKey, status: "disabled" });
		expect((await post({ events: [event] }, "https://shop.test")).status).toBe(401);
	});

	it("rejects bad bodies and oversized batches", async () => {
		expect((await post("not json", "https://shop.test")).status).toBe(400);
		expect((await post({ events: [] }, "https://shop.test")).status).toBe(400);
		const many = Array.from({ length: 21 }, () => event);
		expect((await post({ events: many }, "https://shop.test")).status).toBe(400);
		expect(storeLogs).not.toHaveBeenCalled();
	});

	it("answers the CORS preflight", async () => {
		const res = await request(app)
			.options(`/api/browser/${KEY}/events`)
			.set("Origin", "https://shop.test");
		expect(res.status).toBe(204);
		expect(res.headers["access-control-allow-methods"]).toBe("POST");
	});
});

describe("toLog", () => {
	it("keeps the query string out of the unencrypted context", () => {
		const log = toLog({ level: "error", message: "x", url: "https://shop.test/cart?token=abc#x" }, "shop", "UA");
		expect(log.context.page).toBe("https://shop.test/cart");
		expect(log.data).toEqual({ url: "https://shop.test/cart?token=abc#x" });
	});

	it("keeps info messages out of the error field", () => {
		const log = toLog({ level: "info", message: "Checkout opened" }, "shop");
		expect(log.error).toBeUndefined();
		expect(log.data).toEqual({ message: "Checkout opened" });
	});
});
