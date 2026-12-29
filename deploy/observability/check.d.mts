export type Matcher = {
	label: string;
	op: "=" | "!=" | "=~" | "!~";
	value: string;
};
export type Selector = { name: string; matchers: Matcher[] };
export type Query = { panel: string; refId: string; expr: string };
export type Result = {
	status: "OK" | "PENDING" | "FAIL";
	subject: string;
	why: string;
};
export const defaultDashboard: string;
export const defaultConfig: string;
export function queries(dashboard: unknown): Query[];
export function analyse(expr: string): {
	selectors: Selector[];
	grouping: string[];
	bare: string[];
};
export function family(
	name: string,
	metadata: Set<string>,
): string | undefined;
export function scrapeJobs(configPath?: string): string[];
export function check(options: {
	prometheus: string;
	dashboard: unknown;
	jobs: string[];
	requireSamples?: boolean;
}): Promise<{ results: Result[]; failures: Result[]; pending: Result[] }>;
