import type { Pool } from "pg";
import type { EmailConfig, EmailMessage } from "../clients/email.js";
import {
	issueToken,
	type Purpose,
	purposes,
	revokeToken,
} from "../email-tokens.js";
import { drainOne, type Outcome, poll, type Row } from "./notify.js";

// Outbox events this worker sends by email. Keep in step with the CHECK
// constraint in migrations/014_email.sql.
export const emailEvents = [
	purposes.verification.event,
	purposes.password_reset.event,
] as const;
const purposeOf: Record<string, Purpose> = {
	[purposes.verification.event]: "verification",
	[purposes.password_reset.event]: "password_reset",
};

// Links carry the token in the fragment, so it never reaches a web server
// log or a Referer header.
export function link(base: URL, page: string, token: string) {
	return `${base.origin}${base.pathname.replace(/\/+$/, "")}/${page}#token=${token}`;
}

export function render(
	purpose: Purpose,
	links: URL,
	token: string,
): Omit<EmailMessage, "id" | "to"> {
	if (purpose === "verification")
		return {
			subject: "Verify your email address",
			text: `Open this link to confirm the email address of your study account:

${link(links, "verify-email", token)}

The link works once and expires in 24 hours. If you did not create an account, ignore this email.
`,
		};
	return {
		subject: "Reset your password",
		text: `Open this link to choose a new password for your study account:

${link(links, "reset-password", token)}

The link works once and expires in 1 hour. Resetting signs you out on every device. If you did not ask for this, ignore this email and your password stays the same.
`,
	};
}

// Checks the account at send time, creates the token and sends the message.
// A request older than the token lifetime is dropped instead of sent late.
async function sendRow(pool: Pool, config: EmailConfig, row: Row) {
	const purpose = purposeOf[row.event];
	const {
		rows: [account],
	} = await pool.query<{
		email: string;
		pending_deletion: boolean;
		verified: boolean;
		stale: boolean;
	}>(
		`SELECT email,pending_deletion,email_verified_at IS NOT NULL AS verified,
 $2::timestamptz<clock_timestamp()-make_interval(secs=>$3) AS stale
 FROM accounts WHERE id=$1`,
		[row.account_id, row.created_at, purposes[purpose].ttlSeconds],
	);
	// Nothing is sent to an account pending deletion (privacy-decisions.md 3).
	if (!account || account.pending_deletion) return "suppressed";
	if (purpose === "verification" && account.verified) return "unchanged";
	if (account.stale) return "expired";
	const token = await issueToken(pool, row.account_id, purpose, account.email);
	try {
		await config.provider.send({
			id: row.id,
			to: account.email,
			...render(purpose, config.links, token),
		});
	} catch (error) {
		await revokeToken(pool, token);
		throw error;
	}
	return "delivered";
}

export function mailOne(pool: Pool, config: EmailConfig) {
	return drainOne(
		pool,
		"email",
		emailEvents,
		(row): Promise<Outcome> => sendRow(pool, config, row),
	);
}

export function mailer(pool: Pool, config: EmailConfig) {
	return poll(() => mailOne(pool, config), "email.poll_error");
}
