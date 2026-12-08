/**
 * Groups error logs stored before issue tracking existed into issues.
 *
 *   node dist/app/scripts/backfillIssues.js            # every app
 *   node dist/app/scripts/backfillIssues.js tools      # one app
 *   node dist/app/scripts/backfillIssues.js --dry-run  # count only
 *
 * Safe to run more than once: it only picks up error logs that have no
 * fingerprint yet, and stamps each one as it goes. No emails are sent and
 * resolved issues stay resolved (see the backfill option in recordIssues).
 * Raw logs expire after 30 days, so at most a month of history comes back.
 */
import "reflect-metadata";
import { initORM, initORMOption } from "../config/db";
import { Log } from "../entities";
import { groupingFor } from "../issues/fingerprint";
import { GroupedEvent, recordIssues } from "../issues/issue.service";

const BATCH = 500;

const run = async () => {
	const args = process.argv.slice(2);
	const dryRun = args.includes("--dry-run");
	const onlyApp = args.find((a) => !a.startsWith("--"));

	const services = await initORM({ ...initORMOption, debug: false });
	const logs = services.orm.em.getCollection<Log>(Log);
	const filter: Record<string, unknown> = {
		level: { $regex: /^(error|fatal)$/i },
		fingerprint: null,
		...(onlyApp ? { appName: onlyApp } : {}),
	};

	const total = await logs.countDocuments(filter);
	console.log(`${total} error logs to group${onlyApp ? ` for ${onlyApp}` : ""}.`);
	if (dryRun || !total) return services.orm.close();

	let done = 0;
	const issuesTouched = new Set<string>();
	// Oldest first, in batches. Each batch is stamped before the next is read,
	// so the filter naturally moves on (and a crash can resume where it left off).
	for (;;) {
		const batch = await logs
			.find(filter, {
				projection: { _id: 1, appName: 1, level: 1, key: 1, error: 1, release: 1, createdAt: 1, time: 1 },
			})
			.sort({ createdAt: 1 })
			.limit(BATCH)
			.toArray();
		if (!batch.length) break;

		const byApp = new Map<string, GroupedEvent[]>();
		const stamps = [];
		for (const log of batch) {
			const grouping = groupingFor({
				level: String(log.level).toLowerCase(),
				key: String(log.key),
				error: log.error,
			});
			// Every error-level log groups; the guard is for the type checker.
			if (!grouping) continue;
			stamps.push({
				updateOne: { filter: { _id: log._id }, update: { $set: { fingerprint: grouping.fingerprint } } },
			});
			const events = byApp.get(log.appName) || [];
			events.push({
				grouping,
				logId: String(log._id),
				level: String(log.level).toLowerCase(),
				release: log.release,
				at: new Date(log.createdAt || Number(log.time) || Date.now()),
			});
			byApp.set(log.appName, events);
			issuesTouched.add(`${log.appName}:${grouping.fingerprint}`);
		}

		for (const [appName, events] of byApp) {
			await recordIssues(appName, events, { backfill: true });
		}
		await logs.bulkWrite(stamps as never);
		done += batch.length;
		console.log(`  ${done}/${total}`);
	}

	console.log(`Done: ${done} logs grouped into ${issuesTouched.size} issues.`);
	await services.orm.close();
};

run()
	.then(() => process.exit(0))
	.catch((error) => {
		console.error(error);
		process.exit(1);
	});
