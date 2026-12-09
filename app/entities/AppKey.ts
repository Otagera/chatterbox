import { Entity, Enum, Index, ManyToOne, Property, Unique } from "@mikro-orm/mongodb";
import { BaseEntity } from "./BaseEntity";
import { User } from "./User";

export enum AppKeyStatus {
	ACTIVE = "active",
	DISABLED = "disabled",
}

@Entity({ tableName: "appKey" })
@Unique({ properties: ["appName", "user"] })
export class AppKey extends BaseEntity {
	@Property()
	appName: string;

	@Property()
	token: string;

	@Property()
	apiSecret: string;

	// Legacy: older keys carry a one-year expiry that was never enforced.
	// Keys don't expire; revoke or rotate them instead.
	@Property({ nullable: true })
	expires?: number;

	@Enum({ items: () => AppKeyStatus, default: AppKeyStatus.ACTIVE })
	status: AppKeyStatus = AppKeyStatus.ACTIVE;

	@ManyToOne({ entity: () => User, nullable: true })
	user: User;

	@Property({ nullable: true })
	config?: string;

	/**
	 * Write-only key for browser error capture (chbxpk_…). Public: it sits in
	 * your web pages. Accepted only from allowedOrigins, and it can't read.
	 */
	@Property({ nullable: true })
	@Index()
	browserKey?: string;

	/** Exact origins (scheme://host[:port]) allowed to use browserKey. */
	@Property()
	allowedOrigins: string[] = [];

	constructor(
		appName: string,
		token: string,
		apiSecret: string,
		status: AppKeyStatus,
		user: User,
		config?: string
	) {
		super();
		this.appName = appName;
		this.token = token;
		this.apiSecret = apiSecret;
		this.status = status;
		this.user = user;
		this.config = config;
	}
}
