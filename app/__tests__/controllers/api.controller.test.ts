import express, { NextFunction, Request, Response } from "express";
import request from "supertest";
import { APIController } from "../../controllers/api.controller";
import { services } from "../../config/db";
import { IAppKey } from "../../interfaces";
import { encryptObj } from "../../utils/security.util";

// Shared with the mocked middleware so tests can inspect what routes changed.
const mockAppKey = { appName: "test-app", status: "active" } as IAppKey;

jest.mock("../../middlewares/auth.middleware", () => ({
	apiAuthMiddleware: (req: Request, _res: Response, next: NextFunction) => {
		req.appName = "test-app";
		req.appKey = mockAppKey;
		next();
	},
}));

jest.mock("../../issues/issue.service", () => ({ recordIssues: jest.fn() }));

jest.mock("../../config/db", () => ({
	services: {
		logs: {
			create: jest.fn(),
			findByCursor: jest.fn(),
		},
		em: {
			flush: jest.fn().mockResolvedValue(true),
		},
	},
}));

const app = express();
app.use(express.json());
app.use("/api", APIController);

describe("API Controller", () => {
	afterEach(() => {
		jest.clearAllMocks();
	});

	describe("POST /api/logs", () => {
		it("should return 200 OK and success message for a valid log", async () => {
			const validLog = {
				log: {
					level: "info",
					name: "Test Log",
					time: Date.now(),
					key: "TEST_KEY",
					appName: "test-app",
				},
			};

			const response = await request(app).post("/api/logs").send(validLog);

			expect(response.status).toBe(200);
			expect(response.body).toEqual({
				success: true,
				message: "Logged successfully",
			});
			expect(services.logs.create).toHaveBeenCalledTimes(1);
			expect(services.em.flush).toHaveBeenCalledTimes(1);
		});

		it("should return 400 Bad Request for an invalid log (missing required fields)", async () => {
			const invalidLog = {
				log: {
					level: "info",
					// Missing 'name', 'time', 'key', 'appName'
				},
			};

			const response = await request(app).post("/api/logs").send(invalidLog);

			expect(response.status).toBe(400);
			expect(response.body.success).toBe(false);
			expect(response.body.message).toBeDefined();
			expect(services.logs.create).not.toHaveBeenCalled();
		});
	});

	describe("POST /api/logs/bulk", () => {
		it("should return 200 OK and success message for a valid bulk log request", async () => {
			const validBulkLog = {
				logs: [
					{
						level: "info",
						name: "Bulk Log 1",
						time: Date.now(),
						key: "BULK_KEY_1",
						appName: "test-app",
					},
					{
						level: "error",
						name: "Bulk Log 2",
						time: Date.now(),
						key: "BULK_KEY_2",
						appName: "test-app",
					},
				],
			};

			const response = await request(app)
				.post("/api/logs/bulk")
				.send(validBulkLog);

			expect(response.status).toBe(200);
			expect(response.body).toEqual({
				success: true,
				message: "Bulk Logs successfully",
			});
			expect(services.logs.create).toHaveBeenCalledTimes(2);
			expect(services.em.flush).toHaveBeenCalledTimes(1);
		});
	});

	describe("GET /api/logs", () => {
		it("returns this app's logs with data decrypted and a cursor", async () => {
			(services.logs.findByCursor as jest.Mock).mockResolvedValue({
				items: [
					{
						id: "1",
						level: "error",
						key: "SERVER_STARTED",
						data: encryptObj({ version: "3ba5711" }, "test-app"),
						error: { message: "boom", stack: "Error: boom" },
					},
				],
				hasNextPage: true,
				endCursor: "abc",
			});

			const response = await request(app).get("/api/logs?since=15m&level=error&limit=5");

			expect(response.status).toBe(200);
			expect(response.body.logs[0].data).toEqual({ version: "3ba5711" });
			expect(response.body.logs[0].error.message).toBe("boom");
			expect(response.body.nextCursor).toBe("abc");

			const [where, opts] = (services.logs.findByCursor as jest.Mock).mock.calls[0];
			expect(where.appName).toBe("test-app");
			expect(where.level).toBe("error");
			expect(Date.now() - where.createdAt.$gte.getTime()).toBeLessThan(15 * 60_000 + 5_000);
			expect(opts.first).toBe(5);
		});

		it("rejects an unparseable since", async () => {
			const response = await request(app).get("/api/logs?since=yesterday");
			expect(response.status).toBe(400);
			expect(services.logs.findByCursor).not.toHaveBeenCalled();
		});
	});

	describe("POST /api/apps/revoke", () => {
		it("disables the calling app's own key", async () => {
			const response = await request(app).post("/api/apps/revoke").send({});
			expect(response.status).toBe(200);
			expect(mockAppKey.status).toBe("disabled");
			expect(services.em.flush).toHaveBeenCalled();
		});
	});
});
