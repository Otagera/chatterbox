import { Entity, Enum, Index, Property, Unique } from "@mikro-orm/mongodb";
import { BaseEntity } from "./BaseEntity";

export enum IssueStatus {
	UNRESOLVED = "unresolved",
	RESOLVED = "resolved",
	IGNORED = "ignored",
}

/**
 * One row per distinct error in an app (see app/issues/fingerprint.ts).
 *
 * Raw logs expire after 30 days; issues don't, so "first seen" and "last
 * release" stay true long after the events themselves are gone.
 *
 * Rows are written with an atomic upsert in issue.service.ts, not through
 * this class, so two events arriving at once can't create two issues.
 */
@Entity({ tableName: "issue" })
@Unique({ properties: ["appName", "fingerprint"] })
@Index({ properties: ["appName", "status", "lastSeen"] })
export class Issue extends BaseEntity {
	@Property()
	appName: string;

	@Property()
	fingerprint: string;

	@Property()
	title: string;

	@Property()
	culprit: string;

	/** Which grouping rule matched: custom, stack, message or key. */
	@Property()
	via: string;

	@Property()
	level: string;

	@Enum({ items: () => IssueStatus, default: IssueStatus.UNRESOLVED })
	status: IssueStatus = IssueStatus.UNRESOLVED;

	@Property()
	count: number = 0;

	@Property()
	firstSeen: Date;

	@Property()
	lastSeen: Date;

	@Property({ nullable: true })
	firstRelease?: string;

	@Property({ nullable: true })
	lastRelease?: string;

	/** The most recent event, for showing a stack trace on the issue page. */
	@Property({ nullable: true })
	lastLogId?: string;

	/** Set when resolved; an event after this reopens the issue (a regression). */
	@Property({ nullable: true })
	resolvedAt?: Date;

	/** Times it came back after being resolved. */
	@Property()
	regressions: number = 0;

	/** "new" or "regression" while an email about it is waiting to go out. */
	@Property({ nullable: true })
	notifyReason?: string;

	constructor(appName: string, fingerprint: string, title: string, culprit: string, via: string, level: string) {
		super();
		this.appName = appName;
		this.fingerprint = fingerprint;
		this.title = title;
		this.culprit = culprit;
		this.via = via;
		this.level = level;
		this.firstSeen = this.lastSeen = new Date();
	}
}
