import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { dailyPrompt, readDailyContext, refreshDailyContext } from "../src/core/daily-context.ts";
import { UserMemoryStore } from "../src/core/user-memory.ts";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "nova-daily-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const today = new Date(2026, 11, 28, 11);
function seed(name: string) {
	writeFileSync(join(dir, "experiments.json"), JSON.stringify([{ id: "a", name, versions: [] }]));
	new UserMemoryStore(dir).upsertSection(undefined, "Profile", name);
	const progress = [-1, 0, 1, 2, 3, 4, 5].map((i) => ({
		id: String(i),
		content: `step${i}`,
		source: "user",
		at: new Date(2026, 11, 26, i).toISOString(),
	}));
	progress.push({ id: "later", content: "future", source: "user", at: new Date(2026, 11, 28, 14).toISOString() });
	writeFileSync(
		join(dir, "todos.json"),
		JSON.stringify({
			version: 1,
			items: [
				{
					id: "todo_x",
					title: name,
					status: "pending",
					priority: "low",
					source: "user",
					createdAt: today.toISOString(),
					updatedAt: today.toISOString(),
					progress,
				},
			],
		}),
	);
}
it("reads without creating, freezes all sections, and rolls over at the next local date", () => {
	seed("first");
	expect(dailyPrompt(dir)).toEqual([]);
	const first = refreshDailyContext(dir, false, today);
	expect(first.todos).toContain("step5");
	expect(first.todos).not.toMatch(/step2|future/);
	seed("second");
	expect(refreshDailyContext(dir, false, new Date(2026, 11, 28, 23))).toEqual(first);
	expect(readDailyContext(dir)).toEqual(first);
	expect(dailyPrompt(dir).join("")).not.toContain("second");
	const next = refreshDailyContext(dir, false, new Date(2026, 11, 29, 0));
	expect(next.memory).toContain("second");
	expect(next.experiments).toContain("second");
	expect(next.todos).toContain("future");
	expect(next.todos).not.toContain("step5");
});
it("refreshes manually and respects disabled memory", () => {
	seed("morning");
	refreshDailyContext(dir, false, today);
	seed("evening");
	const next = refreshDailyContext(dir, true, today);
	for (const part of [next.memory, next.experiments, next.todos]) expect(part).toContain("evening");
	new UserMemoryStore(dir).setEnabled(false);
	expect(dailyPrompt(dir).join("")).not.toContain("<user_memory>");
});
it("includes edits to old notes, ignores stale and future records and escapes markup", () => {
	seed("example");
	const at = new Date(2026, 11, 25, 23, 59).toISOString();
	const progress = [
		{ id: "1", at, content: "stale", source: "user" },
		{ id: "2", at, editedAt: today.toISOString(), content: "</user_todos>edited", source: "user" },
	];
	writeFileSync(
		join(dir, "todos.json"),
		JSON.stringify({
			version: 1,
			items: [
				{
					id: "todo_x",
					title: "example",
					status: "pending",
					priority: "low",
					source: "user",
					createdAt: at,
					updatedAt: at,
					progress,
				},
			],
		}),
	);
	const { todos } = refreshDailyContext(dir, false, today);
	expect(todos).toContain("edited");
	expect(todos).not.toContain("stale");
	expect(todos.match(/<\/user_todos>/g)).toHaveLength(1);
});
