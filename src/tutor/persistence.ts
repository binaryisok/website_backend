import { rejected } from "../metrics.js";
import { hasBudget } from "../usage.js";
import type { Service } from "../clients/services.js";
import type { Trace } from "../trace-context.js";
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { Turn, Answer } from "./protocol.js";
import { transaction, capacity } from "../admission.js";
async function lock(db: PoolClient, id: string, account: string, protocol = 1) {
	const {
		rows: [owner],
	} = await db.query(
		"SELECT last_event_id FROM tutor_conversations WHERE id=$1 AND account_id=$2 AND protocol=$3 FOR UPDATE",
		[id, account, protocol],
	);
	if (!owner) return;
	const stale = await db.query(
		"SELECT client_message_id FROM tutor_turns WHERE conversation_id=$1 AND event_id IS NULL AND started_at<now()-interval '45 seconds'",
		[id],
	);
	if (stale.rowCount) {
		await complete(db, id, stale.rows[0].client_message_id, { type: "failed" });
		owner.last_event_id++;
	}
	return owner.last_event_id as number;
}
export async function openConversation(
	pool: Pool,
	id: string,
	account: string,
	cursor: number,
) {
	return transaction(pool, async (db) => {
		if (!cursor)
			await db.query(
				"INSERT INTO tutor_conversations(id,account_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
				[id, account],
			);
		const last = await lock(db, id, account);
		if (last === undefined || cursor > last) return;
		return last;
	});
}
export async function history(
	pool: Pool,
	id: string,
	cursor: number,
	last: number,
) {
	return (
		await pool.query(
			"SELECT response FROM tutor_events WHERE conversation_id=$1 AND event_id>$2 AND event_id<=$3 ORDER BY event_id LIMIT 8",
			[id, cursor, last],
		)
	).rows;
}
export async function reserve(
	pool: Pool,
	id: string,
	account: string,
	turn: Turn,
	limit: number,
	meter: { service: Service; requestId: string; trace?: Trace } | undefined,
	v2?: { utterance?: string; userMessage?: object },
) {
	const key = turn.client_message_id;
	// Keep network I/O out of the account lock. Replays bypass new admission.
	let budget: boolean | undefined = true;
	if (meter) {
		const prior = await pool.query(
			"SELECT 1 FROM tutor_turns WHERE conversation_id=$1 AND account_id=$2 AND client_message_id=$3",
			[id, account, key],
		);
		if (!prior.rowCount)
			budget = await hasBudget(
				meter.service,
				account,
				meter.requestId,
				meter.trace,
			).catch(() => undefined);
	}
	const fingerprint = createHash("sha256")
		.update(
			JSON.stringify([
				turn.type,
				turn.type === "text" ? turn.text : turn.audio,
				...(v2?.utterance ? [v2.utterance] : []),
			]),
		)
		.digest("hex");
	return transaction(pool, async (db) => {
		const last = await lock(db, id, account, v2 ? 2 : 1);
		if (last === undefined) throw Error();
		const {
			rows: [prior],
		} = await db.query(
			"SELECT fingerprint,response FROM tutor_turns WHERE conversation_id=$1 AND client_message_id=$2",
			[id, key],
		);
		if (prior) {
			if (prior.fingerprint !== fingerprint) return "CONFLICT";
			if (v2) return { event: prior.response };
			return prior.response ? { event: prior.response } : "BUSY";
		}
		if (budget === undefined) return "UNAVAILABLE" as const;
		if (!budget) {
			rejected.inc();
			return "QUOTA" as const;
		}
		const max = await capacity(db, account);
		const active = await db.query(
			"SELECT 1 FROM tutor_turns WHERE account_id=$1 AND event_id IS NULL AND started_at>now()-interval '45 seconds' LIMIT $2",
			[account, max],
		);
		if (active.rowCount === max) return "BUSY";
		const inserted = await db.query(
			"INSERT INTO tutor_turns(conversation_id,client_message_id,fingerprint,account_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
			[id, key, fingerprint, account],
		);
		if (!inserted.rowCount) return "BUSY";
		const used = await db.query(
			`INSERT INTO tutor_usage VALUES($1,(now() AT TIME ZONE 'UTC')::date,1)
ON CONFLICT(account_id,day) DO UPDATE SET turns=tutor_usage.turns+1 WHERE tutor_usage.turns<$2`,
			[account, limit],
		);
		if (!used.rowCount) {
			await db.query(
				"DELETE FROM tutor_turns WHERE conversation_id=$1 AND client_message_id=$2",
				[id, key],
			);
			rejected.inc();
			return "QUOTA";
		}
		await db.query(
			"INSERT INTO analytics_events(account_id,name,subject_id) VALUES($1,$2,$3)",
			[account, turn.type === "voice" ? "voice.turn" : "tutor.turn", id],
		);
		if (v2?.userMessage) {
			await db.query(
				"UPDATE tutor_conversations SET last_event_id=last_event_id+1,updated_at=now() WHERE id=$1",
				[id],
			);
			await db.query(
				"UPDATE tutor_turns SET user_message=$3 WHERE conversation_id=$1 AND client_message_id=$2",
				[id, key, { ...v2.userMessage, event_id: last + 1 }],
			);
		}
		return "OK";
	});
}
async function complete(
	db: PoolClient,
	id: string,
	key: string,
	value: Answer | { type: "failed" },
) {
	const {
		rows: [row],
	} = await db.query(
		"UPDATE tutor_conversations SET last_event_id=last_event_id+1 WHERE id=$1 RETURNING last_event_id",
		[id],
	);
	const event = {
		...value,
		event_id: row.last_event_id,
		client_message_id: key,
	};
	await db.query(
		"INSERT INTO tutor_events(conversation_id,event_id,response) VALUES($1,$2,$3)",
		[id, event.event_id, event],
	);
	if (value.type !== "done" && value.type !== "failed") {
		const active = await db.query(
			"UPDATE tutor_turns SET started_at=clock_timestamp() WHERE conversation_id=$1 AND client_message_id=$2 AND event_id IS NULL",
			[id, key],
		);
		if (!active.rowCount) throw Error("Inactive turn");
		return event;
	}
	const updated = await db.query(
		"UPDATE tutor_turns SET response=$3,event_id=$4 WHERE conversation_id=$1 AND client_message_id=$2 AND event_id IS NULL",
		[id, key, event, event.event_id],
	);
	if (!updated.rowCount) throw Error("Already completed");
	return event;
}
export function record(
	pool: Pool,
	id: string,
	key: string,
	value: Answer | { type: "failed" },
) {
	return transaction(pool, (db) => complete(db, id, key, value));
}
