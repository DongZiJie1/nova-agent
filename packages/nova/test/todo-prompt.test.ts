import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { TodoStore } from "../src/core/todo-store.ts";
import { createTodoToolDefinition, type TodoToolInput } from "../src/core/tools/todo.ts";

describe("on-demand todo context", () => {
	let directory: string;
	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "nova-todo-index-"));
		vi.stubEnv("NOVA_CODING_AGENT_DIR", directory);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(directory, { recursive: true, force: true });
	});

	async function read(input: TodoToolInput) {
		const result = await createTodoToolDefinition().execute(
			"read",
			input,
			undefined,
			undefined,
			{} as ExtensionContext,
		);
		const block = result.content[0];
		if (block.type !== "text") throw Error("Expected text");
		return JSON.parse(block.text);
	}

	it("filters before pagination and loads omitted fields by stable ID", async () => {
		const store = new TodoStore(directory);
		expect((await read({ action: "list" })).todos).toEqual([]);
		store.create({ title: "Other" });
		const first = store.create({
			title: "LoRA 训练",
			description: "full details",
			tags: ["实验"],
			dueAt: "2026-12-31",
		});
		store.update(first.id, { status: "in_progress" });
		store.appendProgress(first.id, { content: "checkpoint" });
		const second = store.create({ title: "LoRA 评测", topic: "模型" });
		const query = { action: "list", query: "lora", limit: 1 } as const;
		const page = await read(query);
		expect(page).toMatchObject({ total: 2, nextOffset: 1, truncated: true });
		expect(page.todos[0]).toEqual({
			id: first.id,
			title: first.title,
			topic: "实验",
			tags: ["实验"],
			status: "in_progress",
			priority: "medium",
			dueAt: first.dueAt,
			progressCount: 1,
		});
		expect((await read({ ...query, offset: page.nextOffset })).todos[0].id).toBe(second.id);
		expect((await read({ ...query, query: "模型" })).total).toBe(1);
		expect((await read({ ...query, query: "实验", status: "pending" })).total).toBe(0);
		const { todo } = await read({ action: "get", todo_id: page.todos[0].id });
		expect(todo).toMatchObject({
			description: "full details",
			progress: [{ content: "checkpoint" }],
			history: [{ type: "status_changed" }],
		});
	});
});
