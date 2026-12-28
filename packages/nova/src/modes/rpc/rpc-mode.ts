import { listAgentTools } from "../../core/agent-tool-catalog.ts";
import { readDailyContext, refreshDailyContext } from "../../core/daily-context.ts";
import { markRotation, resumeRotations } from "../../core/memory/rotation-memory.ts";
import { listInstalledAgentSkills } from "../../core/persistent-agent-skills.ts";
import { needsRotation, PersonalHistory } from "../../core/personal-history.ts";
/**
 * RPC mode: Headless operation with JSON stdin/stdout protocol.
 *
 * Used for embedding the agent in other applications.
 * Receives commands as JSON on stdin, outputs events and responses as JSON on stdout.
 *
 * Protocol:
 * - Commands: JSON objects with `type` field, optional `id` for correlation
 * - Responses: JSON objects with `type: "response"`, `command`, `success`, and optional `data`/`error`
 * - Events: AgentSessionEvent objects streamed as they occur
 * - Extension UI: Extension UI requests are emitted, client responds with extension_ui_response
 */

import * as crypto from "node:crypto";
import type { PromptOptions } from "../../core/agent-session.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import type {
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	WorkingIndicatorOptions,
} from "../../core/extensions/index.ts";
import { isFactApplicability } from "../../core/memory/fact-schema.ts";
import { type MemoryChangedEvent, onMemoryChanged } from "../../core/memory/memory-events.ts";
import {
	getMemoryFacts,
	getMemorySuggestions,
	isMemoryFactAction,
	isMemorySuggestionResolution,
	resolveMemorySuggestion,
	updateMemoryFact,
} from "../../core/memory/memory-rpc.ts";
import { MEMORY_RETRIEVAL_CUSTOM_TYPE } from "../../core/memory/memory-service.ts";
import { isSuggestionStatus } from "../../core/memory/suggestion-store.ts";
import {
	flushRawStdout,
	takeOverStdout,
	waitForRawStdoutBackpressure,
	writeRawStdout,
} from "../../core/output-guard.ts";
import { loadPersistentAgent } from "../../core/persistent-agent.ts";
import { runWithHubAgentContext, sealHubTaskBatch } from "../../core/tools/hub.ts";
import { killTrackedDetachedChildren } from "../../utils/shell.ts";
import { type Theme, theme } from "../interactive/theme/theme.ts";
import { AgentLifecycle } from "./agent-lifecycle.ts";
import { formatFileReferenceContext, resolveFileReferences } from "./file-references.ts";
import { attachJsonlLineReader, serializeJsonLine } from "./jsonl.ts";
import type {
	RpcCommand,
	RpcContextSnapshot,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcResponse,
	RpcSessionState,
	RpcSlashCommand,
} from "./rpc-types.ts";

// Re-export types for consumers
export type {
	RpcCommand,
	RpcContextSnapshot,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcResponse,
	RpcSessionState,
} from "./rpc-types.ts";

/**
 * Run in RPC mode.
 * Listens for JSON commands on stdin, outputs events and responses on stdout.
 */
