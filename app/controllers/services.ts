import z from "zod";
import { validateSpec } from "../utils/validate.util";
import {
	createApiSessionToken,
	createLoginToken,
	createSecretKey,
	createToken,
	generateOTP,
	hashKeys,
	hashLogintoken,
	hashOTPs,
	sendOTP,
} from "../utils/security.util";
import { services } from "../config/db";
import { AppKey, AppKeyStatus, OTP, OTPStatus, User } from "../entities";
import { HTTPError, NotFoundError } from "../utils/error.util";
import crypto from "crypto";
import constantsUtil from "../utils/constants.util";
import logger from "../utils/logger.util";

const { HTTP_STATUS_CODES } = constantsUtil;

// How long a generated OTP remains valid before it must be re-requested.
const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
// Wrong guesses allowed per code. Six digits with five tries gives an
// attacker a 1-in-200,000 chance per code sent, and each new code costs an
// email the owner sees.
export const OTP_MAX_ATTEMPTS = 5;

export const generateSaveAndSendOTP = async (user: User, appName: string) => {
	// Invalidate any previously issued OTPs for this user so only the most
	// recent one is ever valid (limits replay / brute-force surface).
	await services.OTPs.nativeDelete({ user });

	const generatedOTP = generateOTP();
	const expiresAt = new Date(Date.now() + OTP_TTL_MS);
	const otp = new OTP(hashOTPs(generatedOTP), user, expiresAt);
	services.em.persist(otp);
	await services.em.flush();

	logger.info({ userId: user.id, appName }, "OTP-GENERATED-AND-SAVED");
	await sendOTP(generatedOTP, user.email, appName);
};

// Add password to this cause the original idea was to be password-less
// but there has been a significant gap between email and OTP right
// now so I would need to add password for better security
export const loginService = async (params: Record<string, any>) => {
	const spec = z
		.object({
			email: z.string().email(),
		})
		.required();
	type specType = z.infer<typeof spec>;
	const { email } = validateSpec<specType>(spec, params);

	let user = await services.users.findOne({ email });
	const loginToken = createLoginToken(email);

	const hashedLoginToken = hashLogintoken(loginToken);

	if (!user) {
		user = new User(email, hashedLoginToken);
		services.em.persist(user);
	} else {
		user.loginToken = hashedLoginToken;
	}
	await services.em.flush();

	let existingApps = await services.appKeys.find({ user });

	return { email, existingApps, loginToken };
};

export const OTPService = async (params: Record<string, any>) => {
	const spec = z
		.object({
			otp: z.string(),
			email: z.string().email(),
		})
		.required();
	type specType = z.infer<typeof spec>;
	const { otp, email } = validateSpec<specType>(spec, params);

	const user = await services.users.findOne({ email });
	if (!user) {
		// Do not reveal whether the account exists.
		logger.warn({ email }, "OTP-VALIDATION-INVALID");
		throw new Error("Invalid OTP");
	}

	// Only one code is live per user (generateSaveAndSendOTP clears the rest),
	// so look it up by user and compare, counting wrong guesses against it.
	const existingOTP = await services.OTPs.findOne({
		user,
		status: OTPStatus.ACTIVE,
	});
	// Never log the raw OTP — it is a sensitive credential.
	if (!existingOTP) {
		logger.warn({ email }, "OTP-VALIDATION-INVALID");
		throw new Error("Invalid OTP");
	}
	const supplied = Buffer.from(hashOTPs(otp));
	const stored = Buffer.from(existingOTP.otp);
	if (supplied.length !== stored.length || !crypto.timingSafeEqual(supplied, stored)) {
		existingOTP.attempts = (existingOTP.attempts || 0) + 1;
		if (existingOTP.attempts >= OTP_MAX_ATTEMPTS) {
			await services.em.removeAndFlush(existingOTP);
			logger.warn({ email }, "OTP-VALIDATION-LOCKED");
			throw new Error("Too many wrong codes. Request a new one.");
		}
		await services.em.flush();
		logger.warn({ email, attempts: existingOTP.attempts }, "OTP-VALIDATION-INVALID");
		throw new Error("Invalid OTP");
	}

	if (existingOTP.expiresAt.getTime() < Date.now()) {
		// Expired — consume it so it cannot be retried and force re-request.
		await services.em.removeAndFlush(existingOTP);
		logger.warn({ email }, "OTP-VALIDATION-EXPIRED");
		throw new Error("OTP has expired, please request a new one");
	}

	// Single-use: consume the OTP on successful verification.
	await services.em.removeAndFlush(existingOTP);
};

