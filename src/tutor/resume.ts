import type { Feed } from "./v2-replay.js";

// Live events of the original /v1/tutor socket. Every socket open on a
// conversation receives them, so a turn that keeps running after its socket
// dropped reaches the reconnected socket. Each socket's Feed holds events
// while it replays stored history and then sends each later one once.
export class Conversations {
	#feeds = new Map<string, Set<Feed>>();
	attach(id: string, feed: Feed) {
		const feeds = this.#feeds.get(id) ?? new Set<Feed>();
		feeds.add(feed);
		this.#feeds.set(id, feeds);
		return () => {
			feeds.delete(feed);
			if (!feeds.size && this.#feeds.get(id) === feeds) this.#feeds.delete(id);
		};
	}
	publish(id: string, frame: { event_id: number; type: string }) {
		for (const feed of this.#feeds.get(id) ?? []) feed.deliver(frame);
	}
	// Open conversations, for tests and leak checks.
	get size() {
		return this.#feeds.size;
	}
}
