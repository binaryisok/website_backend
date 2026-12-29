/**
 * Vitest globalSetup: starts the stack once per `vitest run` and exports
 * DATABASE_URL, REDIS_URL and S3_* into process.env before test workers spawn.
 *
 *   // vitest.config.ts
 *   export default defineConfig({ test: { globalSetup: ["./test/support/vitest-global-setup.ts"] } });
 *
 * Set STACK_SKIP=1 to run unit tests without Docker (integration tests should then
 * skip themselves when DATABASE_URL is unset).
 */
import { startStack, type Stack } from "./stack";

let stack: Stack | undefined;

export async function setup() {
  if (process.env.STACK_SKIP === "1") return;
  stack = await startStack();
  Object.assign(process.env, stack.env());
}

export async function teardown() {
  await stack?.stop();
}
