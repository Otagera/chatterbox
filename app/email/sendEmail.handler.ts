import { Resend } from "resend";
import config from "../config/config";

// Created on first send, not at import: Resend throws without an API key,
// and importing an email module shouldn't crash a worker in development.
let resend: Resend | undefined;
const client = () => (resend ??= new Resend(config.resend.apiKey));

interface MailOptions {
	to: string | string[];
	subject: string;
	html: string;
}

/**
 * Sends an email via Resend. Templates are rendered to HTML by the caller (see
 * the *.service.ts files) and passed in as `html`.
 */
const sendMail = async (mailOptions: MailOptions) => {
	const { data, error } = await client().emails.send({
		from: config.resend.sender,
		to: mailOptions.to,
		subject: mailOptions.subject,
		html: mailOptions.html,
	});

	if (error) {
		throw error;
	}

	return data;
};

export default sendMail;
