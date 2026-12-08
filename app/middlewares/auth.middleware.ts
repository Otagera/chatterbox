import { NextFunction, Request, Response } from "express";
import z from "zod";

import { validateSpec } from "../utils/validate.util";
import {
	AppNotFoundError,
	HTTPError,
	InvalidKeyError,
	OperationError,
} from "../utils/error.util";
import { services } from "../config/db";
import { hashKeys } from "../utils/security.util";
import constantsUtil from "../utils/constants.util";
import { ILog } from "../interfaces";
import { AppKeyStatus } from "../entities";
import logger from "../utils/logger.util";

const { HTTP_STATUS_CODES } = constantsUtil;

export const verifyService = async (params: {
	appName: string;
	token: string;
	email: string;
}) => {
	const spec = z
		.object({
			appName: z.string(),
			token: z.string(),
			email: z.string(),
		})
		.required();
	type specType = z.infer<typeof spec>;
	const { appName, token, email } = validateSpec<specType>(spec, params);

	// Extract the appName and the public/private key data from the apiKey and token
	const [typeApiSecret, _privateKeyHashWithChecksum] = token.split("_");

	if (typeApiSecret !== "chbxtkn") {
		throw new InvalidKeyError({});
	}

	const user = await services.users.findOne({ email });
	const appKey = await services.appKeys.findOne({ appName, user });

	if (!appKey) {
		throw new AppNotFoundError({
			message: `Application: ${appName} not found`,
		});
	}

	const recomputedPrivateKey = appKey.token;

	// Check if the recomputed hashes match the original API key and secret
	return hashKeys(token) === recomputedPrivateKey;
};
export const apiVerifyService = async (params: {
	appName?: string;
	apiSecret?: string;
}) => {
	const spec = z
		.object({
			appName: z.string(),
			apiSecret: z.string(),
		})
		.required();
	type specType = z.infer<typeof spec>;
	const { appName, apiSecret } = validateSpec<specType>(spec, params);

	// Extract the appName and the public/private key data from the apiKey and apiSecret
	const [typeApiSecret, _privateKeyHashWithChecksum] = apiSecret.split("_");

	if (typeApiSecret !== "chbxsk") {
		throw new InvalidKeyError({});
	}

	const appKey = await services.appKeys.findOne({
		appName,
		apiSecret: hashKeys(apiSecret),
	});
	if (!appKey) {
		throw new AppNotFoundError({
			message: `Application: ${appName} not found`,
		});
	}
	// A revoked key must stop working. (Expiry isn't enforced here yet: keys
	// default to one year and nothing in the UI shows or renews it.)
	if (appKey.status !== AppKeyStatus.ACTIVE) {
		throw new InvalidKeyError({ message: "This API secret has been revoked." });
	}

	return appKey;
};

/**
 * True when this session proved ownership of `email` with an OTP. Older
 * sessions carry only the per-app UI token; one that still verifies is
 * upgraded in place so it keeps working after this change.
 */
export const sessionIsVerified = async (session: Request["session"]) => {
	const { verifiedEmail, email, appName, user } = session;
	if (!email) return false;
	if (verifiedEmail === email) return true;
	if (!user || !appName) return false;
	try {
		if (await verifyService({ token: user, appName, email })) {
			session.verifiedEmail = email;
			return true;
		}
	} catch {
		/* legacy token no longer valid */
	}
	return false;
};

// middleware
export const authMiddleware = async (
	req: Request,
	res: Response,
	next: NextFunction
) => {
	const { appName, email } = req.session;
	try {
		if (!appName || !email || !(await sessionIsVerified(req.session))) {
			throw new OperationError({ message: "Unauthorized request." });
		}

		// The app must still exist and belong to this user: deleting an app (or
		// it moving owner) ends sessions that were scoped to it.
		const user = await services.users.findOne({ email });
		const appKey = user && (await services.appKeys.findOne({ appName, user }));
		if (!appKey) {
			throw new AppNotFoundError({ message: `Application: ${appName} not found` });
		}

		req.appName = appName;
		return next();
	} catch (error) {
		// Never log the session itself: older sessions hold a UI token.
		logger.warn(
			{ email, appName, reason: (error as Error)?.message },
			"UI-AUTH-FAILED"
		);
		// htmx requests follow HX-Redirect; full page loads get a real redirect.
		if (req.get("HX-Request")) {
			res.setHeader("HX-Redirect", "/login");
			return res.status(401).send();
		}
		return res.redirect("/login");
	}
};
export const apiAuthMiddleware = async (
	req: Request,
	res: Response,
	next: NextFunction
) => {
	const { authorization: token, appname } = req.headers;
	try {
		if (token) {
			let apiSecret = "";
			if (token && token.startsWith("Bearer ")) {
				apiSecret = token.split(" ")[1];
			}
			const isApiSecretValid = await apiVerifyService({
				apiSecret,
				appName: appname,
			});

			if (isApiSecretValid) {
				if (req.body.log) {
					req.body.log.appName = appname;
				} else if (req.body.logs) {
					req.body.logs.forEach(
						(log: ILog) => (log.appName = appname as string)
					);
				}
				req.appName = appname;
				req.appKey = isApiSecretValid;
				return next();
			}

			throw new HTTPError({ message: "Invalid Token" });
		} else {
			throw new OperationError({ message: "Unauthorized request." });
		}
	} catch (error) {
		// Log only the app name: req.headers carries the bearer secret.
		logger.warn(
			{ appName: appname, reason: (error as Error)?.message },
			"API-AUTH-FAILED"
		);
		// Any failure here is a bad credential: always 401, keeping the reason.
		if (error instanceof HTTPError) {
			return res.status(HTTP_STATUS_CODES.UNAUTHORIZED).json({
				status: "error",
				message: error?.message,
			});
		} else {
			return res.status(HTTP_STATUS_CODES.UNAUTHORIZED).json({
				status: "error",
				message: "Unauthorized request, please provide a valid secret key.",
			});
		}
	}
};
