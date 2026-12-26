import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../config.ts";
import type { SessionEntry } from "./session-manager.ts";

export function localTime(timestamp: string) {
	const d = new Date(timestamp);
	return (
		[d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-") +
		" " +
		d.toTimeString().slice(0, 8)
	);
}

export function boundary(value: string | undefined, end = false) {
	if (!value) return end ? Infinity : -Infinity;
	if (!/^\d{4}-\d\d-\d\d$/.test(value)) return Date.parse(value);
	const d = new Date(`${value}T00:00:00`);
	if (localTime(d.toISOString()).slice(0, 10) !== value) throw Error("Invalid date");
	if (end) d.setDate(d.getDate() + 1);
	return d.getTime() - (end ? 1 : 0);
}

export function report(entry: SessionEntry) {
	if (entry.type !== "custom" || entry.customType !== "nova_studio.attention") return;
	const data = entry.data as { content?: unknown; key?: unknown } | undefined;
	if (typeof data?.content !== "string") return;
	const header = /^【Bot 汇报 · ([^\r\n]+)】\n\n/.exec(data.content);
	return {
		id: entry.id,
		key: data.key,
		time: entry.timestamp,
		local: localTime(entry.timestamp),
		source: header?.[1] ?? "Nova",
		content: data.content.slice(header?.[0].length ?? 0),
	};
}

// Only expose whitelisted fields. Candidate text and rejected reports stay private.
export function activityStores(dir = getAgentDir()) {
	function read(name: string, path = join(dir, `${name}.json`)) {
		try {
			const data: unknown = JSON.parse(readFileSync(path, "utf8"));
			if (!data || typeof data !== "object" || !("items" in data) || !Array.isArray(data.items)) return [];
			return data.items.filter((v): v is Record<string, unknown> => !!v && typeof v === "object");
		} catch {
			return [];
		}
	}
	const work = ["bot-work", "scheduled-tasks"].flatMap((name) =>
		read(name)
			.slice(0, 4)
			.map((item) => ({
				title: String(item.title ?? "").slice(0, 60),
				status: item.lastRunStatus,
				at: item.lastRunAt,
				enabled: item.enabled,
			})),
	);
	const inbox = process.env.NOVA_STUDIO_INBOX;
	const pendingCandidates =
		inbox && read("inbox", inbox).filter((i) => i.status === "pending" || i.status === "ready").length;
	const todoChanges = read("todos")
		.filter((t) => typeof t.updatedAt === "string" && Date.parse(t.updatedAt) >= Date.now() - 48 * 3600000)
		.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
		.slice(0, 5)
		.map((t) => ({ title: String(t.title ?? "").slice(0, 60), status: t.status, at: t.updatedAt }));
	return { work, todoChanges, pendingCandidates };
}
