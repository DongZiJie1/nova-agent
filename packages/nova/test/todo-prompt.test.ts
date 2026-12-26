import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { todoPrompt } from "../src/core/todo-prompt.ts";

const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("todoPrompt", () => {
	it("includes every todo in list order with only recent progress and no descriptions", () => {
		const directory = mkdtempSync(join(tmpdir(), "nova-todo-prompt-"));
		directories.push(directory);
		const items = Array.from({ length: 51 }, (_, index) => ({
			id: `todo_${index}`,
			title: `Task ${index}`,
			description: "x".repeat(700),
			progress: [
				{
					id: `progress_${index}_a`,
					at: "2026-09-01T23:59:59.999Z",
					content: "old checkpoint",
					source: "user",
					editedAt: "2026-09-08T00:00:00.000Z",
				},
				{
					id: `progress_${index}_b`,
					at: "2026-09-02T00:00:00.000Z",
					content: "y".repeat(300),
					source: "agent",
					percent: 50,
				},
				{
					id: `progress_${index}_future`,
					at: "2026-09-09T00:00:00.001Z",
					content: "future checkpoint",
					source: "user",
				},
			].filter((entry) => index !== 0 || entry.id === "progress_0_a"),
			status: index === 0 ? "abandoned" : "pending",
			priority: "medium",
			source: "user",
			createdAt: "2026-09-01T00:00:00.000Z",
			updatedAt: "2026-09-01T00:00:00.000Z",
			order: 50 - index,
		}));
		writeFileSync(join(directory, "todos.json"), JSON.stringify({ version: 1, items }));
		const prompt = todoPrompt(directory, new Date("2026-09-09T00:00:00.000Z"));
		expect(prompt).toContain("all 51 todos");
		expect(prompt).toContain("Descriptions are omitted");
		expect(prompt).toContain("past 7 days");
		expect(prompt).toContain('action "get"');
		expect(prompt).toContain('"todo_id"');
		expect(prompt).not.toContain("old checkpoint");
		expect(prompt).not.toContain("future checkpoint");
		const summaries = JSON.parse(prompt!.split("\n")[2]);
		expect(summaries.map((todo: { id: string }) => todo.id)).toEqual(items.map((todo) => todo.id).reverse());
		for (const summary of summaries) {
			expect(summary).not.toHaveProperty("description");
			expect(summary).not.toHaveProperty("latestProgress");
		}
		expect(summaries[0]).toMatchObject({
			progressCount: 3,
			progress: [{ id: "progress_50_b", content: `${"y".repeat(50)}…`, source: "agent", percent: 50 }],
		});
		expect(summaries.at(-1)).toMatchObject({ id: "todo_0", status: "abandoned", progressCount: 1, progress: [] });
	});

	it("omits an empty todo list", () => {
		const directory = mkdtempSync(join(tmpdir(), "nova-todo-prompt-"));
		directories.push(directory);
		expect(todoPrompt(directory)).toBeUndefined();
	});
});
