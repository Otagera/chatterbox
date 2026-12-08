import { IncomingHttpHeaders } from "http";
import * as express from "express";
import session from "express-session";
import { IAppKey } from "./app/interfaces";
import type { User } from "./app/entities";

declare module "express-session" {
	export interface SessionData {
		/** Legacy per-app UI token; sessions created before verifiedEmail. */
		user: string;
		email: string;
		appName: string;
		/** The email this session proved with an OTP; unlocks all its apps. */
		verifiedEmail: string;
	}
}

declare global {
	namespace Express {
		interface Request {
			appKey?: IAppKey;
			/** Set by apiUserMiddleware from a POST /api/users/otp token. */
			apiUser?: User;
			appName?: string;
			isBrowser?: boolean;
		}
	}
}

declare module "http" {
	interface IncomingHttpHeaders {
		appname?: string;
	}
}
