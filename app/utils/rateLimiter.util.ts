import { Request } from "express";
import { Options, rateLimit } from "express-rate-limit";
import { RedisStore } from "rate-limit-redis";
import Redis from "ioredis";
import redisClient from "./redisClient.util";

const redisStore = (prefix: string) =>
	new RedisStore({
		prefix,
		sendCommand: async (...args: [string, ...(string | number)[]]) => {
			const [command, ...commandArgs] = args;
			// ioredis's call returns a broad union; rate-limit-redis only needs the raw reply.
			return (await (redisClient as Redis).call(command, ...commandArgs)) as any;
		},
	});

const limiter = (prefix: string, options: Partial<Options>) =>
	rateLimit({
		windowMs: 15 * 60 * 1000,
		standardHeaders: true,
		legacyHeaders: false,
		store: redisStore(prefix),
		...options,
	});

/**
 * Steps that send an email or check a code, per IP. Each code allows only a
 * few guesses (OTP_MAX_ATTEMPTS), so this mainly stops one client spraying
 * sign-in emails or cycling through fresh codes.
 */
export const signInLimiter = limiter("rl:signin:", {
	max: 20,
	message: { success: false, message: "Too many sign-in attempts. Try again in 15 minutes." },
});

/**
 * Sending and reading logs, per app rather than per IP: every app on one
 * host reaches Chatterbox from the same address, so a per-IP limit made them
 * share (and exhaust) one budget.
 */
export const appLimiter = limiter("rl:app:", {
	max: 3000,
	keyGenerator: (req: Request) => `app:${req.get("appName") || req.ip}`,
	message: { success: false, message: "Rate limit reached for this app. Batch logs with /api/logs/bulk." },
});

/**
 * Browser error events (browser keys are public, so these limits are what
 * stop a key being used to flood an app):
 *  - per visitor: one crash loop in one tab can't flood the app;
 *  - per key: a bug hitting every visitor at once is capped overall.
 * The browser script also drops repeats before sending.
 */
const browserPerVisitor = limiter("rl:browser:visitor:", {
	max: 60,
	keyGenerator: (req: Request) => `${req.params.browserKey}:${req.ip}`,
	message: { success: false, message: "Too many events from this browser." },
});
const browserPerKey = limiter("rl:browser:key:", {
	max: 5000,
	keyGenerator: (req: Request) => String(req.params.browserKey),
	message: { success: false, message: "Too many browser events for this app." },
});
export const browserLimiter = [browserPerVisitor, browserPerKey];

/** Everything else under /api, per IP. */
export const defaultLimiter = limiter("rl:", { max: 100 });

export default defaultLimiter;
