/**
 * Keeps the `issue` collection in step with incoming error events.
 *
 * Called after a batch of logs is stored. For each fingerprint in the batch
 * it does ONE atomic upsert, so concurrent requests can't create duplicate
 * issues or lose counts. The value from *before* the update tells us what
 * happened:
 *   - nothing there before   → a brand-new issue      → email ("new")
 *   - it was resolved        → the bug came back      → reopen + email ("regression")
 *   - unresolved or ignored  → just count it          → no email
 *
 * Emails are debounced: the first notable issue schedules a digest job a
 * minute out, and everything else that turns up in that minute joins the
 * same email (see workers/sendIssueDigest.worker.ts).
 */
import { services } from "../config/db";
import { Issue, IssueStatus } from "../entities";
import { queueServices } from "../queue/queue.service";
import logger from "../utils/logger.util";
import { Grouping } from "./fingerprint";

export type GroupedEvent = {
	grouping: Grouping;
	logId: string;
	level: string;
	release?: string;
	/** When it happened. Defaults to now; the backfill passes the log's time. */
	at?: Date;
};

export type RecordOptions = {
	/**
	 * Replaying old logs (scripts/backfillIssues.ts): send no emails, never
	 * reopen anything, and don't let an old event pose as the latest one.
	 */
	backfill?: boolean;
};

/** How long to wait for more issues before sending one email about them all. */
export const DIGEST_DELAY_MS = Number(process.env.ISSUE_DIGEST_DELAY_MS) || 60_000;

const scheduleDigest = (appName: string) =>
	queueServices.defaultQueueLib.addJob(
		"sendIssueDigest",
		{ meta: { appName }, worker: "sendIssueDigest" },
		{
			// Same id while one is pending → BullMQ ignores the duplicate. That's
			// the whole debounce.
			jobId: `issue-digest-${appName}`,
			delay: DIGEST_DELAY_MS,
			removeOnComplete: true,
			removeOnFail: true,
		}
	);

type Collapsed = GroupedEvent & { n: number; first: Date; last: Date };

export const recordIssues = async (
	appName: string,
	events: GroupedEvent[],
	{ backfill = false }: RecordOptions = {}
) => {
	if (!events.length) return;

	// Collapse the batch first: 50 copies of one error = one database write.
	const byFingerprint = new Map<string, Collapsed>();
	for (const e of events) {
		const at = e.at ?? new Date();
		const seen = byFingerprint.get(e.grouping.fingerprint);
		const isLatest = !seen || at >= seen.last;
		byFingerprint.set(e.grouping.fingerprint, {
			// The latest event supplies logId, title and release.
			...(isLatest ? e : seen),
			// Fatal outranks error.
			level: seen?.level === "fatal" || e.level === "fatal" ? "fatal" : e.level,
			release: (isLatest ? e.release : seen?.release) ?? seen?.release ?? e.release,
			n: (seen?.n || 0) + 1,
			first: seen && seen.first < at ? seen.first : at,
			last: seen && seen.last > at ? seen.last : at,
		});
	}

	const issues = services.orm.em.getCollection<Issue>(Issue);
	let notable = 0;

	for (const [fingerprint, e] of byFingerprint) {
		const now = new Date();
		const where = { appName, fingerprint };
		// Fields describing "the latest event". Live events are the latest by
		// definition; replayed old ones only count if the issue is new.
		const latest = {
			lastLogId: e.logId,
			...(e.release ? { lastRelease: e.release } : {}),
		};
		const before = await issues.findOneAndUpdate(
			where,
			{
				$setOnInsert: {
					title: e.grouping.title,
					culprit: e.grouping.culprit,
					via: e.grouping.via,
					status: IssueStatus.UNRESOLVED,
					firstRelease: e.release,
					regressions: 0,
					createdAt: now,
					...(e.level === "fatal" ? {} : { level: e.level }),
					...(backfill ? latest : {}),
				},
				$set: {
					updatedAt: now,
					...(backfill ? {} : latest),
					// Once an issue has been fatal, keep calling it fatal.
					...(e.level === "fatal" ? { level: "fatal" } : {}),
				},
				// $min/$max keep first/last seen right whatever order events arrive in.
				$min: { firstSeen: e.first },
				$max: { lastSeen: e.last },
				$inc: { count: e.n },
			},
			{ upsert: true, returnDocument: "before" }
		);

		if (backfill) continue;

		if (!before) {
			await issues.updateOne(where, { $set: { notifyReason: "new" } });
			notable++;
		} else if (
			before.status === IssueStatus.RESOLVED &&
			// An event from before you resolved it isn't the bug coming back.
			(!before.resolvedAt || e.last > before.resolvedAt)
		) {
			// Filtering on status makes this safe if two requests race: only
			// one of them flips it back and counts the regression.
			const reopened = await issues.updateOne(
				{ ...where, status: IssueStatus.RESOLVED },
				{
					$set: { status: IssueStatus.UNRESOLVED, notifyReason: "regression" },
					$unset: { resolvedAt: "" },
					$inc: { regressions: 1 },
				}
			);
			if (reopened.modifiedCount) notable++;
		}
	}

	if (notable) {
		logger.warn({ appName, notable }, "ISSUES-NEW-OR-REGRESSED");
		await scheduleDigest(appName);
	}
};

/** Resolve, ignore or reopen an issue from the dashboard. */
export const setIssueStatus = async (appName: string, id: string, status: IssueStatus) => {
	const issue = await services.issues.findOne({ id, appName });
	if (!issue) return null;
	issue.status = status;
	issue.resolvedAt = status === IssueStatus.RESOLVED ? new Date() : undefined;
	// A pending email about something you've just dealt with is noise.
	if (status !== IssueStatus.UNRESOLVED) issue.notifyReason = undefined;
	await services.em.flush();
	return issue;
};
