import { randomBytes } from "node:crypto";
import {
	isSpanContextValid,
	type SpanContext,
	TraceFlags,
} from "@opentelemetry/api";
import { parseTraceParent, TraceState } from "@opentelemetry/core";

// W3C Trace Context for one inbound request or socket, kept whether or not
// OTEL_TRACES_ENABLED is set. traceparent is what internal calls send on.
export type Trace = {
	trace_id: string;
	traceparent: string;
	tracestate?: string;
};

type Headers = Record<string, string | string[] | undefined>;

const first = (value: string | string[] | undefined) =>
	Array.isArray(value) ? value[0] : value;

function format(context: SpanContext): Trace {
	const flags = context.traceFlags & TraceFlags.SAMPLED ? "01" : "00";
	const state = context.traceState?.serialize();
	return {
		trace_id: context.traceId,
		traceparent: `00-${context.traceId}-${context.spanId}-${flags}`,
		...(state ? { tracestate: state } : {}),
	};
}

// With an active span (tracing on) the outbound parent is that span. Without
// one, a valid inbound traceparent keeps its trace ID, sampled flag and
// tracestate under a fresh span ID; anything else starts a new sampled trace.
export function traceContext(headers: Headers, active?: SpanContext): Trace {
	if (active && isSpanContextValid(active)) return format(active);
	const inbound = parseTraceParent(first(headers.traceparent) ?? "");
	const state = headers.tracestate;
	return format({
		traceId: inbound?.traceId ?? randomBytes(16).toString("hex"),
		spanId: randomBytes(8).toString("hex"),
		traceFlags: inbound ? inbound.traceFlags : TraceFlags.SAMPLED,
		...(inbound && state
			? {
					traceState: new TraceState(
						Array.isArray(state) ? state.join(",") : state,
					),
				}
			: {}),
	});
}

// Headers for internal calls. They are correlation data outside the HMAC
// input (docs/internal-auth.md), so receivers must not trust them.
export function traceHeaders(trace: Trace | undefined): Record<string, string> {
	if (!trace) return {};
	return {
		traceparent: trace.traceparent,
		...(trace.tracestate ? { tracestate: trace.tracestate } : {}),
	};
}

const stored = /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/;

// A traceparent read back from job_queue; the trace ID is its second field.
export function storedTrace(traceparent: string | null | undefined) {
	if (!traceparent || !stored.test(traceparent)) return undefined;
	return { trace_id: traceparent.slice(3, 35), traceparent } satisfies Trace;
}
