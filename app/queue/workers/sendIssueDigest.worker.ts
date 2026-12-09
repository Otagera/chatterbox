import { services } from "../../config/db";
import config from "../../config/config";
import { AppKey, Issue } from "../../entities";
import { issueDigestEmail } from "../../email/issueDigestEmail.service";
import logger from "../../utils/logger.util";

/** Most issues listed in one email; the rest are summarised as "and N more". */
const MAX_LISTED = 10;

/**
 * Sends one email about every issue in an app that is new or came back since
 * the last digest, then clears their pending flag.
 *
 * Scheduled (debounced) by recordIssues in app/issues/issue.service.ts.
 */
const run = async (data: { meta: { appName: string } }) => {
	const { appName } = data.meta;
	const em = services.orm.em.fork();

	const pending = await em.find(
		Issue,
		{ appName, notifyReason: { $ne: null } },
		{ orderBy: { firstSeen: "asc" } }
	);
	if (!pending.length) return { status: "Success", message: "Nothing pending" };

	const appKey = await em.findOne(AppKey, { appName }, { populate: ["user"] });
	const email = appKey?.user?.email;

	const summary = pending.map((i) => ({
		title: i.title,
		culprit: i.culprit,
		count: i.count,
		reason: i.notifyReason as "new" | "regression",
		release: i.lastRelease,
	}));

	if (email && config.processEmails) {
		await issueDigestEmail(email, {
			appName,
			issues: summary.slice(0, MAX_LISTED),
			more: Math.max(0, summary.length - MAX_LISTED),
		});
	} else if (config.env !== "production") {
		console.log(`[dev] Issue digest for ${appName}:`, summary);
	}

	// Clear only the ones we just reported: anything that arrived while we
	// were sending keeps its flag and will be in the next digest.
	await em
		.getCollection<Issue>(Issue)
		.updateMany({ _id: { $in: pending.map((i) => i._id) } }, { $unset: { notifyReason: "" } });

	logger.info({ appName, issues: pending.length, emailed: Boolean(email && config.processEmails) }, "ISSUE-DIGEST-SENT");
	return { status: "Success", message: `Reported ${pending.length} issue(s)` };
};

module.exports = run;
