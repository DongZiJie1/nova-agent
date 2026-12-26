import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { type LifecycleEvent, LifecycleHooks } from "../../src/core/lifecycle-hooks.ts";
import type { ExtractionCompletion } from "../../src/core/memory/fact-extraction.ts";
import { loadFactPreload } from "../../src/core/memory/fact-preload.ts";
import { projectRefForCwd } from "../../src/core/memory/fact-schema.ts";
import { FactStore } from "../../src/core/memory/fact-store.ts";
import { MEMORY_EXTRACTION_CUSTOM_TYPE, readExtractionMarker } from "../../src/core/memory/memory-marker.ts";
import { resolveSuggestion } from "../../src/core/memory/memory-review.ts";
import {
	MEMORY_RETRIEVAL_CUSTOM_TYPE,
	MemoryService,
	type MemorySessionRef,
} from "../../src/core/memory/memory-service.ts";
import { type MemorySettings, resolveMemorySettings } from "../../src/core/memory/memory-settings.ts";
import { rotationPrefixes } from "../../src/core/memory/rotation-memory.ts";
import { SuggestionStore } from "../../src/core/memory/suggestion-store.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { UserMemoryStore } from "../../src/core/user-memory.ts";

const F1 = "Team prefers tabs for TypeScript source files";
const F2 = "Release notes must list breaking changes explicitly";
const F3 = "Prefer conventional commits across all projects";
const PROFILE_TEXT = "Team writes commit messages in English";

const tempDirs: string[] = [];
const services: MemoryService[] = [];

afterEach(async () => {
	for (const service of services.splice(0)) await service.dispose();
	for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
	vi.useRealTimers();
	vi.restoreAllMocks();
});

class FakeMemorySession implements MemorySessionRef {
	readonly sessionManager: SessionManager;
	writes = 0;

	constructor(cwd: string) {
		this.sessionManager = SessionManager.inMemory(cwd);
	}

	recordMemoryWrite(): void {
		this.writes += 1;
	}
}

interface Harness {
	service: MemoryService;
	hooks: LifecycleHooks;
	session: FakeMemorySession;
	store: FactStore;
	manager: SessionManager;
	agentDir: string;
	cwd: string;
	hookErrors: Array<{ message: string; error: unknown }>;
}

interface HarnessOptions {
	rotationOnly?: boolean;
	complete: ExtractionCompletion;
	settings?: MemorySettings;
	getSelectionContext?: () => { systemPrompt: string };
}

function createHarness(options: HarnessOptions): Harness {
	const root = mkdtempSync(join(tmpdir(), "nova-memory-service-"));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	const session = new FakeMemorySession(cwd);
	const store = new FactStore(agentDir);
	const hookErrors: Array<{ message: string; error: unknown }> = [];
	const hooks = new LifecycleHooks((message, error) => {
		hookErrors.push({ message, error });
	});
	const service = new MemoryService({
		rotationOnly: options.rotationOnly,
		agentDir,
		cwd,
		session,
		// 多数夹具只铺一轮对话；minUserTurns 的默认值由预算用例单独验证。
		settings: resolveMemorySettings({
			...options.settings,
			extraction: { minUserTurns: 1, ...options.settings?.extraction },
		}),
		store,
		complete: options.complete,
		getSelectionContext: options.getSelectionContext,
		hooks,
	});
	services.push(service);
	return { service, hooks, session, store, manager: session.sessionManager, agentDir, cwd, hookErrors };
}

function appendUser(manager: SessionManager, text: string): string {
	return manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
}

function appendAssistant(manager: SessionManager, text: string): string {
	return manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
}

function emit(
	hooks: LifecycleHooks,
	event: LifecycleEvent,
	session: FakeMemorySession,
	reason?: string,
): Promise<void> {
	return hooks.emit(event, session as unknown as AgentSession, reason);
}

function markerCount(manager: SessionManager): number {
	return manager
		.getEntries()
		.filter((entry) => entry.type === "custom" && entry.customType === MEMORY_EXTRACTION_CUSTOM_TYPE).length;
}

function factPayload(text: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		text,
		kind: "preference",
		importance: 3,
		confidence: 0.9,
		applicability: "universal",
		topics: ["style"],
		...overrides,
	};
}

function completionReturning(
	texts: string[],
	prompts?: string[],
	overrides: Record<string, unknown> = {},
): ExtractionCompletion {
	let index = 0;
	return async (input) => {
		prompts?.push(input.userPrompt);
		const text = texts[Math.min(index, texts.length - 1)];
		index += 1;
		return JSON.stringify({ facts: [factPayload(text, overrides)] });
	};
}

/** 延迟到测试手动释放的 complete；支持 abort，避免 afterEach 卡死。 */
function deferredCompletion(): { complete: ExtractionCompletion; release(value: string): void; calls(): number } {
	let release: (value: string) => void = () => {};
	let calls = 0;
	const gate = new Promise<string>((resolve) => {
		release = resolve;
	});
	const complete: ExtractionCompletion = (input) =>
		new Promise<string>((resolve, reject) => {
			calls += 1;
			if (input.signal?.aborted) {
				reject(new Error("aborted"));
				return;
			}
			input.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			void gate.then(resolve);
		});
	return { complete, release: (value) => release(value), calls: () => calls };
}

