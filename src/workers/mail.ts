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
// constraint in migrations/016_account_self_service.sql.
export const emailEvents = [
	purposes.verification.event,
	purposes.password_reset.event,
	purposes.email_change.event,
] as const;
const purposeOf: Record<string, Purpose> = {
	[purposes.verification.event]: "verification",
	[purposes.password_reset.event]: "password_reset",
	[purposes.email_change.event]: "email_change",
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
	if (purpose === "email_change")
		return {
			subject: "Confirm your new email address",
			text: `Open this link to use this address for your study account:

${link(links, "confirm-email", token)}

The link works once and expires in 24 hours. Until then you keep signing in with your current address. If you did not ask for this, ignore this email.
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
// An email change goes to the pending address, is dated by the latest
// request and is dropped without telling anyone if the address is taken.
async function sendRow(pool: Pool, config: EmailConfig, row: Row) {
	const purpose = purposeOf[row.event];
	const change = purpose === "email_change";
	const {
		rows: [account],
	} = await pool.query<{
		email: string | null;
		pending_deletion: boolean;
		verified: boolean;
		stale: boolean | null;
		taken: boolean;
	}>(
		`SELECT CASE WHEN $4 THEN pending_email ELSE email END AS email,pending_deletion,
 email_verified_at IS NOT NULL AS verified,
 CASE WHEN $4 THEN pending_email_requested_at ELSE $2::timestamptz END
  <clock_timestamp()-make_interval(secs=>$3) AS stale,
 $4 AND EXISTS (SELECT 1 FROM accounts b WHERE b.email=a.pending_email) AS taken
 FROM accounts a WHERE id=$1`,
		[row.account_id, row.created_at, purposes[purpose].ttlSeconds, change],
	);
	// Nothing is sent to an account pending deletion (privacy-decisions.md 3).
	if (!account || account.pending_deletion) return "suppressed";
	if (purpose === "verification" && account.verified) return "unchanged";
	// The email change was already confirmed or has expired.
	if (!account.email) return "unchanged";
	if (account.stale) return "expired";
	if (account.taken) return "suppressed";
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
