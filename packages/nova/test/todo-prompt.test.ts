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
	it("loads every todo and progress entry in list order with shorter text", () => {
		const directory = mkdtempSync(join(tmpdir(), "nova-todo-prompt-"));
		directories.push(directory);
		const items = Array.from({ length: 51 }, (_, index) => ({
			id: `todo_${index}`,
			title: `Task ${index}`,
			description: "x".repeat(700),
			progress: [
				{
					id: `progress_${index}_a`,
					at: "2026-09-01T00:00:00.000Z",
					content: "first checkpoint",
					source: "user",
				},
				{
					id: `progress_${index}_b`,
					at: "2026-09-02T00:00:00.000Z",
					content: "y".repeat(300),
					source: "agent",
					percent: 50,
				},
			],
			status: "pending",
			priority: "medium",
			source: "user",
			createdAt: "2026-09-01T00:00:00.000Z",
			updatedAt: "2026-09-01T00:00:00.000Z",
			order: 50 - index,
		}));
		writeFileSync(join(directory, "todos.json"), JSON.stringify({ version: 1, items }));
		const prompt = todoPrompt(directory);
		expect(prompt).toContain("all 51 todos");
		const summaries = JSON.parse(prompt!.split("\n")[2]);
		expect(summaries.map((todo: { id: string }) => todo.id)).toEqual(items.map((todo) => todo.id).reverse());
		expect(summaries[0]).toMatchObject({
			description: `${"x".repeat(200)}…`,
			progressCount: 2,
			latestProgress: { id: "progress_50_b", content: `${"y".repeat(50)}…`, percent: 50 },
			progress: [
				{ id: "progress_50_a", content: "first checkpoint", source: "user" },
				{ id: "progress_50_b", content: `${"y".repeat(50)}…`, source: "agent", percent: 50 },
			],
		});
	});

	it("omits an empty todo list", () => {
		const directory = mkdtempSync(join(tmpdir(), "nova-todo-prompt-"));
		directories.push(directory);
		expect(todoPrompt(directory)).toBeUndefined();
	});
});
