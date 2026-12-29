import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { transaction } from "../admission.js";

export async function createSession(
	pool: Pool,
	account: string,
	title?: string,
	mode = "chat",
) {
	return (
		await pool.query(
			`INSERT INTO tutor_conversations(id,account_id,protocol,title,mode)
 VALUES($1,$2,2,$3,$4) RETURNING id,title,mode,false AS archived,last_event_id,created_at,updated_at`,
			[randomUUID(), account, title ?? "New chat", mode],
		)
	).rows[0];
}
export async function findSession(pool: Pool, id: string, account: string) {
	return (
		await pool.query(
			`SELECT id,title,mode,false AS archived,last_event_id,created_at,updated_at,voice_mode
 FROM tutor_conversations WHERE id=$1 AND account_id=$2 AND protocol=2`,
			[id, account],
		)
	).rows[0];
}
export type Event =
	| { type: "message_start"; message_id: string; in_reply_to: string }
	| { type: "message_delta"; message_id: string; delta: string }
	| {
			type: "message_end";
			message: {
				id: string;
				session_id: string;
				role: "assistant";
				in_reply_to: string;
				parts: { type: "text"; text: string }[];
				status: "failed" | "complete";
				created_at: string;
			};
	  }
	| {
			type: "audio_chunk";
			message_id: string;
			audio_b64: string;
			seq: number;
			final: boolean;
			codec: "pcm16_24k";
	  }
	| { type: "transcript"; utterance_id: string; text: string; final: boolean }
	| {
			type: "voice_state";
			enabled: boolean;
			state: "idle" | "listening" | "speaking" | "thinking";
	  };

export function append(pool: Pool, id: string, key: string, event: Event) {
	return transaction(pool, async (db) => {
		const {
			rows: [{ last_event_id: event_id }],
		} = await db.query(
			"UPDATE tutor_conversations SET last_event_id=last_event_id+1, updated_at=now() WHERE id=$1 AND protocol=2 RETURNING last_event_id",
			[id],
		);
		const response =
			event.type === "message_end"
				? { ...event, event_id, message: { ...event.message, event_id } }
				: { ...event, event_id };
		const terminal = event.type === "message_end";
		const active = await db.query(
			`UPDATE tutor_turns SET started_at=clock_timestamp(),event_id=$3,response=$4
 WHERE conversation_id=$1 AND client_message_id=$2 AND event_id IS NULL`,
			[
				id,
				key,
				terminal ? event_id : null,
				terminal ? { type: event.type, event_id } : null,
			],
		);
		if (!active.rowCount) throw Error("Inactive turn");
		await db.query(
			"INSERT INTO tutor_events(conversation_id,event_id,response) VALUES($1,$2,$3)",
			[id, event_id, response],
		);
		return response;
	});
}

export function setVoice(
	pool: Pool,
	id: string,
	account: string,
	key: string,
	enabled: boolean,
	voice?: string,
	bargeIn = true,
) {
	return transaction(pool, async (db) => {
		const {
			rows: [session],
		} = await db.query(
			"SELECT last_event_id FROM tutor_conversations WHERE id=$1 AND account_id=$2 AND protocol=2 FOR UPDATE",
			[id, account],
		);
		if (!session) throw Error();
		const fingerprint = "mode:" + JSON.stringify([enabled, voice, bargeIn]);
		const {
			rows: [prior],
		} = await db.query(
			"SELECT fingerprint FROM tutor_turns WHERE conversation_id=$1 AND client_message_id=$2",
			[id, key],
		);
		if (prior)
			return prior.fingerprint === fingerprint ? "duplicate" : "conflict";
		const event_id = session.last_event_id + 1;
		const event = {
			type: "voice_state",
			enabled,
			state: enabled ? "listening" : "idle",
			event_id,
		};
		await db.query(
			"UPDATE tutor_conversations SET last_event_id=$2,voice_mode=$3,updated_at=now() WHERE id=$1",
			[id, event_id, enabled],
		);
		await db.query(
			"INSERT INTO tutor_turns(conversation_id,account_id,client_message_id,fingerprint,event_id,response) VALUES($1,$2,$3,$4,$5,$6)",
			[id, account, key, fingerprint, event_id, event],
		);
		await db.query(
			"INSERT INTO tutor_events(conversation_id,event_id,response) VALUES($1,$2,$3)",
			[id, event_id, event],
		);
		return event;
	});
}
