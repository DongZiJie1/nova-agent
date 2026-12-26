import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { needsRotation, PersonalHistory } from "../src/core/personal-history.ts";
import { SessionManager } from "../src/core/session-manager.ts";

let dir: string;
function create() {
	dir = mkdtempSync(join(tmpdir(), "nova-history-"));
	const manager = SessionManager.create(dir, dir, { id: "nova-personal" });
	manager.ensureJournalExists();
	return manager;
}
afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
});
it("rotates at either boundary and reserves space for smaller windows", () => {
	expect(needsRotation(99, 149999, 200000)).toBe(false);
	expect(needsRotation(100, 0, 200000)).toBe(true);
	expect(needsRotation(0, 150000, 200000)).toBe(true);
	expect(needsRotation(1, 6144, 8192)).toBe(true);
});
it("restores multiple segments and pages without repeating bridge text or callbacks", () => {
	let active = create();
	const anchor = active.getSessionFile()!;
	const history = new PersonalHistory(anchor);
	const ids: string[] = [];
	for (let i = 0; i < 3; i++) {
		if (i) {
			active = history.prepare(active);
			history.publish(active);
		}
		for (let j = 0; j < 31; j++)
			ids.push(active.appendMessage({ role: "user", content: `hello ${i}${j}`, timestamp: Date.now() }));
		ids.push(active.appendCustomMessageEntry("agent_task_result", "done", true, { taskId: String(i) }));
	}
	const restored = new PersonalHistory(anchor);
	expect(restored.restore().getSessionId()).toBe(active.getSessionId());
	expect(restored.hasPastDelivery("agent_task_result", "0")).toBe(true);
	expect(restored.hasPastDelivery("agent_task_result", "2")).toBe(false);
	const page = restored.page(active);
	const older = restored.page(active, page.before);
	expect(older.before).toBeUndefined();
	expect([...older.branch, ...page.branch].map((e) => e.id)).toEqual(ids);
	expect(restored.feedback(active, ids[0]).getSessionFile()).toBe(anchor);
});
it("limits excerpts and restricts results to personal messages", () => {
	const a = create();
	const h = new PersonalHistory(a.getSessionFile()!);
	for (let i = 0; i < 10; i++)
		a.appendMessage({ role: "user", content: `needle${"x".repeat(1000)}`, timestamp: Date.now() });
	a.appendCustomMessageEntry("secret", "needle", false);
	const first = h.search("NEEDLE");
	expect(first.hits).toHaveLength(6);
	expect(first.hits[0].excerpt).toHaveLength(400);
	expect(h.search("needle", first.next).hits).toHaveLength(4);
	expect(h.search("", undefined, first.hits[2].id).hits[0].excerpt).toHaveLength(5);
	expect(h.search("needle", undefined, undefined, "2999-01-01").hits).toEqual([]);
	expect(() => h.page(a, "bad")).toThrow();
	writeFileSync(`${h.anchor}.timeline.json`, '["../other.jsonl"]');
	expect(() => new PersonalHistory(h.anchor)).toThrow();
});
it("retains sent reminders across rotation and filters reports independently of hidden context", () => {
	const a = create(),
		h = new PersonalHistory(a.getSessionFile()!);
	a.appendCustomEntry("nova_studio.attention", { key: "1", content: "【Bot 汇报 · A、B】\n\nOpenAI" });
	a.appendCustomMessageEntry("nova_studio.heartbeat_context", "OpenAI", false);
	const next = h.prepare(a);
	h.publish(next);
	expect(h.hasPastDelivery("nova_studio.attention", "1")).toBe(true);
	expect(h.reports({ query: "openai", botName: "B" }).hits).toHaveLength(1);
	expect(h.reports({ botName: "C" }).hits).toHaveLength(0);
	expect(h.activity(next)).toContain("OpenAI");
	expect(JSON.stringify(next.getBranch())).toContain("OpenAI");
	expect(h.reports({ until: "2000-01-01" }).hits).toHaveLength(0);
	expect(() => h.reports({ since: "2026-02-30" })).toThrow();
});

it("keeps Bot journals isolated across manual and token-based rotation", () => {
	const personal = create();
	const bot = "11111111-1111-4111-8111-111111111111";
	const other = "22222222-2222-4222-8222-222222222222";
	const active = SessionManager.create(dir, dir, { id: `bot-${bot}` });
	active.appendCustomEntry("persistent_agent", { id: bot });
	active.appendMessage({ role: "user", content: "unique-bot-query", timestamp: Date.now() });
	active.ensureJournalExists();
	const anchor = active.getSessionFile()!;
	const history = new PersonalHistory(anchor, bot);
	const next = history.prepare(active);
	history.publish(next);
	const restored = new PersonalHistory(anchor, bot);
	expect(restored.restore().getSessionId()).toBe(next.getSessionId());
	expect(restored.search("unique-bot-query").hits).toHaveLength(1);
	const cursor = restored.page(next).before;
	expect(cursor).toBeDefined();
	expect(restored.page(next, cursor).branch).toHaveLength(1);
	expect(() => new PersonalHistory(anchor, other).restore()).toThrow();
	expect(() => new PersonalHistory(personal.getSessionFile()!, bot).restore()).toThrow();
	expect(needsRotation(0, 8191, 128000, 8192)).toBe(false);
	expect(needsRotation(0, 8192, 128000, 8192)).toBe(true);
});
