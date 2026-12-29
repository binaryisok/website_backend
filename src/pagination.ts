import { Type as T } from "@sinclair/typebox";
import { fault } from "./errors.js";

// Query strings are not coerced, so limit stays a decimal string from 1 to 100.
export const limit = T.Optional(
	T.String({
		pattern: "^([1-9][0-9]?|100)$",
		description: "Page size from 1 to 100. Defaults to 20.",
	}),
);
// The handler validates the cursor, so the published schema keeps no length bounds.
export const cursor = T.Optional(
	T.String({ description: "Opaque cursor from page.next_cursor." }),
);
export const page = T.Object({
	has_more: T.Boolean(),
	next_cursor: T.Optional(
		T.String({ description: "Present only when has_more is true." }),
	),
});

export function pageSize(value?: string) {
	return Number(value ?? 20);
}

// Fetch size + 1 rows; the extra row only signals that another page exists.
export function paginate<Row, Item>(
	rows: Row[],
	size: number,
	item: (row: Row) => Item,
	next: (last: Row) => string,
) {
	const more = rows.length > size;
	const kept = rows.slice(0, size);
	return {
		items: kept.map(item),
		page: {
			has_more: more,
			next_cursor: more ? next(kept[kept.length - 1]) : undefined,
		},
	};
}

const invalidCursor = () => fault(400, "BAD_REQUEST", "Invalid cursor");

const keyset =
	/^(0|[1-9][0-9]{0,17}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

// Keyset position: microseconds since the Unix epoch and a tiebreaking UUID.
export function encodeKeyset(micros: string, id: string) {
	return Buffer.from(micros + ":" + id).toString("base64url");
}

export function decodeKeyset(value: string) {
	const match = keyset.exec(Buffer.from(value, "base64url").toString("utf8"));
	if (!match || encodeKeyset(match[1], match[2]) !== value)
		throw invalidCursor();
	return { micros: match[1], id: match[2] };
}