export const createApplication = async (params: Record<string, any>) => {
	const spec = z
		.object({
			email: z.string().email(),
			// Restrict the charset at creation time as defense-in-depth: appName is
			// interpolated into HTML in many places, so keeping it to a safe set
			// neutralises app-name-based injection regardless of output context.
			appName: z
				.string()
				.regex(
					/^[A-Za-z0-9 _.-]+$/,
					"App name may only contain letters, numbers, spaces, and _ . -"
				),
		})
		.required();
	type specType = z.infer<typeof spec>;
	const { email, appName } = validateSpec<specType>(spec, params);

	const user = await services.users.findOne({ email });
	if (!user) {
		logger.warn({ email }, "APP-CREATION-USER-NOT-FOUND");
		throw new NotFoundError({ message: `User: ${email} not found` });
	}
	// App names must be unique across ALL users, not just per user. Logs are
	// stored and queried by appName alone (and their encryption key is derived
	// from it), so a second account owning the same name would see the first
	// one's logs. Compare case-insensitively so "Tools" can't shadow "tools"
	// in anyone's head either.
	const taken = await services.appKeys.findOne({
		appName: new RegExp(`^${appName.replace(/[.]/g, "\\.")}$`, "i"),
	});
	if (taken) {
		throw new HTTPError({
			statusCode: HTTP_STATUS_CODES.CONFLICT,
			message: `The name "${appName}" is already taken. Choose another.`,
		});
	}
	const token = createToken(appName);
	const apiSecret = createSecretKey(appName);
	const hashedToken = hashKeys(token);
	const hashedApiSecret = hashKeys(apiSecret);
	let appKey = new AppKey(
		appName,
		hashedToken,
		hashedApiSecret,
		AppKeyStatus.ACTIVE,
		user
	);

	// Persist AND flush: callers such as POST /api/users/apps return the
	// apiSecret immediately, so the AppKey must actually be written to the
	// database here — otherwise later authentication fails with "not found".
	services.em.persist(appKey);
	await services.em.flush();
	return { appName, token, apiSecret, email };
};

/**
 * Issues a fresh API secret for an app the caller has already proved they own
 * (re-enabling it if revoked). The previous secret stops working at once.
 */
export const rotateApiSecret = async (appKey: AppKey) => {
	const apiSecret = createSecretKey(appKey.appName);
	appKey.apiSecret = hashKeys(apiSecret);
	appKey.status = AppKeyStatus.ACTIVE;
	await services.em.flush();
	logger.warn({ appName: appKey.appName }, "API-SECRET-ROTATED");
	return apiSecret;
};

// How long an API sign-in token from POST /api/users/otp stays valid.
export const API_SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour

/** Issues an API sign-in token for a user who just passed an OTP. */
export const issueApiSession = async (user: User) => {
	const token = createApiSessionToken();
	user.apiTokenHash = hashLogintoken(token);
	user.apiTokenExpiresAt = new Date(Date.now() + API_SESSION_TTL_MS);
	await services.em.flush();
	return { token, expiresAt: user.apiTokenExpiresAt };
};

/** The user behind an API sign-in token, or null if unknown or expired. */
export const userForApiSession = async (token: string) => {
	if (!token.startsWith("chbxst_")) return null;
	const user = await services.users.findOne({ apiTokenHash: hashLogintoken(token) });
	if (!user?.apiTokenExpiresAt || user.apiTokenExpiresAt.getTime() < Date.now()) {
		return null;
	}
	return user;
};