export async function runRpcMode(runtimeHost: AgentSessionRuntime): Promise<never> {
	takeOverStdout();
	let session = runtimeHost.session;
	let unsubscribe: (() => void) | undefined;
	let unsubscribeBackpressure: (() => void) | undefined;
	const runtimes = new Map<string, AgentSessionRuntime>([["default", runtimeHost]]);
	const runtimeDepths = new Map<string, number>([
		["default", Number.parseInt(process.env.NOVA_ASK_DEPTH ?? "0", 10) || 0],
	]);
	const runtimeUnsubscribers = new Map<string, () => void>();
	const runtimeParents = new Map<string, string | undefined>([["default", undefined]]);
	const runtimeRoots = new Map<string, string>([["default", "default"]]);
	const activeBatchIds = new Map<string, string>();
	const lifecycles = new Map<string, AgentLifecycle>();
	const lastPrompts = new Map<string, { message: string; images?: import("@dongzijie1/pi-ai").ImageContent[] }>();
	const taskTokenBaselines = new Map<
		string,
		ReturnType<AgentSessionRuntime["session"]["getSessionStats"]>["tokens"]
	>();
	const defaultLifecycle = new AgentLifecycle("default");
	defaultLifecycle.ready();
	lifecycles.set("default", defaultLifecycle);

	const output = (obj: RpcResponse | RpcExtensionUIRequest | object, agentId?: string) => {
		writeRawStdout(serializeJsonLine(agentId ? { ...obj, agentId } : obj));
	};

	const success = <T extends RpcCommand["type"]>(
		id: string | undefined,
		command: T,
		data?: object | null,
	): RpcResponse => {
		if (data === undefined) {
			return { id, type: "response", command, success: true } as RpcResponse;
		}
		return { id, type: "response", command, success: true, data } as RpcResponse;
	};

	const error = (id: string | undefined, command: string, message: string): RpcResponse => {
		return { id, type: "response", command, success: false, error: message };
	};

	// 记忆变更通知：抽取与评审会连续写文件，100ms 窗口内的多次通知合并成一条，
	// 保留窗口内最后一次的原因，避免刷爆客户端。进程退出时退订并清掉未发出的通知。
	const MEMORY_CHANGED_DEBOUNCE_MS = 100;
	let memoryChangedTimer: ReturnType<typeof setTimeout> | undefined;
	let pendingMemoryChangedReason: MemoryChangedEvent["reason"] | undefined;
	const unsubscribeMemoryChanged = onMemoryChanged((event) => {
		pendingMemoryChangedReason = event.reason;
		if (memoryChangedTimer !== undefined) return;
		memoryChangedTimer = setTimeout(() => {
			memoryChangedTimer = undefined;
			const reason = pendingMemoryChangedReason;
			pendingMemoryChangedReason = undefined;
			if (reason === undefined) return;
			const memoryChanged: MemoryChangedEvent = { type: "memory_changed", reason };
			output(memoryChanged);
		}, MEMORY_CHANGED_DEBOUNCE_MS);
	});

	// Pending extension UI requests waiting for response
	const pendingExtensionRequests = new Map<
		string,
		{ resolve: (value: any) => void; reject: (error: Error) => void }
	>();

	// Shutdown request flag
	let shutdownRequested = false;
	let shuttingDown = false;
	const signalCleanupHandlers: Array<() => void> = [];

	/** Helper for dialog methods with signal/timeout support */
	function createDialogPromise<T>(
		agentId: string | undefined,
		opts: ExtensionUIDialogOptions | undefined,
		defaultValue: T,
		request: Record<string, unknown>,
		parseResponse: (response: RpcExtensionUIResponse) => T,
	): Promise<T> {
		if (opts?.signal?.aborted) return Promise.resolve(defaultValue);

		const id = crypto.randomUUID();
		return new Promise((resolve, reject) => {
			let timeoutId: ReturnType<typeof setTimeout> | undefined;

			const cleanup = () => {
				if (timeoutId) clearTimeout(timeoutId);
				opts?.signal?.removeEventListener("abort", onAbort);
				pendingExtensionRequests.delete(id);
			};

			const onAbort = () => {
				cleanup();
				output({ type: "extension_ui_cancel", id }, agentId);
				resolve(defaultValue);
			};
			opts?.signal?.addEventListener("abort", onAbort, { once: true });

			if (opts?.timeout) {
				timeoutId = setTimeout(() => {
					cleanup();
					output({ type: "extension_ui_cancel", id }, agentId);
					resolve(defaultValue);
				}, opts.timeout);
			}

			pendingExtensionRequests.set(id, {
				resolve: (response: RpcExtensionUIResponse) => {
					cleanup();
					resolve(parseResponse(response));
				},
				reject,
			});
			output({ type: "extension_ui_request", id, ...request } as RpcExtensionUIRequest, agentId);
		});
	}

	/**
	 * Create an extension UI context that uses the RPC protocol.
	 */
	const createExtensionUIContext = (agentId?: string): ExtensionUIContext => ({
		select: (title, options, opts) =>
			createDialogPromise(
				agentId,
				opts,
				undefined,
				{ method: "select", title, options, timeout: opts?.timeout },
				(r) => ("cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined),
			),

		confirm: (title, message, opts) =>
			createDialogPromise(
				agentId,
				opts,
				false,
				{ method: "confirm", title, message, timeout: opts?.timeout, variant: opts?.variant },
				(r) => ("cancelled" in r && r.cancelled ? false : "confirmed" in r ? r.confirmed : false),
			),

		input: (title, placeholder, opts) =>
			createDialogPromise(
				agentId,
				opts,
				undefined,
				{ method: "input", title, placeholder, timeout: opts?.timeout },
				(r) => ("cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined),
			),

		notify(message: string, type?: "info" | "warning" | "error"): void {
			// Fire and forget - no response needed
			output(
				{
					type: "extension_ui_request",
					id: crypto.randomUUID(),
					method: "notify",
					message,
					notifyType: type,
				} as RpcExtensionUIRequest,
				agentId,
			);
		},

		onTerminalInput(): () => void {
			// Raw terminal input not supported in RPC mode
			return () => {};
		},

		setStatus(key: string, text: string | undefined): void {
			// Fire and forget - no response needed
			output(
				{
					type: "extension_ui_request",
					id: crypto.randomUUID(),
					method: "setStatus",
					statusKey: key,
					statusText: text,
				} as RpcExtensionUIRequest,
				agentId,
			);
		},

		setWorkingMessage(_message?: string): void {
			// Working message not supported in RPC mode - requires TUI loader access
		},

		setWorkingVisible(_visible: boolean): void {
			// Working visibility not supported in RPC mode - requires TUI loader access
		},

		setWorkingIndicator(_options?: WorkingIndicatorOptions): void {
			// Working indicator customization not supported in RPC mode - requires TUI loader access
		},

		setHiddenThinkingLabel(_label?: string): void {
			// Hidden thinking label not supported in RPC mode - requires TUI message rendering access
		},

		setWidget(key: string, content: unknown, options?: ExtensionWidgetOptions): void {
			// Only support string arrays in RPC mode - factory functions are ignored
			if (content === undefined || Array.isArray(content)) {
				output(
					{
						type: "extension_ui_request",
						id: crypto.randomUUID(),
						method: "setWidget",
						widgetKey: key,
						widgetLines: content as string[] | undefined,
						widgetPlacement: options?.placement,
					} as RpcExtensionUIRequest,
					agentId,
				);
			}
			// Component factories are not supported in RPC mode - would need TUI access
		},

		setFooter(_factory: unknown): void {
			// Custom footer not supported in RPC mode - requires TUI access
		},

		setHeader(_factory: unknown): void {
			// Custom header not supported in RPC mode - requires TUI access
		},

		setTitle(title: string): void {
			// Fire and forget - host can implement terminal title control
			output(
				{
					type: "extension_ui_request",
					id: crypto.randomUUID(),
					method: "setTitle",
					title,
				} as RpcExtensionUIRequest,
				agentId,
			);
		},

		async custom() {
			// Custom UI not supported in RPC mode
			return undefined as never;
		},

		pasteToEditor(text: string): void {
			// Paste handling not supported in RPC mode - falls back to setEditorText
			this.setEditorText(text);
		},

		setEditorText(text: string): void {
			// Fire and forget - host can implement editor control
			output(
				{
					type: "extension_ui_request",
					id: crypto.randomUUID(),
					method: "set_editor_text",
					text,
				} as RpcExtensionUIRequest,
				agentId,
			);
		},

		getEditorText(): string {
			// Synchronous method can't wait for RPC response
			// Host should track editor state locally if needed
			return "";
		},

		async editor(title: string, prefill?: string): Promise<string | undefined> {
			const id = crypto.randomUUID();
			return new Promise((resolve, reject) => {
				pendingExtensionRequests.set(id, {
					resolve: (response: RpcExtensionUIResponse) => {
						if ("cancelled" in response && response.cancelled) {
							resolve(undefined);
						} else if ("value" in response) {
							resolve(response.value);
						} else {
							resolve(undefined);
						}
					},
					reject,
				});
				output(
					{ type: "extension_ui_request", id, method: "editor", title, prefill } as RpcExtensionUIRequest,
					agentId,
				);
			});
		},

		addAutocompleteProvider(): void {
			// Autocomplete provider composition is not supported in RPC mode
		},

		setEditorComponent(): void {
			// Custom editor components not supported in RPC mode
		},

		getEditorComponent() {
			// Custom editor components not supported in RPC mode
			return undefined;
		},

		get theme() {
			return theme;
		},

		getAllThemes() {
			return [];
		},

		getTheme(_name: string) {
			return undefined;
		},

		setTheme(_theme: string | Theme) {
			// Theme switching not supported in RPC mode
			return { success: false, error: "Theme switching not supported in RPC mode" };
		},

		getToolsExpanded() {
			// Tool expansion not supported in RPC mode - no TUI
			return false;
		},

		setToolsExpanded(_expanded: boolean) {
			// Tool expansion not supported in RPC mode - no TUI
		},
	});

	runtimeHost.setRebindSession(async () => {
		await rebindSession();
	});

	const rebindSession = async (): Promise<void> => {
		session = runtimeHost.session;
		session.setRpcPermissionBridgeEnabled(true);
		await session.bindExtensions({
			uiContext: createExtensionUIContext(),
			mode: "rpc",
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: async (options) => runtimeHost.newSession(options),
				fork: async (entryId, forkOptions) => {
					const result = await runtimeHost.fork(entryId, forkOptions);
					return { cancelled: result.cancelled };
				},
				navigateTree: async (targetId, options) => {
					const result = await session.navigateTree(targetId, {
						summarize: options?.summarize,
						customInstructions: options?.customInstructions,
						replaceInstructions: options?.replaceInstructions,
						label: options?.label,
					});
					return { cancelled: result.cancelled };
				},
				switchSession: async (sessionPath, options) => {
					return runtimeHost.switchSession(sessionPath, options);
				},
				reload: async () => {
					await session.reload();
				},
			},
			shutdownHandler: () => {
				shutdownRequested = true;
			},
			onError: (err) => {
				output({ type: "extension_error", extensionPath: err.extensionPath, event: err.event, error: err.error });
			},
		});

		unsubscribe?.();
		unsubscribeBackpressure?.();
		unsubscribe = session.subscribe((event) => {
			output(event);
			if (event.type === "agent_start") lifecycles.get("default")?.start();
			if (event.type === "agent_settled") {
				const lifecycle = lifecycles.get("default");
				if (lifecycle && !lifecycle.isTerminal()) {
					if (session.state.errorMessage) lifecycle.fail(session.state.errorMessage);
					else {
						const current = session.getSessionStats().tokens;
						const baseline = taskTokenBaselines.get("default");
						lifecycle.complete(
							baseline
								? {
										input: current.input - baseline.input,
										output: current.output - baseline.output,
										cacheRead: current.cacheRead - baseline.cacheRead,
										cacheWrite: current.cacheWrite - baseline.cacheWrite,
									}
								: current,
						);
					}
				}
				const batchId = activeBatchIds.get("default");
				if (batchId) {
					activeBatchIds.delete("default");
					void sealHubTaskBatch(batchId, "default").catch((cause) => {
						process.stderr.write(
							`Failed to seal Agent task batch: ${cause instanceof Error ? cause.message : String(cause)}\n`,
						);
					});
				}
				void checkShutdownRequested();
			}
		});
		unsubscribeBackpressure = session.agent.subscribe(async () => {
			await waitForRawStdoutBackpressure();
		});
	};

	const registerSignalHandlers = (): void => {
		const signals: NodeJS.Signals[] = ["SIGTERM"];
		if (process.platform !== "win32") {
			signals.push("SIGHUP");
		}

		for (const signal of signals) {
			const handler = () => {
				killTrackedDetachedChildren();
				void shutdown(signal === "SIGHUP" ? 129 : 143, signal);
			};
			process.on(signal, handler);
			signalCleanupHandlers.push(() => process.off(signal, handler));
		}
	};

	await rebindSession();
	registerSignalHandlers();

	const personalAgentId = "agent-nova-personal";
	let timeline: PersonalHistory | undefined;
	const botHistories = new Map<string, PersonalHistory>();
	const rotations = new Map<string, Promise<void>>();
	const botProfiles = new Map<string, string>();
	async function rollover(id: string, current: AgentSessionRuntime, history: PersonalHistory, reloadOnly = false) {
		const pending = rotate(id, current, history, reloadOnly);
		rotations.set(id, pending);
		try {
			await pending;
		} finally {
			rotations.delete(id);
		}
	}
	async function rotate(
		agentId: string,
		previous: AgentSessionRuntime,
		history: PersonalHistory,
		reloadOnly: boolean,
	) {
		const old = previous.session;
		const next = reloadOnly ? undefined : history.prepare(old.sessionManager);
		if (next && old.model && old.model.id !== "unknown") next.appendModelChange(old.model.provider, old.model.id);
		next?.appendThinkingLevelChange(old.thinkingLevel);
		const replacement = await runtimeHost.createSibling({
			cwd: previous.cwd,
			sessionPath: next?.getSessionFile() ?? history.current,
			personalAssistant: !history.botId,
			persistentAgentId: history.botId,
			excludeTools: history.botId ? undefined : ["write", "edit", "bash"],
		});
		const detach = runtimeUnsubscribers.get(agentId);
		try {
			replacement.session.personalTimeline = true;
			replacement.session.setToolPermissionMode(old.getToolPermissionMode());
			await bindSiblingRuntime(agentId, replacement);
			if (next) {
				markRotation(history.current, old);
				history.publish(next);
			}
		} catch (err) {
			if (runtimeUnsubscribers.get(agentId) !== detach) runtimeUnsubscribers.get(agentId)?.();
			if (detach) runtimeUnsubscribers.set(agentId, detach);
			await replacement.dispose();
			throw err;
		}
		runtimes.set(agentId, replacement);
		detach?.();
		await previous.dispose().catch((err) => process.stderr.write(String(err)));
		if (next) resumeRotations(history, replacement.session, replacement.services.agentDir);
	}

	const bindSiblingRuntime = async (agentId: string, sibling: AgentSessionRuntime): Promise<void> => {
		let siblingSession = sibling.session;
		let unsubscribeEvents: (() => void) | undefined;
		let unsubscribePressure: (() => void) | undefined;
		const bind = async () => {
			siblingSession = sibling.session;
			siblingSession.setRpcPermissionBridgeEnabled(true);
			await siblingSession.bindExtensions({
				uiContext: createExtensionUIContext(agentId),
				mode: "rpc",
				commandContextActions: {
					waitForIdle: () => siblingSession.waitForIdle(),
					newSession: async (options) =>
						agentId === personalAgentId || botHistories.has(agentId)
							? { cancelled: true }
							: sibling.newSession(options),
					fork: async (entryId, options) => {
						if (agentId === personalAgentId || botHistories.has(agentId)) return { cancelled: true };
						const result = await sibling.fork(entryId, options);
						return { cancelled: result.cancelled };
					},
					navigateTree: async (targetId, options) =>
						agentId === personalAgentId || botHistories.has(agentId)
							? { cancelled: true }
							: siblingSession.navigateTree(targetId, {
									summarize: options?.summarize,
									customInstructions: options?.customInstructions,
									replaceInstructions: options?.replaceInstructions,
									label: options?.label,
								}),
					switchSession: async (sessionPath, options) =>
						agentId === personalAgentId || botHistories.has(agentId)
							? { cancelled: true }
							: sibling.switchSession(sessionPath, options),
					reload: async () => siblingSession.reload(),
				},
				shutdownHandler: () => {},
				onError: (error) => output({ type: "extension_error", ...error }, agentId),
			});
			unsubscribeEvents?.();
			unsubscribePressure?.();
			unsubscribeEvents = siblingSession.subscribe((event) => {
				output(event, agentId);
				if (event.type === "agent_start") lifecycles.get(agentId)?.start();
				if (event.type === "agent_settled") {
					const lifecycle = lifecycles.get(agentId);
					if (lifecycle && !lifecycle.isTerminal()) {
						if (siblingSession.state.errorMessage) lifecycle.fail(siblingSession.state.errorMessage);
						else {
							const current = siblingSession.getSessionStats().tokens;
							const baseline = taskTokenBaselines.get(agentId);
							lifecycle.complete(
								baseline
									? {
											input: current.input - baseline.input,
											output: current.output - baseline.output,
											cacheRead: current.cacheRead - baseline.cacheRead,
											cacheWrite: current.cacheWrite - baseline.cacheWrite,
										}
									: current,
							);
						}
					}
					const batchId = activeBatchIds.get(agentId);
					if (batchId) {
						activeBatchIds.delete(agentId);
						void sealHubTaskBatch(batchId, agentId).catch((cause) => {
							process.stderr.write(
								`Failed to seal Agent task batch: ${cause instanceof Error ? cause.message : String(cause)}\n`,
							);
						});
					}
				}
			});
			unsubscribePressure = siblingSession.agent.subscribe(async () => waitForRawStdoutBackpressure());
		};
		sibling.setRebindSession(bind);
		await bind();
		runtimeUnsubscribers.set(agentId, () => {
			unsubscribeEvents?.();
			unsubscribePressure?.();
		});
	};

	// Handle a single command
	const handleCommand = async (command: RpcCommand): Promise<RpcResponse | undefined> => {
		const id = command.id;
		if ("agentId" in command && command.agentId && rotations.has(command.agentId))
			await rotations.get(command.agentId);

		if (command.type === "list_agent_tools") {
			return success(id, command.type, { tools: listAgentTools(runtimeHost.session) });
		}

		if (command.type === "list_installed_agent_skills") {
			return success(id, command.type, { skills: await listInstalledAgentSkills(runtimeHost.services.agentDir) });
		}

		if (command.type === "agent_create") {
			if (runtimes.has(command.agentId)) {
				return error(id, "agent_create", `Agent already exists: ${command.agentId}`);
			}
			const lifecycle = new AgentLifecycle(command.agentId);
			lifecycles.set(command.agentId, lifecycle);
			let sibling: AgentSessionRuntime;
			try {
				const contextSource = command.transientContextFromAgentId
					? runtimes.get(command.transientContextFromAgentId)
					: undefined;
				if (command.transientContextFromAgentId && !contextSource) {
					return error(
						id,
						"agent_create",
						`Context source Agent not found: ${command.transientContextFromAgentId}`,
					);
				}
				const personal = command.agentId === personalAgentId;
				const botId =
					command.persistentAgentId && command.agentId === `agent-bot-${command.persistentAgentId}`
						? command.persistentAgentId
						: undefined;
				if (botId && (command.sessionId !== `bot-${botId}` || contextSource)) throw Error("Invalid Bot session");
				const history =
					(personal || botId) && command.sessionPath ? new PersonalHistory(command.sessionPath, botId) : undefined;
				if (history) history.restore();
				sibling = await runtimeHost.createSibling({
					cwd: command.cwd,
					persistentAgentId:
						command.persistentAgentId ??
						(contextSource ? loadPersistentAgent(contextSource.services.agentDir)?.id : undefined),
					sessionId: command.sessionId,
					sessionPath: history?.current ?? command.sessionPath,
					parentSession: command.parentSession,
					inMemory: Boolean(contextSource),
					excludeTools: command.agentId === personalAgentId ? ["write", "edit", "bash"] : undefined,
					personalAssistant: command.agentId === personalAgentId,
				});
				if (command.agentId === personalAgentId) {
					if (
						command.sessionId !== "nova-personal" ||
						(!history && sibling.session.sessionId !== command.sessionId)
					) {
						throw new Error("The personal journal has an unexpected identity");
					}
					sibling.session.personalTimeline = true;
					sibling.session.sessionManager.ensureJournalExists();
					timeline = history ?? new PersonalHistory(sibling.session.sessionFile!);
					if (sibling.session.sessionManager.getSessionName() !== "Nova") sibling.session.setSessionName("Nova");
				}

				if (botId) {
					sibling.session.personalTimeline = true;
					sibling.session.sessionManager.ensureJournalExists();
					botProfiles.set(command.agentId, JSON.stringify(loadPersistentAgent(sibling.services.agentDir)));
					botHistories.set(command.agentId, history ?? new PersonalHistory(sibling.session.sessionFile!, botId));
				}
				if (contextSource) {
					// A side question must see exactly the live model context. Do not flatten
					// it into text or persist a disposable clone to the session catalog.
					sibling.session.cloneLiveContextFrom(contextSource.session);
				}
			} catch (cause) {
				lifecycle.fail(cause instanceof Error ? cause.message : String(cause));
				throw cause;
			}
			runtimes.set(command.agentId, sibling);
			runtimeParents.set(command.agentId, command.parentAgentId);
			runtimeRoots.set(
				command.agentId,
				command.rootAgentId ??
					(command.parentAgentId
						? (runtimeRoots.get(command.parentAgentId) ?? command.parentAgentId)
						: command.agentId),
			);
			runtimeDepths.set(command.agentId, command.depth ?? 0);
			await bindSiblingRuntime(command.agentId, sibling);
			const journal = command.agentId === personalAgentId ? timeline : botHistories.get(command.agentId);
			if (journal) resumeRotations(journal, sibling.session, sibling.services.agentDir);
			if (command.noTools) {
				// Side-question sessions must answer from context only; strip
				// every active tool after extension binding so nothing can run.
				sibling.session.setActiveToolsByName([]);
			}
			lifecycle.ready();
			return success(id, "agent_create", {
				agentId: command.agentId,
				personalTimeline: command.agentId === personalAgentId ? true : undefined,
				persistentAgentId: loadPersistentAgent(sibling.services.agentDir)?.id,
				sessionId:
					command.agentId === personalAgentId
						? "nova-personal"
						: (botHistories.get(command.agentId)?.rootId ?? sibling.session.sessionId),
				sessionFile:
					command.agentId === personalAgentId
						? timeline?.anchor
						: (botHistories.get(command.agentId)?.anchor ?? sibling.session.sessionFile),
			});
		}

		if (command.type === "agent_stop" || command.type === "agent_cancel" || command.type === "agent_force_stop") {
			if (command.agentId === "default") {
				return error(id, command.type, "The default agent cannot be removed while the host is running");
			}
			const target = runtimes.get(command.agentId);
			if (!target) return error(id, command.type, `Agent not found: ${command.agentId}`);
			const reason = command.reason ?? (command.type === "agent_stop" ? "stopped by host" : "cancelled by user");
			if (command.type === "agent_force_stop" && command.timedOut) lifecycles.get(command.agentId)?.timeout(reason);
			else lifecycles.get(command.agentId)?.stop(reason);
			await target.session.abort();
			if (command.type === "agent_cancel") return success(id, command.type);
			await target.dispose();
			runtimeUnsubscribers.get(command.agentId)?.();
			runtimeUnsubscribers.delete(command.agentId);
			runtimes.delete(command.agentId);
			botHistories.delete(command.agentId);
			botProfiles.delete(command.agentId);
			runtimeDepths.delete(command.agentId);
			runtimeParents.delete(command.agentId);
			runtimeRoots.delete(command.agentId);
			if (command.agentId.startsWith("temporary-")) lifecycles.delete(command.agentId);
			return success(id, command.type);
		}

		if (command.type === "agent_archive") {
			const lifecycle = lifecycles.get(command.agentId);
			if (!lifecycle) return error(id, command.type, `Agent not found: ${command.agentId}`);
			lifecycle.archive();
			return success(id, command.type, { lifecycle: lifecycle.value });
		}

		if (command.type === "agent_retry") {
			const lifecycle = lifecycles.get(command.agentId);
			const target = runtimes.get(command.agentId);
			if (!lifecycle || !target) return error(id, command.type, `Agent not found: ${command.agentId}`);
			if (!lifecycle.isTerminal())
				return error(id, command.type, `Agent is not in a terminal state: ${command.agentId}`);
			const previous = lastPrompts.get(command.agentId);
			const message = command.message ?? previous?.message;
			if (!message) return error(id, command.type, `No previous task to retry: ${command.agentId}`);
			lifecycle.retry();
			taskTokenBaselines.set(command.agentId, target.session.getSessionStats().tokens);
			void target.session.prompt(message, { images: previous?.images, source: "rpc" }).catch((cause) => {
				lifecycle.fail(cause instanceof Error ? cause.message : String(cause));
			});
			return success(id, command.type, { lifecycle: lifecycle.value });
		}

		if (command.type === "agent_list") {
			return success(id, "agent_list", {
				agents: Array.from(lifecycles)
					.filter(([, lifecycle]) => command.includeArchived || !lifecycle.value.archived)
					.filter(([, lifecycle]) => !command.status || lifecycle.value.taskStatus === command.status)
					.filter(([agentId]) => !command.projectCwd || runtimes.get(agentId)?.cwd === command.projectCwd)
					.filter(([agentId]) => !command.rootAgentId || runtimeRoots.get(agentId) === command.rootAgentId)
					.map(([agentId, lifecycle]) => {
						const runtime = runtimes.get(agentId);
						return {
							agentId,
							sessionId: runtime?.session.sessionId,
							cwd: runtime?.cwd,
							isStreaming: runtime?.session.isStreaming ?? false,
							parentAgentId: runtimeParents.get(agentId),
							rootAgentId: runtimeRoots.get(agentId) ?? agentId,
							lifecycle: lifecycle.value,
						};
					}),
			});
		}

		const targetAgentId = command.agentId ?? "default";
		const current = runtimes.get(targetAgentId);
		const botHistory = botHistories.get(targetAgentId);
		const history = targetAgentId === personalAgentId ? timeline : botHistory;
		if (history && command.type === "new_session") {
			if (!current?.session.isIdle) return error(id, command.type, "当前会话正在执行任务");
			await rollover(targetAgentId, current, history);
			return success(id, "new_session", { cancelled: false });
		}
		if (
			history &&
			current?.session.isIdle &&
			(command.type === "prompt" ||
				(command.type === "append_custom_message" &&
					(command.customType === "agent_task_result" || command.customType === "agent_task_batch_completed")))
		) {
			const session = current.session;
			const usage = session.getContextUsage();
			const replies = session.messages.filter(
				(m) => m.role === "assistant" && m.content.some((b) => b.type === "text" && b.text.trim()),
			).length;
			const profile = botHistory ? loadPersistentAgent(current.services.agentDir) : undefined;
			const limit = profile?.rotationTokens;
			if (needsRotation(botHistory ? 0 : replies, usage?.tokens ?? 0, usage?.contextWindow ?? 0, limit)) {
				await rollover(targetAgentId, current, history);
			} else if (profile && botProfiles.get(targetAgentId) !== JSON.stringify(profile)) {
				await rollover(targetAgentId, current, history, true);
			}
			if (profile) botProfiles.set(targetAgentId, JSON.stringify(profile));
		}
		const targetRuntime = runtimes.get(targetAgentId);
		if (!targetRuntime) return error(id, command.type, `Agent not found: ${targetAgentId}`);
		const session = targetRuntime.session;

		if (
			(targetAgentId === personalAgentId || botHistory) &&
			(command.type === "new_session" ||
				command.type === "switch_session" ||
				command.type === "fork" ||
				command.type === "clone")
		) {
			return error(id, command.type, "The personal timeline cannot be replaced or branched");
		}

		switch (command.type) {
			// =================================================================
			// Prompting
			// =================================================================

			case "prompt": {
				if (targetAgentId === personalAgentId && timeline && !session.isStreaming) {
					refreshDailyContext(targetRuntime.services.agentDir);
					session.refreshSystemPrompt();
					const activity = timeline.activity(session.sessionManager);
					session.agent.state.messages = [
						...session.messages.filter((m) => m.role !== "custom" || m.customType !== "nova.personal_activity"),
						{
							role: "custom",
							customType: "nova.personal_activity",
							content: activity,
							display: false,
							timestamp: Date.now(),
						},
					];
				}
				const lifecycle = lifecycles.get(targetAgentId)!;
				const batchId = crypto.randomUUID();
				const referencedPaths = await resolveFileReferences(targetRuntime.cwd, command.fileReferences ?? []);

				// Short-circuit: if the user attaches or references an image but the
				// current model can't see images, reply with a fixed message instead of
				// sending the prompt (which would silently omit the image and confuse
				// weaker models into running nonsense commands).
				const hasImageReference = referencedPaths.some((p) => /\.(png|jpe?g|gif|webp|bmp)$/i.test(p));
				const hasImageContent = (command.images?.length ?? 0) > 0;
				const currentModel = targetRuntime.session.model;
				const modelSupportsImages = !currentModel || currentModel.input.includes("image");
				if ((hasImageReference || hasImageContent) && !modelSupportsImages) {
					const fixedText =
						"当前模型不支持图片输入，请切换到支持多模态的模型（如 Anthropic Claude 系列或 mimo-v2.5）后再试。";
					await targetRuntime.session.injectAssistantMessage(fixedText);
					return success(id, "prompt", { handled: "non_vision_image" });
				}

				const contextMessages: NonNullable<PromptOptions["contextMessages"]> = [];
				if (referencedPaths.length > 0) {
					contextMessages.push({
						customType: "file_references",
						content: formatFileReferenceContext(referencedPaths),
						display: false,
						details: { paths: referencedPaths },
					});
				}
				if (command.collaborationContext) {
					const collaboration = command.collaborationContext;
					contextMessages.push({
						customType: "agent_collaboration_context",
						content: `Agent collaboration request metadata:\n- request_id: ${collaboration.requestId}\n- request_depth: ${collaboration.requestDepth}\n- visited_agent_ids: ${collaboration.visitedAgentIds.join(", ")}`,
						display: false,
						details: collaboration,
					});
				}
				if ((command.backgroundAgentIds?.length ?? 0) > 0) {
					contextMessages.push({
						customType: "background_agent_work",
						content: `Background Agent marker for this user turn:\n- running_agent_ids: ${command.backgroundAgentIds?.join(", ")}\n- Continue the conversation while these Agents are running.\n- Do not wait for or poll their results. Look up a task when needed to answer the user or route an explicit follow-up.\n- Completed results will be delivered automatically.`,
						display: false,
						details: { agentIds: command.backgroundAgentIds },
					});
				}
				// Start prompt handling immediately, but emit the authoritative response only after
				// prompt preflight succeeds. Queued and immediately handled prompts also count as success.
				let preflightSucceeded = false;
				let startedRun = false;
				void runWithHubAgentContext(
					{
						agentId: targetAgentId,
						depth: runtimeDepths.get(targetAgentId) ?? 0,
						cwd: session.sessionManager.getCwd(),
						batchId,
						requestId: command.collaborationContext?.requestId,
						requestDepth: command.collaborationContext?.requestDepth,
						visitedAgentIds: command.collaborationContext?.visitedAgentIds,
					},
					() =>
						session.prompt(command.message, {
							images: command.images,
							contextMessages: contextMessages.length > 0 ? contextMessages : undefined,
							streamingBehavior: command.streamingBehavior,
							source: "rpc",
							preflightResult: (didSucceed, startsRun) => {
								if (didSucceed) {
									if (startsRun) {
										startedRun = true;
										lifecycle.queue();
										taskTokenBaselines.set(targetAgentId, session.getSessionStats().tokens);
										lastPrompts.set(targetAgentId, { message: command.message, images: command.images });
										activeBatchIds.set(targetAgentId, batchId);
										lifecycle.start();
									}
									preflightSucceeded = true;
									output(success(id, "prompt"), command.agentId);
								}
							},
						}),
				).catch((e) => {
					if (startedRun || !session.isStreaming) lifecycle.fail(e instanceof Error ? e.message : String(e));
					if (!preflightSucceeded) {
						output(error(id, "prompt", e.message), command.agentId);
					}
				});
				return undefined;
			}

			case "steer": {
				if (command.requireRunning && !session.isStreaming) {
					return error(id, "steer", "Worker is no longer running");
				}
				await session.steer(command.message, command.images);
				return success(id, "steer");
			}

			case "follow_up": {
				await session.followUp(command.message, command.images);
				return success(id, "follow_up");
			}

			case "summarize_task_result": {
				const text = await session.summarizeTaskResult(command.task, command.finalText);
				return success(id, "summarize_task_result", { text });
			}

			case "append_custom_message": {
				if (command.customType === "nova_studio.attention") {
					if (targetAgentId !== personalAgentId || typeof command.content !== "string") {
						return error(id, "append_custom_message", "Invalid personal timeline note");
					}
					const details = command.details as { taskId?: unknown } | undefined;
					const key = details?.taskId;
					if (typeof key !== "string" || !key || !command.content.trim()) {
						return error(id, "append_custom_message", "Timeline notes require a key and content");
					}
					const manager = session.sessionManager;
					const exists =
						timeline?.hasPastDelivery(command.customType, key) ||
						manager
							.getBranch()
							.some(
								(entry) =>
									entry.type === "custom" &&
									entry.customType === command.customType &&
									(entry.data as { key?: unknown } | undefined)?.key === key,
							);
					if (!exists) manager.appendCustomEntry(command.customType, { key, content: command.content });
					return success(id, "append_custom_message", { appended: !exists });
				}

				const messageKey =
					command.details && typeof command.details === "object"
						? ((command.details as { taskId?: unknown; batchId?: unknown }).taskId ??
							(command.details as { batchId?: unknown }).batchId)
						: undefined;
				const alreadyPresent = Boolean(
					typeof messageKey === "string" &&
						((targetAgentId === personalAgentId && timeline?.hasPastDelivery(command.customType, messageKey)) ||
							session.messages.some((message) => {
								if (message.role !== "custom" || message.customType !== command.customType) return false;
								const details = message.details;
								if (!details || typeof details !== "object") return false;
								const existing =
									(details as { taskId?: unknown; batchId?: unknown }).taskId ??
									(details as { batchId?: unknown }).batchId;
								return existing === messageKey;
							})),
				);
				if (!alreadyPresent) {
					const send = () =>
						session.sendCustomMessage(
							{
								customType: command.customType,
								content: command.content,
								display: command.display ?? true,
								details: command.details,
							},
							session.isStreaming
								? { deliverAs: command.triggerTurn === false ? "nextTurn" : "followUp" }
								: { triggerTurn: command.triggerTurn ?? true },
						);
					let delivery: Promise<void>;
					if (command.triggerTurn !== false) {
						const batchId = crypto.randomUUID();
						activeBatchIds.set(targetAgentId, batchId);
						delivery = runWithHubAgentContext(
							{
								agentId: targetAgentId,
								depth: runtimeDepths.get(targetAgentId) ?? 0,
								cwd: session.sessionManager.getCwd(),
								batchId,
							},
							send,
						);
					} else {
						delivery = send();
					}
					void delivery.catch((cause) => {
						process.stderr.write(
							`Failed to deliver Agent task result: ${cause instanceof Error ? cause.message : String(cause)}\n`,
						);
					});
				}
				return success(id, "append_custom_message", { appended: !alreadyPresent });
			}

			case "abort": {
				await session.abort();
				return success(id, "abort");
			}

			case "new_session": {
				const options = command.parentSession ? { parentSession: command.parentSession } : undefined;
				const result = await targetRuntime.newSession(options);
				if (!result.cancelled && targetAgentId === "default") {
					await rebindSession();
				}
				return success(id, "new_session", result);
			}

			// =================================================================
			// State
			// =================================================================

			case "revert_file_change": {
				await session.revertFileChange({
					path: command.path,
					patches: command.patches,
					created: command.created,
				});
				return success(id, "revert_file_change");
			}

			case "get_state": {
				const state: RpcSessionState = {
					model: session.model,
					thinkingLevel: session.thinkingLevel,
					isStreaming: session.isStreaming,
					isCompacting: session.isCompacting,
					steeringMode: session.steeringMode,
					followUpMode: session.followUpMode,
					toolPermissionMode: session.getToolPermissionMode(),
					sessionFile: session.sessionFile,
					sessionId: session.sessionId,
					sessionName: session.sessionName,
					autoCompactionEnabled: session.autoCompactionEnabled,
					messageCount: session.messages.length,
					pendingMessageCount: session.pendingMessageCount,
				};
				return success(id, "get_state", state);
			}

			case "get_context_snapshot": {
				const activeToolNames = new Set(session.getActiveToolNames());
				if (command.refresh) {
					if (targetAgentId !== personalAgentId || session.isStreaming)
						return error(id, command.type, "请在个人助手空闲时刷新");
					refreshDailyContext(targetRuntime.services.agentDir, true);
					session.refreshSystemPrompt();
				}
				const snapshot: RpcContextSnapshot = {
					dailyUpdatedAt:
						targetAgentId === personalAgentId
							? readDailyContext(targetRuntime.services.agentDir)?.updatedAt
							: undefined,
					systemPrompt: session.contextSnapshotSystemPrompt,
					personalContext:
						targetAgentId === personalAgentId
							? [
									...(timeline
										? [{ kind: "nova.activity_preview", content: timeline.activity(session.sessionManager) }]
										: []),
									...session.messages.flatMap((m) =>
										m.role === "custom" &&
										typeof m.content === "string" &&
										[
											"nova.personal_activity",
											"nova.personal_bridge",
											"nova_studio.heartbeat_context",
										].includes(m.customType)
											? [{ kind: m.customType, content: m.content }]
											: [],
									),
								]
							: undefined,
					tools: session
						.getAllTools()
						.filter((tool) => activeToolNames.has(tool.name))
						.map((tool) => ({
							name: tool.name,
							description: tool.description,
							parameters: tool.parameters,
							sourceInfo: tool.sourceInfo,
						})),
					skills: session.resourceLoader.getSkills().skills.map((skill) => ({
						name: skill.name,
						description: skill.description,
						filePath: skill.filePath,
						disableModelInvocation: skill.disableModelInvocation,
						sourceInfo: skill.sourceInfo,
					})),
					contextFiles: session.resourceLoader.getAgentsFiles().agentsFiles,
				};
				return success(id, "get_context_snapshot", snapshot);
			}

			// =================================================================
			// Model
			// =================================================================

			case "set_model": {
				const findModel = async () => {
					const models = await session.modelRuntime.getAvailable();
					return models.find((m) => m.provider === command.provider && m.id === command.modelId);
				};
				let model = await findModel();
				if (!model) {
					// models.json may have gained the model while this agent was
					// running (the desktop app writes it directly), so re-read it
					// once before reporting the model as unknown.
					await session.modelRuntime.refresh({ allowNetwork: false });
					model = await findModel();
				}
				if (!model) {
					return error(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
				}
				await session.setModel(model);
				return success(id, "set_model", model);
			}

			case "cycle_model": {
				const result = await session.cycleModel();
				if (!result) {
					return success(id, "cycle_model", null);
				}
				return success(id, "cycle_model", result);
			}

			case "get_available_models": {
				const models = await session.modelRuntime.getAvailable();
				return success(id, "get_available_models", { models });
			}

			// =================================================================
			// Thinking
			// =================================================================

			case "set_thinking_level": {
				session.setThinkingLevel(command.level);
				return success(id, "set_thinking_level");
			}

			case "cycle_thinking_level": {
				const level = session.cycleThinkingLevel();
				if (!level) {
					return success(id, "cycle_thinking_level", null);
				}
				return success(id, "cycle_thinking_level", { level });
			}

			case "get_available_thinking_levels": {
				const levels = session.getAvailableThinkingLevels();
				return success(id, "get_available_thinking_levels", { levels });
			}

			// =================================================================
			// Queue Modes
			// =================================================================

			case "set_steering_mode": {
				session.setSteeringMode(command.mode);
				return success(id, "set_steering_mode");
			}

			case "set_follow_up_mode": {
				session.setFollowUpMode(command.mode);
				return success(id, "set_follow_up_mode");
			}

			// =================================================================
			// Tool Permissions
			// =================================================================

			case "get_tool_permission_mode": {
				return success(id, "get_tool_permission_mode", { mode: session.getToolPermissionMode() });
			}

			case "set_tool_permission_mode": {
				session.setToolPermissionMode(command.mode);
				return success(id, "set_tool_permission_mode");
			}

			case "respond_tool_permission": {
				const handled = session.respondToToolPermission(command.toolCallId, command.allowed);
				return success(id, "respond_tool_permission", { handled });
			}

			// =================================================================
			// Compaction
			// =================================================================

			case "compact": {
				const result = await session.compact(command.customInstructions);
				return success(id, "compact", result);
			}

			case "set_auto_compaction": {
				session.setAutoCompactionEnabled(command.enabled);
				return success(id, "set_auto_compaction");
			}

			// =================================================================
			// Retry
			// =================================================================

			case "set_auto_retry": {
				session.setAutoRetryEnabled(command.enabled);
				return success(id, "set_auto_retry");
			}

			case "abort_retry": {
				session.abortRetry();
				return success(id, "abort_retry");
			}

			// =================================================================
			// Bash
			// =================================================================

			case "bash": {
				const result = await session.executeBash(command.command, undefined, {
					excludeFromContext: command.excludeFromContext,
					id,
				});
				return success(id, "bash", result);
			}

			case "abort_bash": {
				session.abortBash();
				return success(id, "abort_bash");
			}

			// =================================================================
			// Session
			// =================================================================

			case "get_session_stats": {
				const stats = session.getSessionStats();
				return success(id, "get_session_stats", stats);
			}

			case "get_execution_traces": {
				const traces = session.getExecutionTraces({
					turnId: command.turnId,
					category: command.category,
					after: command.after,
					limit: command.limit,
				});
				return success(id, "get_execution_traces", { traces });
			}

			case "export_html": {
				const path = await session.exportToHtml(command.outputPath);
				return success(id, "export_html", { path });
			}

			case "switch_session": {
				const result = await targetRuntime.switchSession(command.sessionPath);
				if (!result.cancelled && targetAgentId === "default") {
					await rebindSession();
				}
				return success(id, "switch_session", result);
			}

			case "fork": {
				const result = await targetRuntime.fork(command.entryId, { position: command.position ?? "before" });
				if (!result.cancelled && targetAgentId === "default") {
					await rebindSession();
				}
				return success(id, "fork", { text: result.selectedText, cancelled: result.cancelled });
			}

			case "set_feedback": {
				const feedbackManager =
					targetAgentId === personalAgentId && timeline
						? timeline.feedback(session.sessionManager, command.entryId)
						: session.sessionManager;
				const target = feedbackManager.getEntry(command.entryId);
				if (!target || target.type !== "message" || target.message.role !== "assistant") {
					return error(id, "set_feedback", "Feedback target must be an assistant message entry");
				}
				feedbackManager.appendCustomEntry("nova_studio.feedback", {
					targetEntryId: command.entryId,
					rating: command.rating,
				});
				return success(id, "set_feedback", { entryId: command.entryId, rating: command.rating });
			}

			case "clone": {
				const leafId = session.sessionManager.getLeafId();
				if (!leafId) {
					return error(id, "clone", "Cannot clone session: no current entry selected");
				}
				const result = await targetRuntime.fork(leafId, { position: "at" });
				if (!result.cancelled && targetAgentId === "default") {
					await rebindSession();
				}
				return success(id, "clone", { cancelled: result.cancelled });
			}

			case "get_fork_messages": {
				const messages = session.getUserMessagesForForking();
				return success(id, "get_fork_messages", { messages });
			}

			case "get_entries": {
				const sessionManager = session.sessionManager;
				let entries = sessionManager.getEntries();
				if (command.since !== undefined) {
					const sinceIndex = entries.findIndex((e) => e.id === command.since);
					if (sinceIndex === -1) {
						return error(id, "get_entries", `Entry not found: ${command.since}`);
					}
					entries = entries.slice(sinceIndex + 1);
				}
				return success(id, "get_entries", { entries, leafId: sessionManager.getLeafId() });
			}

			case "get_tree": {
				const sessionManager = session.sessionManager;
				return success(id, "get_tree", { tree: sessionManager.getTree(), leafId: sessionManager.getLeafId() });
			}

			case "get_last_assistant_text": {
				const text = session.getLastAssistantText();
				return success(id, "get_last_assistant_text", { text });
			}

			case "set_session_name": {
				const name = command.name.trim();
				if (!name) {
					return error(id, "set_session_name", "Session name cannot be empty");
				}
				session.setSessionName(name);
				return success(id, "set_session_name");
			}

			// =================================================================
			// Messages
			// =================================================================

			case "get_history_page":
			case "get_messages": {
				const page = history
					? history.page(session.sessionManager, command.type === "get_history_page" ? command.before : undefined)
					: undefined;
				if (command.type === "get_history_page" && !page)
					return error(id, command.type, "Personal history unavailable");
				const branch = page?.branch ?? session.sessionManager.getBranch();
				// Replay memory and delegated task events so the desktop can reconstruct
				// the execution trajectory after a reload.
				const messages = branch.flatMap((entry) => {
					if (entry.type === "message") return [{ ...entry.message, entryId: entry.id }];
					if (entry.type === "custom" && entry.customType === "nova_studio.attention") {
						const data = entry.data as { content?: unknown } | undefined;
						if (typeof data?.content !== "string") return [];
						return [
							{
								role: "custom" as const,
								customType: entry.customType,
								content: data.content,
								display: true,
								timestamp: Date.parse(entry.timestamp),
								entryId: entry.id,
							},
						];
					}

					if (
						entry.type === "custom_message" &&
						(entry.customType === MEMORY_RETRIEVAL_CUSTOM_TYPE ||
							entry.customType === "agent_task_result" ||
							entry.customType === "agent_task_batch_completed")
					) {
						return [
							{
								role: "custom" as const,
								customType: entry.customType,
								content: entry.content,
								display: entry.display,
								details: entry.details,
								timestamp: Date.parse(entry.timestamp),
								entryId: entry.id,
							},
						];
					}
					return [];
				});
				const feedback: Record<string, "up" | "down"> = {};
				for (const entry of branch) {
					if (entry.type !== "custom" || entry.customType !== "nova_studio.feedback") continue;
					const data = entry.data as { targetEntryId?: unknown; rating?: unknown } | undefined;
					if (typeof data?.targetEntryId !== "string") continue;
					if (data.rating === "up" || data.rating === "down") feedback[data.targetEntryId] = data.rating;
					else delete feedback[data.targetEntryId];
				}
				return success(id, command.type, { messages, feedback, before: page?.before });
			}

			// =================================================================
			// Memory
			// =================================================================

			case "get_memory_facts": {
				if (command.applicability !== undefined && !isFactApplicability(command.applicability)) {
					return error(id, "get_memory_facts", `Unknown applicability: ${String(command.applicability)}`);
				}
				const facts = getMemoryFacts({
					agentDir: targetRuntime.services.agentDir,
					applicability: command.applicability,
				});
				return success(id, "get_memory_facts", facts);
			}

			case "get_memory_suggestions": {
				if (command.status !== undefined && !isSuggestionStatus(command.status)) {
					return error(id, "get_memory_suggestions", `Unknown status: ${String(command.status)}`);
				}
				const suggestions = getMemorySuggestions({
					agentDir: targetRuntime.services.agentDir,
					status: command.status,
				});
				return success(id, "get_memory_suggestions", suggestions);
			}

			case "memory_fact_update": {
				if (!isMemoryFactAction(command.action)) {
					return error(id, "memory_fact_update", `Unknown action: ${String(command.action)}`);
				}
				// 不存在的 id、edit 缺 patch、非 edit 带 patch 都由 updateMemoryFact 抛错，
				// 命令循环统一转成 error 响应。
				const updated = updateMemoryFact({
					agentDir: targetRuntime.services.agentDir,
					id: command.factId,
					action: command.action,
					patch: command.patch,
				});
				return success(id, "memory_fact_update", updated);
			}

			case "memory_suggestion_resolve": {
				if (!isMemorySuggestionResolution(command.action)) {
					return error(id, "memory_suggestion_resolve", `Unknown action: ${String(command.action)}`);
				}
				const resolved = resolveMemorySuggestion({
					agentDir: targetRuntime.services.agentDir,
					id: command.suggestionId,
					action: command.action,
				});
				return success(id, "memory_suggestion_resolve", resolved);
			}

			// =================================================================
			// Commands (available for invocation via prompt)
			// =================================================================

			case "get_commands": {
				const commands: RpcSlashCommand[] = [];

				for (const command of session.extensionRunner.getRegisteredCommands()) {
					commands.push({
						name: command.invocationName,
						description: command.description,
						source: "extension",
						sourceInfo: command.sourceInfo,
					});
				}

				for (const template of session.promptTemplates) {
					commands.push({
						name: template.name,
						description: template.description,
						source: "prompt",
						sourceInfo: template.sourceInfo,
					});
				}

				for (const skill of session.resourceLoader.getSkills().skills) {
					commands.push({
						name: `skill:${skill.name}`,
						description: skill.description,
						source: "skill",
						sourceInfo: skill.sourceInfo,
					});
				}

				return success(id, "get_commands", { commands });
			}

			default: {
				const unknownCommand = command as { type: string };
				return error(id, unknownCommand.type, `Unknown command: ${unknownCommand.type}`);
			}
		}
	};

	/**
	 * Check if shutdown was requested and perform shutdown if so.
	 * Called after handling each command when waiting for the next command.
	 */
	let detachInput = () => {};

	async function shutdown(exitCode = 0, signal?: NodeJS.Signals): Promise<never> {
		if (shuttingDown) {
			process.exit(exitCode);
		}
		shuttingDown = true;
		for (const cleanup of signalCleanupHandlers) {
			cleanup();
		}
		unsubscribeMemoryChanged();
		if (memoryChangedTimer !== undefined) {
			clearTimeout(memoryChangedTimer);
			memoryChangedTimer = undefined;
		}
		unsubscribe?.();
		unsubscribeBackpressure?.();
		for (const unsubscribeRuntime of runtimeUnsubscribers.values()) unsubscribeRuntime();
		await Promise.all(Array.from(runtimes.values(), (runtime) => runtime.dispose()));
		detachInput();
		process.stdin.pause();
		if (signal !== "SIGTERM") {
			await flushRawStdout();
		}
		process.exit(exitCode);
	}

	async function checkShutdownRequested(): Promise<void> {
		if (!shutdownRequested) return;
		await shutdown();
	}

	const handleInputLine = async (line: string) => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (parseError: unknown) {
			output(
				error(
					undefined,
					"parse",
					`Failed to parse command: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
				),
			);
			await waitForRawStdoutBackpressure();
			return;
		}

		// Handle extension UI responses
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"type" in parsed &&
			parsed.type === "extension_ui_response"
		) {
			const response = parsed as RpcExtensionUIResponse;
			const pending = pendingExtensionRequests.get(response.id);
			if (pending) {
				pendingExtensionRequests.delete(response.id);
				pending.resolve(response);
			}
			return;
		}

		const command = parsed as RpcCommand;
		try {
			const response = await handleCommand(command);
			if (response) {
				output(response, "agentId" in command ? command.agentId : undefined);
				await waitForRawStdoutBackpressure();
			}
			await checkShutdownRequested();
		} catch (commandError: unknown) {
			output(
				error(
					command.id,
					command.type,
					commandError instanceof Error ? commandError.message : String(commandError),
				),
				"agentId" in command ? command.agentId : undefined,
			);
			await waitForRawStdoutBackpressure();
		}
	};

	const onInputEnd = () => {
		void shutdown();
	};
	process.stdin.on("end", onInputEnd);

	detachInput = (() => {
		const detachJsonl = attachJsonlLineReader(process.stdin, (line) => {
			void handleInputLine(line);
		});
		return () => {
			detachJsonl();
			process.stdin.off("end", onInputEnd);
		};
	})();

	// Keep process alive forever
	return new Promise(() => {});
}