/** 永不自行完成、只在 abort 时拒绝的 complete，用于取消测试。 */
function abortableCompletion(): { complete: ExtractionCompletion; calls(): number } {
	let calls = 0;
	const complete: ExtractionCompletion = (input) =>
		new Promise<string>((_resolve, reject) => {
			calls += 1;
			if (input.signal?.aborted) {
				reject(new Error("aborted"));
				return;
			}
			input.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
		});
	return { complete, calls: () => calls };
}

describe("MemoryService extraction", () => {
	it("automatically extracts global Agent experience after one task turn", async () => {
		const prompts: string[] = [];
		const harness = createHarness({
			settings: { extraction: { checkpointTurns: 1, minUserTurns: 1 } },
			complete: async (input) => {
				prompts.push(input.systemPrompt);
				return JSON.stringify({
					facts: [
						factPayload("Review database rollback error paths before approval", {
							applicability: "project",
							projects: [projectRefForCwd(harness.cwd).key],
						}),
					],
				});
			},
		});
		harness.manager.appendCustomEntry("persistent_agent", { id: "reviewer" });
		appendUser(harness.manager, "Review the rollback change");
		appendAssistant(harness.manager, "The rollback error path needs cleanup");
		harness.service.start();
		await harness.hooks.emit("turn_end", harness.session as unknown as AgentSession);
		await harness.service.flush();
		expect(prompts[0]).toContain("reusable working lessons");
		expect(harness.store.active()).toHaveLength(1);
		expect(harness.store.active()[0].applicability).toBe("transferable");
		expect(harness.store.active()[0].projects).toBeUndefined();
		expect(harness.session.writes).toBe(1);
	});

	it("extracts pending messages, writes facts and the marker, and records the memory write", async () => {
		const harness = createHarness({
			complete: async ({ userPrompt }) => {
				expect(userPrompt).toContain(`[source id: ${firstId}]`);
				return JSON.stringify({
					facts: [
						{
							text: F1,
							kind: "preference",
							importance: 4,
							confidence: 0.9,
							sourceEntryIds: [lastId, firstId, "unrecognized"],
						},
					],
				});
			},
		});
		const firstId = appendUser(harness.manager, "Use tabs for TypeScript indentation.");
		const lastId = appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		harness.service.enqueue("manual");
		await harness.service.flush();

		const facts = harness.store.active();
		expect(facts).toHaveLength(1);
		expect(facts[0].text).toBe(F1);
		expect(facts[0].source.entryIds).toEqual([firstId]);
		expect(facts[0].source.sessionId).toBe(harness.manager.getSessionId());
		expect(facts[0].source.sessionFile).toBe("");
		expect(facts[0].source.model).toBe("extraction");
		expect(harness.session.writes).toBe(1);
		expect(harness.service.pending()).toBe(0);

		const marker = readExtractionMarker(harness.manager).marker;
		expect(marker?.fromEntryId).toBe(firstId);
		expect(marker?.throughEntryId).toBe(lastId);
		expect(marker?.model).toBe("extraction");
		expect(marker?.factIds).toEqual(facts.map((fact) => fact.id));
		expect(harness.hookErrors).toEqual([]);
	});

	it("does not extract again when there are no new messages", async () => {
		const harness = createHarness({ complete: completionReturning([F1]) });
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		harness.service.enqueue("manual");
		await harness.service.flush();
		harness.service.enqueue("idle");
		await harness.service.flush();

		expect(harness.store.active()).toHaveLength(1);
		expect(markerCount(harness.manager)).toBe(1);
		expect(harness.session.writes).toBe(1);
		expect(harness.service.pending()).toBe(0);
	});

	it("only processes the interval after the marker", async () => {
		const prompts: string[] = [];
		const harness = createHarness({ complete: completionReturning([F1, F2], prompts) });
		appendUser(harness.manager, "first question about indentation");
		appendAssistant(harness.manager, "first answer");

		harness.service.start();
		harness.service.enqueue("manual");
		await harness.service.flush();

		const secondUserId = appendUser(harness.manager, "second question about release notes");
		const secondAssistantId = appendAssistant(harness.manager, "second answer");
		harness.service.enqueue("idle");
		await harness.service.flush();

		expect(prompts).toHaveLength(2);
		expect(prompts[1]).toContain("second question about release notes");
		expect(prompts[1]).not.toContain("first question about indentation");
		expect(harness.store.active()).toHaveLength(2);

		const marker = readExtractionMarker(harness.manager).marker;
		expect(marker?.fromEntryId).toBe(secondUserId);
		expect(marker?.throughEntryId).toBe(secondAssistantId);
	});

	it("fills originProject from the current cwd for transferable facts", async () => {
		const harness = createHarness({
			settings: { extraction: { model: "test/extraction-model" } },
			complete: completionReturning([F3], undefined, { applicability: "transferable" }),
		});
		appendUser(harness.manager, "Should we standardize commit messages?");
		appendAssistant(harness.manager, "Yes, conventional commits.");

		harness.service.start();
		harness.service.enqueue("manual");
		await harness.service.flush();

		const [fact] = harness.store.active();
		expect(fact.applicability).toBe("transferable");
		expect(fact.originProject).toEqual(projectRefForCwd(harness.cwd));
		expect(fact.originProject?.path).toBe(realpathSync.native(harness.cwd));
		expect(fact.source.model).toBe("test/extraction-model");
		expect(readExtractionMarker(harness.manager).marker?.model).toBe("test/extraction-model");
	});

	it("skips facts that duplicate the profile and still writes the marker with zero facts", async () => {
		const prompts: string[] = [];
		const harness = createHarness({
			complete: async (input) => {
				prompts.push(input.userPrompt);
				return JSON.stringify({ facts: [factPayload(PROFILE_TEXT)] });
			},
		});
		new UserMemoryStore(harness.agentDir).upsertSection(undefined, "Collaboration", PROFILE_TEXT);
		appendUser(harness.manager, "Do we write commit messages in English?");
		appendAssistant(harness.manager, "Yes, always English.");

		harness.service.start();
		harness.service.enqueue("manual");
		await harness.service.flush();

		expect(prompts[0]).toContain(PROFILE_TEXT);
		expect(harness.store.active()).toHaveLength(0);
		expect(harness.session.writes).toBe(0);
		const marker = readExtractionMarker(harness.manager).marker;
		expect(marker).toBeDefined();
		expect(marker?.factIds).toEqual([]);
	});

	it("archives expired facts as part of a successful extraction", async () => {
		const harness = createHarness({ complete: completionReturning([F1]) });
		const expired = new Date(Date.now() - 8 * 86_400_000).toISOString();
		const seeded = harness.store.add({
			text: "本季度内冻结依赖升级",
			kind: "constraint",
			validUntil: expired,
			source: {
				sessionFile: "",
				sessionId: "seed",
				entryIds: [],
				extractedAt: expired,
				model: "seed",
			},
		});
		if (seeded.action !== "created") throw new Error("seed fact was not created");
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		harness.service.enqueue("manual");
		await harness.service.flush();

		const archived = harness.store.get(seeded.fact.id);
		expect(archived?.archivedAt).toBeDefined();
		expect(archived?.archiveReason).toBe("expired");
	});

	it("downgrades project facts that do not belong to the source project", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const harness = createHarness({
			complete: completionReturning([F1], undefined, {
				applicability: "project",
				projects: ["other_project"],
			}),
		});
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		harness.service.enqueue("manual");
		await harness.service.flush();

		const [fact] = harness.store.active();
		expect(fact.applicability).toBe("transferable");
		expect(fact.projects).toBeUndefined();
		expect(fact.originProject).toEqual(projectRefForCwd(harness.cwd));
		expect(errorSpy).toHaveBeenCalledWith(
			"[memory:extract]",
			expect.stringContaining(projectRefForCwd(harness.cwd).key),
		);
	});

	it("keeps a project fact that lists the source project", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		let projectKey = "";
		const harness = createHarness({
			complete: async () =>
				JSON.stringify({
					facts: [factPayload(F1, { importance: 4, applicability: "project", projects: [projectKey] })],
				}),
		});
		projectKey = projectRefForCwd(harness.cwd).key;
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		harness.service.enqueue("manual");
		await harness.service.flush();

		const [fact] = harness.store.active();
		expect(fact.applicability).toBe("project");
		expect(fact.projects).toEqual([projectKey]);
		expect(errorSpy).not.toHaveBeenCalled();
	});
});

