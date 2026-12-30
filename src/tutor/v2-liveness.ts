import { decodeJwt } from "jose";

// Timers for the jee-tutor.v2 socket. auth_ok and GET /v1/tutor/connection
// publish the 20 s heartbeat; the other values follow contracts/protocol.md.
export const heartbeatInterval = 20000;
export const pongTimeout = 10000;
export const expiryWarning = 60000;
export const defaultIdleSeconds = 600;

// TUTOR_IDLE_TIMEOUT_SECONDS: close an authenticated socket that sent no
// command (anything but ping and pong) and has no turn running for this long.
export function tutorIdleTimeout(value?: string) {
	if (value === undefined || value === "") return defaultIdleSeconds * 1000;
	const seconds = Number(value);
	if (!/^\d+$/.test(value) || seconds < 60 || seconds > 86400)
		throw new RangeError(
			"TUTOR_IDLE_TIMEOUT_SECONDS must be a whole number from 60 to 86400",
		);
	return seconds * 1000;
}

// The token was already verified by access(); only its exp claim is read here.
export function tokenExpiry(token: string) {
	try {
		const { exp } = decodeJwt(token);
		return typeof exp === "number" ? exp * 1000 : undefined;
	} catch {
		return undefined;
	}
}

export function unauthorized(err: unknown) {
	return err instanceof Error && "statusCode" in err && err.statusCode === 401;
}

// setTimeout overflows above 2^31-1 ms and would fire at once.
export function after(run: () => void, ms: number) {
	return setTimeout(run, Math.min(Math.max(ms, 0), 2 ** 31 - 1));
}
