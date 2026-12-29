import type { Worksheet } from "../queue.js";

function question(topic: string, n: number) {
	switch (topic.trim().toLowerCase()) {
		case "electrostatics":
			return {
				prompt: `Two positive charges of ${n} μC and 1 μC are 1 m apart in vacuum. Using k = 9 × 10⁹ N m²/C², find the force in mN and its direction.`,
				answer: `${9 * n} mN, repulsive (F = kq₁q₂/r²).`,
			};
		case "optics":
		case "ray optics":
			return {
				prompt: `A converging thin lens in air has focal length ${n} cm. An object stands ${2 * n} cm in front of it. Locate the image and give its magnification.`,
				answer: `${2 * n} cm behind the lens, magnification −1 (object at 2f).`,
			};
		case "quadratics":
		case "quadratic equations":
			return {
				prompt: `Solve x² − ${2 * n + 1}x + ${n * (n + 1)} = 0.`,
				answer: `x = ${n} or ${n + 1}.`,
			};
		default: {
			const subjects = [
				"a definition",
				"a central principle",
				"a worked example",
				"a common misconception",
				"a limiting case",
				"a diagram",
				"an application",
				"an assumption",
				"a related formula",
				"a counterexample",
			];
			const tasks = [
				"Explain it in your own words.",
				"How would you check its validity?",
				"Compare it with a related concept.",
				"What would change if a condition were relaxed?",
				"Write and solve a short exam question about it.",
			];
			return {
				prompt: `For ${topic}, choose ${subjects[(n - 1) % subjects.length]}. ${tasks[Math.floor((n - 1) / subjects.length)]}`,
			};
		}
	}
}

export function worksheet({ topic, question_count }: Worksheet) {
	return {
		topic,
		questions: Array.from({ length: question_count }, (_, i) =>
			question(topic, i + 1),
		),
	};
}

export const worksheetSchema = {
	type: "object",
	additionalProperties: false,
	required: ["topic", "questions"],
	properties: {
		topic: { type: "string" },
		questions: {
			type: "array",
			minItems: 1,
			maxItems: 50,
			items: {
				type: "object",
				additionalProperties: false,
				required: ["prompt"],
				properties: { prompt: { type: "string" }, answer: { type: "string" } },
			},
		},
	},
};