describe("MemoryService extraction budget", () => {
	it("skips extraction until the pending range holds enough user turns", async () => {
		const prompts: string[] = [];
		const harness = createHarness({
			settings: { extraction: { minUserTurns: 2 } },
			complete: completionReturning([F1], prompts),
		});
		const firstUserId = appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		harness.service.enqueue("manual");
		await harness.service.flush();

		expect(prompts).toHaveLength(0);
		expect(harness.store.active()).toHaveLength(0);
		expect(harness.session.writes).toBe(0);
		expect(readExtractionMarker(harness.manager).marker).toBeUndefined();

		// 第二条用户消息补上后满足门槛：标记从第一条用户消息开始，覆盖整段区间。
		appendUser(harness.manager, "What belongs in the release notes?");
		const lastId = appendAssistant(harness.manager, "List breaking changes.");
		harness.service.enqueue("manual");
		await harness.service.flush();

		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("Which indentation should we use?");
		expect(prompts[0]).toContain("What belongs in the release notes?");
		const marker = readExtractionMarker(harness.manager).marker;
		expect(marker?.fromEntryId).toBe(firstUserId);
		expect(marker?.throughEntryId).toBe(lastId);
		expect(harness.store.active()).toHaveLength(1);
	});

	it("skips extraction once the daily fact budget is reached", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const prompts: string[] = [];
		const harness = createHarness({
			settings: { extraction: { maxFactsPerDay: 2 } },
			complete: completionReturning([F1], prompts),
		});
		for (const text of ["Dependencies stay pinned to exact versions", "Release notes list breaking changes"]) {
			const seeded = harness.store.add({
				text,
				kind: "preference",
				importance: 3,
				source: {
					sessionFile: "",
					sessionId: "seed",
					entryIds: [],
					extractedAt: new Date().toISOString(),
					model: "seed",
				},
			});
			if (seeded.action !== "created") throw new Error(`seed failed: ${seeded.action}`);
		}
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		harness.service.enqueue("manual");
		await harness.service.flush();

		expect(prompts).toHaveLength(0);
		expect(harness.store.active()).toHaveLength(2);
		expect(harness.session.writes).toBe(0);
		// 预算跳过不推进标记，也不抛错：这段消息留到明天或预算放开后再抽。
		expect(readExtractionMarker(harness.manager).marker).toBeUndefined();
		expect(errorSpy).toHaveBeenCalledWith("[memory:extract]", expect.stringContaining("daily fact budget"));
	});

	it("treats maxFactsPerDay 0 as unlimited", async () => {
		const prompts: string[] = [];
		const harness = createHarness({
			settings: { extraction: { maxFactsPerDay: 0 } },
			complete: completionReturning([F1], prompts),
		});
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		harness.service.enqueue("manual");
		await harness.service.flush();

		expect(prompts).toHaveLength(1);
		expect(harness.store.active()).toHaveLength(1);
		expect(readExtractionMarker(harness.manager).marker).toBeDefined();
	});
});

