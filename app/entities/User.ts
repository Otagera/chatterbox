import { Entity, Enum, Index, Property, Unique } from "@mikro-orm/mongodb";
import { BaseEntity } from "./BaseEntity";

@Entity({ tableName: "user" })
export class User extends BaseEntity {
	@Property()
	@Unique()
	email: string;

	// Dashboard: handed out by POST /view/login BEFORE any code is checked,
	// so it only gates steps that end in an email to the real owner.
	@Property({ nullable: true })
	loginToken?: string;

	// API: issued by POST /api/users/otp AFTER the code is checked. Kept apart
	// from loginToken so the unverified one can never stand in for it.
	@Property({ nullable: true })
	apiTokenHash?: string;

	@Property({ nullable: true })
	apiTokenExpiresAt?: Date;

	constructor(email: string, loginToken?: string) {
		super();
		this.email = email;
		this.loginToken = loginToken;
	}
}
