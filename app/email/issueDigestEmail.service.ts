import path from "path";
import ejs from "ejs";
import sendMail from "./sendEmail.handler";
import config from "../config/config";

export type IssueDigestData = {
	appName: string;
	issues: {
		title: string;
		culprit: string;
		count: number;
		reason: "new" | "regression";
		release?: string;
	}[];
	more: number;
};

/** Emails a summary of new and returning issues for one app. */
export const issueDigestEmail = async (recipient: string, data: IssueDigestData) => {
	const html = await ejs.renderFile(
		path.join(path.resolve(__dirname, "../../../views/email"), "issues.ejs"),
		{ ...data, issuesUrl: config.publicUrl ? `${config.publicUrl}/issues` : "" }
	);

	const total = data.issues.length + data.more;
	const first = data.issues[0];
	const subject =
		total === 1
			? `[${data.appName}] ${first.reason === "regression" ? "Back again" : "New issue"}: ${first.title}`
			: `[${data.appName}] ${total} new or returning issues`;

	return sendMail({ to: recipient, subject: subject.slice(0, 200), html });
};
