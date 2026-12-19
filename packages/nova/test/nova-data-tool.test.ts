import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { PersonalHistory } from "../src/core/personal-history.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createNovaDataToolDefinition } from "../src/core/tools/nova-data.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createSessionFile(
	sessionDir: string,
	id: string,
	cwd: string,
	userText: string,
	assistantText: string,
): string {
	const path = join(sessionDir, `${id}.jsonl`);
	const timestamp = "2026-01-01T00:00:00.000Z";
	const entries = [
		{ type: "session", version: 3, id, timestamp, cwd },
		{
			type: "message",
			id: `${id}-user`,
			parentId: null,
			timestamp,
			message: { role: "user", content: [{ type: "text", text: userText }], timestamp: 1 },
		},
		{
			type: "message",
			id: `${id}-assistant`,
			parentId: `${id}-user`,
			timestamp,
			message: {
				role: "assistant",
				content: [{ type: "text", text: assistantText }],
				api: "openai-responses",
				provider: "openai",
				model: "test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			},
		},
	];
	writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	return path;
}

function createContext(sessionManager: SessionManager): ExtensionContext {
	return { sessionManager } as unknown as ExtensionContext;
}

describe("nova_data tool", () => {
	it("searches user and assistant messages across Nova segments in reverse order", async () => {
		const directory = mkdtempSync(join(tmpdir(), "nova-data-"));
		tempDirs.push(directory);
		const root = SessionManager.open(
			createSessionFile(directory, "nova-personal", directory, "Needle question", "needle answer"),
			directory,
		);
		const bot = SessionManager.open(
			createSessionFile(directory, "bot", directory, "needle bot question", "needle bot answer"),
			directory,
		);
		const history = new PersonalHistory(root.getSessionFile()!);
		const tool = createNovaDataToolDefinition();
		const initial = await tool.execute("search", { query: "needle" }, undefined, undefined, createContext(root));
		expect(initial.details?.data?.hits).toHaveLength(2);

		root.appendCustomEntry("nova_studio.attention", { key: "test", content: "【Bot 汇报 · 观察员】\n\n新闻" });
		const current = history.prepare(root);
		current.appendMessage({ role: "user", content: "New needle question", timestamp: Date.now() });
		current.appendCustomMessageEntry("agent_task_result", "needle delegated result", true);
		history.publish(current);
		const sent = await tool.execute(
			"search",
			{ proactive: true, botName: "观察员" },
			undefined,
			undefined,
			createContext(current),
		);
		expect(sent.details?.data?.hits).toMatchObject([{ source: "观察员", content: "新闻" }]);
		const result = await tool.execute("search", { query: "NEEDLE" }, undefined, undefined, createContext(current));
		expect(result.details).toMatchObject({
			status: "ok",
			data: {
				hits: [
					{ role: "user", excerpt: "New needle question", session: current.getSessionId() },
					{ role: "assistant", excerpt: "needle answer", session: "nova-personal" },
					{ role: "user", excerpt: "Needle question", session: "nova-personal" },
				],
			},
		});

		const denied = await tool.execute("search", { query: "needle" }, undefined, undefined, createContext(bot));
		expect(denied.details).toMatchObject({ status: "error" });
		expect(denied.details?.data).toBeUndefined();
	});
});
