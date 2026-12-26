import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import type { AgentSession } from "../agent-session.ts";
import type { PersonalHistory } from "../personal-history.ts";
import type { SessionEntry } from "../session-manager.ts";
import { FactStore } from "./fact-store.ts";
import { readExtractionMarker, selectPendingEntries } from "./memory-marker.ts";
import { reviewFacts } from "./memory-review.ts";
import { runExtraction } from "./memory-service.ts";
import { createMemoryCompletion } from "./memory-wiring.ts";
import { assessHelpfulRecalls, assessmentStart } from "./recall-assessment.ts";
import { SuggestionStore } from "./suggestion-store.ts";

const jobs = new Map<string, Promise<void>>();
function enabled(session: AgentSession) {
	const settings = session.settingsManager.getMemorySettings();
	return settings.enabled && settings.facts.enabled && settings.extraction.enabled ? settings : undefined;
}

// Publish the intent first. Only paths committed to the timeline can be processed.
export function markRotation(path: string, session: AgentSession) {
	if (enabled(session)) writeFileSync(`${path}.memory-pending`, "", { mode: 0o600, flag: "a" });
}

// Keep a user request together with its answer. Use prefixes so earlier recall
// evidence and the previous extraction cursor remain visible across batches.
export function* rotationPrefixes(entries: SessionEntry[], limit: number) {
	let size = 0;
	let start = -1;
	let turnSize = 0;
	for (let i = 0; i <= entries.length; i++) {
		const e = entries[i];
		if (e && e.type !== "message") continue;
		if (!e || e.message.role === "user") {
			if (start >= 0 && size > 0 && size + turnSize > limit) {
				yield entries.slice(0, start);
				size = 0;
			}
			size += turnSize;
			start = i;
			turnSize = 0;
		}
		if (e && start >= 0) turnSize += JSON.stringify(e.message).length + 100;
	}
	if (size > 0) yield entries;
}

export function resumeRotations(history: PersonalHistory, session: AgentSession, agentDir: string) {
	const settings = enabled(session);
	if (!settings) return;
	const complete = createMemoryCompletion(session, settings);
	if (!complete) return;
	const modelLabel = session.model?.id ?? "extraction";
	for (const [index, path] of history.archives.entries()) {
		const file = `${path}.memory-pending`;
		if (!existsSync(file) || jobs.has(file)) continue;
		const previous = jobs.get(history.anchor);
		const job = Promise.resolve(previous)
			.then(async () => {
				const manager = history.open(index);
				const store = new FactStore(agentDir);
				const suggestions = new SuggestionStore(agentDir);
				const cwd = manager.getCwd();
				const common = {
					store,
					complete,
					cwd,
					settings: { ...settings, extraction: { ...settings.extraction, minUserTurns: 1 } },
				};
				const entries = manager.getBranch();
				for (const branch of rotationPrefixes(entries, settings.extraction.maxInputChars)) {
					const current = manager.getBranch();
					const markers = current.slice(entries.length);
					if (branch.length > assessmentStart(current))
						await assessHelpfulRecalls({
							manager,
							branch: [...branch, ...markers],
							store,
							suggestions,
							complete,
							maxInputChars: settings.extraction.maxInputChars,
							signal: new AbortController().signal,
						});
					const marker = readExtractionMarker({ getEntries: () => manager.getBranch() });
					if (
						marker.marker &&
						entries.some((e) => e.id === marker.marker?.throughEntryId) &&
						!branch.some((e) => e.id === marker.marker?.throughEntryId)
					)
						continue;
					if (!selectPendingEntries(branch, marker).some((e) => e.type === "message" && e.message.role === "user"))
						continue;
					const result = await runExtraction({ ...common, manager, branch, modelLabel, rotationBatch: true });
					if (!result.ran) return;
				}
				const review = await reviewFacts({
					...common,
					agentDir,
					suggestions,
					scope: { type: "session", sessionId: manager.getSessionId() },
				});
				if (!review.failed) unlinkSync(file);
			})
			.catch((error) => console.error("[memory:rotation]", error))
			.finally(() => {
				jobs.delete(file);
				if (jobs.get(history.anchor) === job) jobs.delete(history.anchor);
			});
		jobs.set(file, job);
		jobs.set(history.anchor, job);
	}
}