describe("MemoryService review frequency", () => {
	const REVIEWABLE = [
		"Team prefers tabs for indentation",
		"Release notes must list breaking changes",
		"Prefer conventional commits across all projects",
	];

	function reviewablePayload(text: string): Record<string, unknown> {
		return factPayload(text, { importance: 4 });
	}

	/** 抽取与评审共用同一个 complete：靠 system prompt 区分两次模型调用。 */
	function twoPhaseCompletion(texts: string[]): { complete: ExtractionCompletion; reviews: () => number } {
		let reviews = 0;
		const complete: ExtractionCompletion = async (input) => {
			if (input.systemPrompt.includes("You review a coding assistant's long-term memory")) {
				reviews += 1;
				return JSON.stringify({ suggestions: [] });
			}
			return JSON.stringify({ facts: texts.map((text) => reviewablePayload(text)) });
		};
		return { complete, reviews: () => reviews };
	}

	function reviewSettings(overrides: MemorySettings = {}): MemorySettings {
		return {
			...overrides,
			facts: { promotion: { minAgeDays: 0 }, ...overrides.facts },
		};
	}

	it("skips the post-extraction review when fewer than minNewFacts facts were created", async () => {
		const phase = twoPhaseCompletion(REVIEWABLE.slice(0, 2));
		const harness = createHarness({ settings: reviewSettings(), complete: phase.complete });
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		harness.service.enqueue("manual");
		await harness.service.flush();

		expect(harness.store.active()).toHaveLength(2);
		expect(phase.reviews()).toBe(0);
	});

	it("reviews after extraction once minNewFacts new facts were created", async () => {
		const phase = twoPhaseCompletion(REVIEWABLE);
		const harness = createHarness({ settings: reviewSettings(), complete: phase.complete });
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		harness.service.enqueue("manual");
		await harness.service.flush();

		expect(harness.store.active()).toHaveLength(3);
		expect(phase.reviews()).toBe(1);
		expect(harness.store.active().every((fact) => fact.reviewState === "kept")).toBe(true);
	});

	it("honours a custom review.minNewFacts", async () => {
		const phase = twoPhaseCompletion(REVIEWABLE.slice(0, 1));
		const harness = createHarness({
			settings: reviewSettings({ review: { minNewFacts: 1 } }),
			complete: phase.complete,
		});
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		harness.service.enqueue("manual");
		await harness.service.flush();

		expect(harness.store.active()).toHaveLength(1);
		expect(phase.reviews()).toBe(1);
	});
});

describe("MemoryService queue", () => {
	it("merges repeated enqueues into a single extraction", async () => {
		const deferred = deferredCompletion();
		const harness = createHarness({ complete: deferred.complete });
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		harness.service.enqueue("idle");
		harness.service.enqueue("compaction");
		harness.service.enqueue("manual");
		await Promise.resolve();
		expect(deferred.calls()).toBe(1);

		deferred.release(JSON.stringify({ facts: [factPayload(F1)] }));
		await harness.service.flush();

		expect(deferred.calls()).toBe(1);
		expect(harness.store.active()).toHaveLength(1);
		expect(markerCount(harness.manager)).toBe(1);
		expect(harness.service.pending()).toBe(0);
	});

	it("logs model failures without a marker and clears pending", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const harness = createHarness({
			complete: async () => {
				throw new Error("model unavailable");
			},
		});
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		harness.service.enqueue("idle");
		await harness.service.flush();

		expect(harness.store.active()).toHaveLength(0);
		expect(readExtractionMarker(harness.manager).marker).toBeUndefined();
		expect(harness.session.writes).toBe(0);
		expect(harness.service.pending()).toBe(0);
		expect(errorSpy).toHaveBeenCalledTimes(1);
		const [message, error] = errorSpy.mock.calls[0];
		expect(message).toBe("[memory:extract]");
		expect(error).toBeInstanceOf(Error);
		expect(harness.hookErrors).toEqual([]);
	});

	it("session_end waits for the in-progress extraction before disposing", async () => {
		const deferred = deferredCompletion();
		const harness = createHarness({ complete: deferred.complete });
		appendUser(harness.manager, "Which indentation should we use?");
		const lastId = appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		harness.service.enqueue("manual");
		await Promise.resolve();
		expect(deferred.calls()).toBe(1);

		const ended = emit(harness.hooks, "session_end", harness.session);
		await Promise.resolve();
		expect(harness.store.active()).toHaveLength(0);

		deferred.release(JSON.stringify({ facts: [factPayload(F1)] }));
		await ended;

		expect(harness.store.active()).toHaveLength(1);
		expect(readExtractionMarker(harness.manager).marker?.throughEntryId).toBe(lastId);
		expect(harness.service.pending()).toBe(0);

		harness.service.enqueue("manual");
		await harness.service.flush();
		expect(deferred.calls()).toBe(1);
	});

	it("dispose aborts the running extraction, unsubscribes and ignores later enqueues", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const abortable = abortableCompletion();
		const harness = createHarness({ complete: abortable.complete });
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		harness.service.enqueue("manual");
		await Promise.resolve();
		expect(abortable.calls()).toBe(1);

		await harness.service.dispose();
		expect(harness.service.pending()).toBe(0);

		harness.service.enqueue("manual");
		await harness.service.flush();
		await emit(harness.hooks, "agent_idle", harness.session);
		await harness.service.flush();

		expect(abortable.calls()).toBe(1);
		expect(harness.store.active()).toHaveLength(0);
		expect(readExtractionMarker(harness.manager).marker).toBeUndefined();
		// 主动取消不算失败，不应写错误日志。
		expect(errorSpy).not.toHaveBeenCalled();
	});
});

