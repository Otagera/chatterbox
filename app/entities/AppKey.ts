import { Entity, Enum, ManyToOne, Property, Unique } from "@mikro-orm/mongodb";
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
