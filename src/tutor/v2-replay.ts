import type { Pool } from "pg";
import { history } from "./persistence.js";

// Replay window for jee-tutor.v2 resume (contracts/protocol.md section 6.2):
// events missed for at most resume_window_ms, and at most 2,000 positions.
export const resumeWindow = 600000;
export const resumeEvents = 2000;

type Frame = { event_id: number; type: string };

// The gap after `cursor` is replayable when it is not in the future, spans
// at most resumeEvents positions and its first stored event is younger than
// the window. The client missed that event, so it has been away at least
// that long.
export async function covered(
	pool: Pool,
	id: string,
	cursor: number,
	last: number,
) {
	if (cursor > last || last - cursor > resumeEvents) return false;
	if (cursor === last) return true;
	const {
		rows: [first],
	} = await pool.query(
		`SELECT created_at >= now() - make_interval(secs => $3::float8 / 1000) AS fresh
 FROM tutor_events WHERE conversation_id=$1 AND event_id>$2 ORDER BY event_id LIMIT 1`,
		[id, cursor, resumeWindow],
	);
	return first?.fresh ?? true;
}

// Sends stored events in (cursor, end], skipping failed markers and audio
// chunks of finished replies (section 6.3). Returns the number sent.
export async function replay(
	pool: Pool,
	id: string,
	cursor: number,
	end: number,
	send: (frame: object) => void,
	open: () => boolean,
) {
	let count = 0;
	while (cursor < end && open()) {
		const rows = await history(pool, id, cursor, end);
		if (!rows.length) break;
		for (const { response } of rows) {
			cursor = response.event_id;
			if (response.type === "failed" || response.type === "audio_chunk")
				continue;
			send(response);
			count++;
		}
	}
	return count;
}

// One socket's view of its session's live events. Events published while it
// replays stored history are held, then sent once, in order, without the
// ones the replay already covered.
export class Feed {
	#held: Frame[] | undefined = [];
	#floor = 0;
	constructor(private readonly send: (frame: object) => void) {}
	deliver(frame: Frame) {
		if (this.#held) this.#held.push(frame);
		else if (frame.event_id > this.#floor) this.send(frame);
	}
	// Stored events up to `end` were replayed; go live.
	live(end: number) {
		const held = this.#held ?? [];
		this.#floor = end;
		this.#held = undefined;
		for (const frame of held) this.deliver(frame);
	}
}

// Routes a session's events to the socket that currently holds the session,
// so a turn started on a dropped or replaced socket reaches its successor.
export class Sessions {
	#feeds = new Map<string, Feed>();
	attach(id: string, feed: Feed) {
		this.#feeds.set(id, feed);
		return () => {
			if (this.#feeds.get(id) === feed) this.#feeds.delete(id);
		};
	}
	publish(id: string, frame: object) {
		this.#feeds.get(id)?.deliver(frame as Frame);
	}
}