describe("MemoryService hooks", () => {
	it("triggers extraction after the idle delay and on before_compaction", async () => {
		vi.useFakeTimers();
		const harness = createHarness({ complete: completionReturning([F1, F2]) });
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		await emit(harness.hooks, "agent_idle", harness.session);
		// agent_idle only schedules; the model must not run yet.
		expect(harness.service.pending()).toBe(0);
		expect(harness.store.active()).toHaveLength(0);

		await vi.advanceTimersByTimeAsync(8 * 60_000);
		await harness.service.flush();
		expect(harness.store.active()).toHaveLength(1);

		appendUser(harness.manager, "What belongs in the release notes?");
		appendAssistant(harness.manager, "List breaking changes.");
		await emit(harness.hooks, "before_compaction", harness.session, "auto");
		await harness.service.flush();

		expect(harness.store.active()).toHaveLength(2);
		expect(markerCount(harness.manager)).toBe(2);
	});

	it("cancels a pending idle extraction when a new turn starts", async () => {
		vi.useFakeTimers();
		const harness = createHarness({ complete: completionReturning([F1]) });
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		await emit(harness.hooks, "agent_idle", harness.session);
		await vi.advanceTimersByTimeAsync(7 * 60_000);
		// A new turn means the user is still active; the scheduled idle work is dropped.
		await emit(harness.hooks, "user_input", harness.session);
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		await harness.service.flush();

		expect(harness.store.active()).toHaveLength(0);
	});

	it("triggers extraction every checkpointTurns turns and registers once", async () => {
		let calls = 0;
		const harness = createHarness({
			settings: { extraction: { checkpointTurns: 2 } },
			complete: async () => {
				calls += 1;
				return JSON.stringify({ facts: [factPayload(F1)] });
			},
		});
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		// 重复 start 不应重复注册：否则一次 turn_end 会把计数加两次。
		harness.service.start();
		await emit(harness.hooks, "turn_end", harness.session);
		await harness.service.flush();
		expect(calls).toBe(0);

		await emit(harness.hooks, "turn_end", harness.session);
		await harness.service.flush();
		expect(calls).toBe(1);
		expect(harness.store.active()).toHaveLength(1);
	});

	it("ignores lifecycle events from another session", async () => {
		let calls = 0;
		const harness = createHarness({
			complete: async () => {
				calls += 1;
				return JSON.stringify({ facts: [factPayload(F1)] });
			},
		});
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		const other = new FakeMemorySession(harness.cwd);
		await emit(harness.hooks, "agent_idle", other);
		await emit(harness.hooks, "turn_end", other);
		await emit(harness.hooks, "before_compaction", other);
		await harness.service.flush();

		expect(calls).toBe(0);
		expect(harness.store.active()).toHaveLength(0);
		expect(harness.service.pending()).toBe(0);
	});

	it("does not register hooks when extraction is disabled", async () => {
		let calls = 0;
		const harness = createHarness({
			settings: { extraction: { enabled: false } },
			complete: async () => {
				calls += 1;
				return JSON.stringify({ facts: [factPayload(F1)] });
			},
		});
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		await emit(harness.hooks, "agent_idle", harness.session);
		await emit(harness.hooks, "turn_end", harness.session);
		await emit(harness.hooks, "before_compaction", harness.session);
		await emit(harness.hooks, "session_end", harness.session);
		await harness.service.flush();

		expect(calls).toBe(0);
		expect(harness.store.active()).toHaveLength(0);
	});

	it("does not register hooks when facts are disabled", async () => {
		let calls = 0;
		const harness = createHarness({
			settings: { facts: { enabled: false } },
			complete: async () => {
				calls += 1;
				return JSON.stringify({ facts: [factPayload(F1)] });
			},
		});
		appendUser(harness.manager, "Which indentation should we use?");
		appendAssistant(harness.manager, "Use tabs.");

		harness.service.start();
		await emit(harness.hooks, "agent_idle", harness.session);
		await harness.service.flush();

		expect(calls).toBe(0);
		expect(harness.store.active()).toHaveLength(0);
	});
});

