import { IncomingHttpHeaders } from "http";
import * as express from "express";
import session from "express-session";
import { IAppKey } from "./app/interfaces";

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