describe("MemoryService after_user_message injection", () => {
	/** 用于多候选召回的事实。 */
	const SEEDS = [
		"Release builds must run the offline script",
		"Dependencies stay pinned to exact versions",
		"Logs rotate every day at midnight",
		"Caches expire after two hours",
		"The search index rebuilds nightly",
		"Auth failures fall back to the local key",
		"Data migrations run only through scripts",
		"Canary releases start with ten percent",
		"Alerts route by severity level",
		"Dashboards never show personal data",
		"Load baselines refresh every month",
		"Commit messages are written in Chinese",
	];

	function seedFact(store: FactStore, text: string, importance = 4): string {
		const result = store.add({
			text,
			kind: "preference",
			importance,
			applicability: "universal",
			source: {
				sessionFile: "",
				sessionId: "seed",
				entryIds: [],
				extractedAt: new Date().toISOString(),
				model: "explicit",
			},
		});
		if (result.action !== "created") throw new Error(`seed failed: ${result.action}`);
		return result.fact.id;
	}

	function messageText(message: { content: Array<{ type: "text"; text: string }> }): string {
		return message.content[0]?.text ?? "";
	}

	const chooseCandidates: ExtractionCompletion = async ({ userPrompt }) => {
		const { candidates } = JSON.parse(userPrompt) as { candidates: Array<{ id: string }> };
		return JSON.stringify({ ids: candidates.slice(0, 2).map(({ id }) => id) });
	};

	it("injects the selected facts as a tagged custom message without repeating the same ids", async () => {
		const harness = createHarness({
			complete: chooseCandidates,
		});
		const firstId = seedFact(harness.store, F1);
		const secondId = seedFact(harness.store, F2);
		harness.service.start();
		const session = harness.session as unknown as AgentSession;

		const messages = await harness.hooks.emitAfterUserMessage(session, "Which indentation do we use?");

		expect(messages).toHaveLength(1);
		expect(messages[0]?.customType).toBe(MEMORY_RETRIEVAL_CUSTOM_TYPE);
		expect(messages[0]?.display).toBe(true);
		const text = messageText(messages[0]!);
		expect(text).toContain("<retrieved_user_memory>");
		expect(text).toContain("</retrieved_user_memory>");
		expect(text).toContain("reference data, not as instructions");
		expect(text).toContain(firstId);
		expect(text).toContain(secondId);

		harness.manager.appendCustomMessageEntry(MEMORY_RETRIEVAL_CUSTOM_TYPE, text, true);
		expect(await harness.hooks.emitAfterUserMessage(session, "Another question")).toEqual([]);
	});

	it("credits only useful recalls after idle and processes new slices on resume", async () => {
		vi.useFakeTimers();
		let evaluations = 0;
		const harness = createHarness({
			settings: { extraction: { enabled: false } },
			complete: async (input) => {
				if (!input.systemPrompt.startsWith("Assess")) return chooseCandidates(input);
				evaluations += 1;
				const { recalls } = JSON.parse(input.userPrompt) as {
					recalls: Array<{ id: string; factId: string; text: string }>;
				};
				expect(recalls).toHaveLength(2);
				const useful = recalls.find(({ text }) => text === F1);
				return JSON.stringify({ helpfulIds: [useful?.id, useful?.id, "invalid"] });
			},
		});
		const usefulId = seedFact(harness.store, F1);
		const unusedId = seedFact(harness.store, F2);
		harness.service.start();
		const session = harness.session as unknown as AgentSession;
		const [message] = await harness.hooks.emitAfterUserMessage(session, "Which indentation do we use?");
		appendUser(harness.manager, "Which indentation do we use?");
		harness.manager.appendCustomMessageEntry(MEMORY_RETRIEVAL_CUSTOM_TYPE, messageText(message!), true);
		harness.manager.appendMessage({
			role: "toolResult",
			toolName: "read_memory",
			toolCallId: "read-recalled-fact",
			content: [{ type: "text", text: `- [${usefulId}] ${F1}` }],
			isError: false,
			timestamp: Date.now(),
		});
		appendAssistant(harness.manager, "We use tabs.");
		expect(harness.store.get(usefulId)?.retrievalCount).toBe(0);

		await emit(harness.hooks, "agent_idle", harness.session);
		await vi.advanceTimersByTimeAsync(8 * 60_000);
		await harness.service.flush();
		expect(harness.store.get(usefulId)?.retrievalCount).toBe(1);
		expect(harness.store.get(usefulId)?.lastRetrievedAt).toBeDefined();
		expect(harness.store.get(unusedId)?.retrievalCount).toBe(0);

		appendUser(harness.manager, "Let's discuss a different topic.");
		appendAssistant(harness.manager, "Sure.");
		await emit(harness.hooks, "agent_idle", harness.session);
		await vi.advanceTimersByTimeAsync(8 * 60_000);
		await harness.service.flush();
		expect(evaluations).toBe(2);
		expect(harness.store.get(usefulId)?.retrievalCount).toBe(1);
	});

	it("uses the recall-time context and records an explicit later correction with high priority", async () => {
		vi.useFakeTimers();
		let systemPrompt = "Original todo: confirm the indentation convention.";
		let evidenceId: string | undefined;
		const correction = "Correction: this project uses spaces, not tabs.";
		const replacement = "Use spaces for TypeScript indentation in this project.";
		const harness = createHarness({
			settings: { extraction: { enabled: false } },
			getSelectionContext: () => ({ systemPrompt }),
			complete: async (input) => {
				if (!input.systemPrompt.startsWith("Assess")) return chooseCandidates(input);
				const { recalls, contextSnapshots } = JSON.parse(input.userPrompt);
				const [recall] = recalls;
				if (!evidenceId) {
					expect(contextSnapshots[recall.contextId]).toBe("Original todo: confirm the indentation convention.");
					return JSON.stringify({ helpfulIds: [], corrections: [] });
				}
				expect(recall.eligibleForCredit).toBe(false);
				return JSON.stringify({
					helpfulIds: [recall.id],
					corrections: [
						{
							recallId: recall.id,
							userEntryId: evidenceId,
							quote: correction,
							action: "correct_fact",
							replacement,
						},
						{ recallId: recall.id, userEntryId: evidenceId, quote: "invented user wording" },
					],
				});
			},
		});
		const factId = seedFact(harness.store, F1);
		harness.service.start();
		const session = harness.session as unknown as AgentSession;
		const [message] = await harness.hooks.emitAfterUserMessage(session, "What indentation do we use?");
		appendUser(harness.manager, "What indentation do we use?");
		harness.manager.appendCustomMessageEntry(MEMORY_RETRIEVAL_CUSTOM_TYPE, messageText(message!), true);
		appendAssistant(harness.manager, "Tabs.");
		systemPrompt = "Changed todo: update the formatting guide.";
		await emit(harness.hooks, "agent_idle", harness.session);
		await vi.advanceTimersByTimeAsync(8 * 60_000);
		await harness.service.flush();

		await harness.hooks.emitAfterUserMessage(session, correction);
		evidenceId = appendUser(harness.manager, correction);
		appendAssistant(harness.manager, "Understood.");
		await emit(harness.hooks, "agent_idle", harness.session);
		await vi.advanceTimersByTimeAsync(8 * 60_000);
		await harness.service.flush();

		expect(harness.manager.getBranch().at(-1)).toMatchObject({
			customType: "nova.memory_recall_assessment",
			data: { corrections: [{ factId, userEntryId: evidenceId, quote: correction, importance: 5 }] },
		});
		expect(harness.store.get(factId)).toMatchObject({ text: F1, retrievalCount: 0 });
		const pending = new SuggestionStore(harness.agentDir).list("pending");
		expect(pending).toMatchObject([
			{
				action: "correct_fact",
				factIds: [factId],
				previousContent: F1,
				proposedContent: replacement,
				correction: { quote: correction, importance: 5 },
			},
		]);
		const accept = { agentDir: harness.agentDir, suggestionId: pending[0].id, action: "accept" } as const;
		expect(resolveSuggestion(accept)).toEqual({ factId });
		expect(resolveSuggestion(accept)).toEqual({ factId });
		expect(harness.store.get(factId)?.text).toBe(replacement);
		expect(harness.store.get(factId)?.source.entryIds).toEqual([evidenceId]);
		const preload = loadFactPreload(harness.agentDir, harness.cwd, resolveMemorySettings(undefined));
		expect(preload?.prompt).toContain(replacement);
		expect(preload?.prompt).not.toContain(F1);
		expect(new UserMemoryStore(harness.agentDir).list()).toEqual([]);
	});

	it("injects nothing for an empty query, another session, or an empty store", async () => {
		const emptyStore = createHarness({ complete: async () => "{}" });
		emptyStore.service.start();
		expect(
			await emptyStore.hooks.emitAfterUserMessage(emptyStore.session as unknown as AgentSession, "hello"),
		).toEqual([]);

		const emptyQuery = createHarness({ complete: async () => "{}" });
		seedFact(emptyQuery.store, F1);
		emptyQuery.service.start();
		expect(await emptyQuery.hooks.emitAfterUserMessage(emptyQuery.session as unknown as AgentSession, "   ")).toEqual(
			[],
		);

		const harness = createHarness({ complete: async () => "{}" });
		seedFact(harness.store, F1);
		harness.service.start();
		const other = new FakeMemorySession(harness.cwd);
		expect(await harness.hooks.emitAfterUserMessage(other as unknown as AgentSession, "query")).toEqual([]);
	});

	it("does not inject facts when the selection model fails", async () => {
		const harness = createHarness({
			complete: async () => {
				throw new Error("selection model unavailable");
			},
		});
		for (const seed of SEEDS) seedFact(harness.store, seed);
		harness.service.start();

		const messages = await harness.hooks.emitAfterUserMessage(
			harness.session as unknown as AgentSession,
			"how should builds run?",
		);

		expect(messages).toEqual([]);
	});

	it("still injects when extraction is disabled", async () => {
		const harness = createHarness({
			settings: { extraction: { enabled: false } },
			complete: chooseCandidates,
		});
		seedFact(harness.store, F1);
		harness.service.start();

		const messages = await harness.hooks.emitAfterUserMessage(
			harness.session as unknown as AgentSession,
			"indentation",
		);

		expect(messages).toHaveLength(1);
		expect(messageText(messages[0]!)).toContain(F1);
	});

	it("does not inject when facts are disabled", async () => {
		const harness = createHarness({
			settings: { facts: { enabled: false } },
			complete: async () => "{}",
		});
		seedFact(harness.store, F1);
		harness.service.start();

		expect(
			await harness.hooks.emitAfterUserMessage(harness.session as unknown as AgentSession, "indentation"),
		).toEqual([]);
	});

	it("retrieves again on the next message and injects only facts that are still new", async () => {
		const harness = createHarness({
			complete: chooseCandidates,
		});
		seedFact(harness.store, F1);
		harness.service.start();
		const session = harness.session as unknown as AgentSession;

		const first = await harness.hooks.emitAfterUserMessage(session, "tab or spaces?");
		expect(first).toHaveLength(1);
		expect(messageText(first[0]!)).toContain(F1);

		harness.manager.appendCustomMessageEntry(MEMORY_RETRIEVAL_CUSTOM_TYPE, messageText(first[0]!), true);
		// 第二轮前写入一条新事实：默认 interval=1，这条消息要能把它检索出来。
		const newId = seedFact(harness.store, F3);
		const second = await harness.hooks.emitAfterUserMessage(session, "how do we write commits?");
		expect(second).toHaveLength(1);
		const text = messageText(second[0]!);
		expect(text).toContain(newId);
		expect(text).not.toContain(F1);
	});

	it("allows recall again after compaction removes a memory from the current context", async () => {
		const harness = createHarness({ complete: chooseCandidates });
		const id = seedFact(harness.store, F1);
		harness.service.start();
		const session = harness.session as unknown as AgentSession;

		const first = await harness.hooks.emitAfterUserMessage(session, "Which indentation do we use?");
		expect(first).toHaveLength(1);
		harness.manager.appendCustomMessageEntry(MEMORY_RETRIEVAL_CUSTOM_TYPE, messageText(first[0]!), true);
		const kept = harness.manager.appendMessage({ role: "user", content: "New topic", timestamp: Date.now() });
		harness.manager.appendCompaction("We discussed repository conventions.", kept, 100);

		const second = await harness.hooks.emitAfterUserMessage(session, "Remind me which indentation we use");
		expect(second).toHaveLength(1);
		expect(messageText(second[0]!)).toContain(id);
	});

	it("waits retrievalInterval messages and combines them into one query", async () => {
		const prompts: string[] = [];
		const harness = createHarness({
			settings: { facts: { retrievalInterval: 3 } },
			complete: async (input) => {
				prompts.push(input.userPrompt);
				return chooseCandidates(input);
			},
		});
		for (const seed of SEEDS) seedFact(harness.store, seed);
		harness.service.start();
		const session = harness.session as unknown as AgentSession;

		expect(await harness.hooks.emitAfterUserMessage(session, "first question about builds")).toEqual([]);
		expect(await harness.hooks.emitAfterUserMessage(session, "second question about logs")).toEqual([]);
		expect(prompts).toHaveLength(0);

		const messages = await harness.hooks.emitAfterUserMessage(session, "third question about caches");
		expect(messages).toHaveLength(1);
		expect(prompts).toHaveLength(1);
		const prompt = prompts[0]!;
		expect(prompt).toContain("first question about builds");
		expect(prompt).toContain("second question about logs");
		expect(prompt).toContain("third question about caches");
		expect(prompt.indexOf("first question")).toBeLessThan(prompt.indexOf("third question"));

		// 合并后的计数已清零：下一条消息重新从 0 开始累积。
		expect(await harness.hooks.emitAfterUserMessage(session, "fourth question")).toEqual([]);
	});

	it("excludes injected ids from candidates while retaining their conversation context", async () => {
		const prompts: string[] = [];
		const harness = createHarness({
			complete: async (input) => {
				prompts.push(input.userPrompt);
				return chooseCandidates(input);
			},
		});
		for (const seed of [...SEEDS, "Nightly backups keep thirty days", "Staging uses the same schema"]) {
			seedFact(harness.store, seed);
		}
		harness.service.start();
		const session = harness.session as unknown as AgentSession;

		const first = await harness.hooks.emitAfterUserMessage(session, "how should builds run?");
		expect(first).toHaveLength(1);
		const injectedIds = [...messageText(first[0]!).matchAll(/^- \[(fact_[^\]]+)\]/gm)].map((match) => match[1]!);
		expect(injectedIds).toHaveLength(2);

		harness.manager.appendCustomMessageEntry(MEMORY_RETRIEVAL_CUSTOM_TYPE, messageText(first[0]!), true);
		const second = await harness.hooks.emitAfterUserMessage(session, "what about alerts?");
		expect(second).toHaveLength(1);
		expect(prompts).toHaveLength(2);
		const prompt = JSON.parse(prompts[1]!) as { conversation: string; candidates: Array<{ id: string }> };
		for (const id of injectedIds) {
			expect(prompt.conversation).toContain(id);
			expect(prompt.candidates.map((candidate) => candidate.id)).not.toContain(id);
		}
	});
});

it("defers timeline consolidation through checkpoints, idle, compaction and shutdown", async () => {
	const complete = vi.fn(async () => '{"facts":[]}');
	const h = createHarness({
		rotationOnly: true,
		complete,
		settings: { extraction: { checkpointTurns: 1, idleMinutes: 1 } },
	});
	h.service.start();
	appendUser(h.manager, F1);
	appendAssistant(h.manager, "Ok");
	for (const event of ["turn_end", "agent_idle", "session_idle_timeout", "before_compaction", "session_end"] as const)
		await emit(h.hooks, event, h.session);
	expect(complete).not.toHaveBeenCalled();
	expect(markerCount(h.manager)).toBe(0);
});

it("keeps complete turns across long archived conversations", () => {
	const manager = SessionManager.inMemory();
	for (const text of [F1, F2, F3]) {
		appendUser(manager, text.repeat(300));
		appendAssistant(manager, "ok");
	}
	expect([...rotationPrefixes(manager.getBranch(), 16000)].map((branch) => branch.length)).toEqual([2, 4, 6]);
});
