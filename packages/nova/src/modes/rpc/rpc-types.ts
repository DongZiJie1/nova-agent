/**
 * RPC protocol types for headless operation.
 *
 * Commands are sent as JSON lines on stdin.
 * Responses and events are emitted as JSON lines on stdout.
 */

import type { AgentMessage, ThinkingLevel } from "@dongzijie1/pi-agent-core";
import type { ImageContent, Model } from "@dongzijie1/pi-ai";
import type { SessionStats } from "../../core/agent-session.ts";
import type { BashResult } from "../../core/bash-executor.ts";
import type { CompactionResult } from "../../core/compaction/index.ts";
import type { ExecutionTrace, ExecutionTraceCategory } from "../../core/execution-traces.ts";
import type { FactApplicability } from "../../core/memory/fact-schema.ts";
import type { FactUpdatePatch } from "../../core/memory/fact-store.ts";
import type { MemoryChangedEvent } from "../../core/memory/memory-events.ts";
import type {
	MemoryFactAction,
	MemoryFactsResult,
	MemoryFactUpdateResult,
	MemorySuggestionResolution,
	MemorySuggestionsResult,
} from "../../core/memory/memory-rpc.ts";
import type { SuggestionStatus } from "../../core/memory/suggestion-store.ts";
import type { SessionEntry, SessionTreeNode } from "../../core/session-manager.ts";
import type { SourceInfo } from "../../core/source-info.ts";
import type { ToolPermissionMode } from "../../core/tool-permission-manager.ts";
import type { AgentLifecycleSnapshot } from "./agent-lifecycle.ts";
import type { RpcFileReference } from "./file-references.ts";

export type { AgentLifecycleSnapshot, AgentSessionStatus, AgentTaskStatus } from "./agent-lifecycle.ts";
export type { MemoryChangedEvent };

export interface RpcCollaborationContext {
	requestId: string;
	requestDepth: number;
	visitedAgentIds: string[];
	sourceAgentId: string;
}

// ============================================================================
// RPC Commands (stdin)
// ============================================================================

type RpcSessionCommand =
	// Prompting
	| {
			id?: string;
			type: "prompt";
			message: string;
			images?: ImageContent[];
			fileReferences?: RpcFileReference[];
			collaborationContext?: RpcCollaborationContext;
			backgroundAgentIds?: string[];
			/** Defaults to "steer" while a run is in progress. */
			streamingBehavior?: "steer" | "followUp";
	  }
	| { id?: string; type: "steer"; message: string; images?: ImageContent[]; requireRunning?: boolean }
	| { id?: string; type: "follow_up"; message: string; images?: ImageContent[] }
	| { id?: string; type: "summarize_task_result"; task: string; finalText: string }
	| {
			id?: string;
			type: "append_custom_message";
			customType: string;
			content: string;
			display?: boolean;
			triggerTurn?: boolean;
			details?: unknown;
	  }
	| { id?: string; type: "abort" }
	| { id?: string; type: "new_session"; parentSession?: string }

	// State
	| { id?: string; type: "get_state" }
	| { id?: string; type: "get_context_snapshot"; refresh?: boolean }

	// Model
	| { id?: string; type: "set_model"; provider: string; modelId: string }
	| { id?: string; type: "cycle_model" }
	| { id?: string; type: "get_available_models" }

	// Thinking
	| { id?: string; type: "set_thinking_level"; level: ThinkingLevel }
	| { id?: string; type: "cycle_thinking_level" }
	| { id?: string; type: "get_available_thinking_levels" }

	// Queue modes
	| { id?: string; type: "set_steering_mode"; mode: "all" | "one-at-a-time" }
	| { id?: string; type: "set_follow_up_mode"; mode: "all" | "one-at-a-time" }

	// Tool permissions
	| { id?: string; type: "get_tool_permission_mode" }
	| { id?: string; type: "set_tool_permission_mode"; mode: ToolPermissionMode }
	| { id?: string; type: "respond_tool_permission"; toolCallId: string; allowed: boolean }

	// Compaction
	| { id?: string; type: "compact"; customInstructions?: string }
	| { id?: string; type: "set_auto_compaction"; enabled: boolean }

	// Retry
	| { id?: string; type: "set_auto_retry"; enabled: boolean }
	| { id?: string; type: "abort_retry" }

	// Bash
	| { id?: string; type: "bash"; command: string; excludeFromContext?: boolean }
	| { id?: string; type: "abort_bash" }
	| { id?: string; type: "revert_file_change"; path: string; patches: string[]; created?: boolean }

	// Session
	| { id?: string; type: "get_session_stats" }
	| {
			id?: string;
			type: "get_execution_traces";
			turnId?: string;
			category?: ExecutionTraceCategory;
			after?: string;
			limit?: number;
	  }
	| { id?: string; type: "export_html"; outputPath?: string }
	| { id?: string; type: "switch_session"; sessionPath: string }
	| { id?: string; type: "fork"; entryId: string; position?: "before" | "at" }
	| { id?: string; type: "set_feedback"; entryId: string; rating: "up" | "down" | null }
	| { id?: string; type: "clone" }
	| { id?: string; type: "get_fork_messages" }
	| { id?: string; type: "get_entries"; since?: string }
	| { id?: string; type: "get_tree" }
	| { id?: string; type: "get_last_assistant_text" }
	| { id?: string; type: "set_session_name"; name: string }

	// Messages
	| { id?: string; type: "get_messages" }
	| { id?: string; type: "get_history_page"; before: string }

	// Memory
	| { id?: string; type: "get_memory_facts"; applicability?: FactApplicability }
	| { id?: string; type: "get_memory_suggestions"; status?: SuggestionStatus }
	| {
			id?: string;
			type: "memory_fact_update";
			factId: string;
			action: MemoryFactAction;
			/** Required for `edit`, rejected for every other action. */
			patch?: FactUpdatePatch;
	  }
	| { id?: string; type: "memory_suggestion_resolve"; suggestionId: string; action: MemorySuggestionResolution }

	// Commands (available for invocation via prompt)
	| { id?: string; type: "get_commands" };

export type RpcCommand =
	| { id?: string; type: "list_installed_agent_skills" | "list_agent_tools"; agentId?: string }
	| (RpcSessionCommand & { agentId?: string })
	| {
			id?: string;
			type: "agent_create";
			persistentAgentId?: string;
			agentId: string;
			cwd: string;
			sessionId?: string;
			sessionPath?: string;
			parentSession?: string;
			parentAgentId?: string;
			rootAgentId?: string;
			depth?: number;
			/** Keep the session entirely in memory and copy the named Agent's live LLM context. */
			transientContextFromAgentId?: string;
			/** Strip every active tool (builtin and extension) from the created session. */
			noTools?: boolean;
	  }
	| { id?: string; type: "agent_stop"; agentId: string; reason?: string }
	| { id?: string; type: "agent_cancel"; agentId: string; reason?: string }
	| { id?: string; type: "agent_force_stop"; agentId: string; reason?: string; timedOut?: boolean }
	| { id?: string; type: "agent_retry"; agentId: string; message?: string }
	| { id?: string; type: "agent_archive"; agentId: string }
	| {
			id?: string;
			type: "agent_list";
			status?: AgentLifecycleSnapshot["taskStatus"];
			projectCwd?: string;
			rootAgentId?: string;
			includeArchived?: boolean;
	  };

// ============================================================================
// RPC Slash Command (for get_commands response)
// ============================================================================

/** A command available for invocation via prompt */
export interface RpcSlashCommand {
	/** Command name (without leading slash) */
	name: string;
	/** Human-readable description */
	description?: string;
	/** What kind of command this is */
	source: "extension" | "prompt" | "skill";
	/** Source metadata for the owning resource */
	sourceInfo: SourceInfo;
}

// ============================================================================
// RPC State
// ============================================================================

export interface RpcSessionState {
	model?: Model<any>;
	thinkingLevel: ThinkingLevel;
	isStreaming: boolean;
	isCompacting: boolean;
	steeringMode: "all" | "one-at-a-time";
	followUpMode: "all" | "one-at-a-time";
	toolPermissionMode: ToolPermissionMode;
	sessionFile?: string;
	sessionId: string;
	sessionName?: string;
	autoCompactionEnabled: boolean;
	messageCount: number;
	pendingMessageCount: number;
}

export interface RpcContextSnapshot {
	dailyUpdatedAt?: string;
	personalContext?: Array<{ kind: string; content: string }>;
	systemPrompt: string;
	tools: Array<{
		name: string;
		description: string;
		parameters: unknown;
		sourceInfo: SourceInfo;
	}>;
	skills: Array<{
		name: string;
		description: string;
		filePath: string;
		disableModelInvocation: boolean;
		sourceInfo: SourceInfo;
	}>;
	contextFiles: Array<{
		path: string;
		content: string;
	}>;
}

// ============================================================================
// RPC Responses (stdout)
// ============================================================================

// Success responses with data
export type RpcResponse =
	// Prompting (async - events follow)
	| { id?: string; type: "response"; command: "prompt"; success: true }
	| { id?: string; type: "response"; command: "steer"; success: true }
	| { id?: string; type: "response"; command: "follow_up"; success: true }
	| { id?: string; type: "response"; command: "abort"; success: true }
	| { id?: string; type: "response"; command: "new_session"; success: true; data: { cancelled: boolean } }
	| { id?: string; type: "response"; command: "revert_file_change"; success: true }

	// State
	| { id?: string; type: "response"; command: "get_state"; success: true; data: RpcSessionState }
	| { id?: string; type: "response"; command: "get_context_snapshot"; success: true; data: RpcContextSnapshot }

	// Model
	| {
			id?: string;
			type: "response";
			command: "set_model";
			success: true;
			data: Model<any>;
	  }
	| {
			id?: string;
			type: "response";
			command: "cycle_model";
			success: true;
			data: { model: Model<any>; thinkingLevel: ThinkingLevel; isScoped: boolean } | null;
	  }
	| {
			id?: string;
			type: "response";
			command: "get_available_models";
			success: true;
			data: { models: Model<any>[] };
	  }

	// Thinking
	| { id?: string; type: "response"; command: "set_thinking_level"; success: true }
	| {
			id?: string;
			type: "response";
			command: "cycle_thinking_level";
			success: true;
			data: { level: ThinkingLevel } | null;
	  }
	| {
			id?: string;
			type: "response";
			command: "get_available_thinking_levels";
			success: true;
			data: { levels: ThinkingLevel[] };
	  }

	// Queue modes
	| { id?: string; type: "response"; command: "set_steering_mode"; success: true }
	| { id?: string; type: "response"; command: "set_follow_up_mode"; success: true }

	// Tool permissions
	| {
			id?: string;
			type: "response";
			command: "get_tool_permission_mode";
			success: true;
			data: { mode: ToolPermissionMode };
	  }
	| { id?: string; type: "response"; command: "set_tool_permission_mode"; success: true }
	| {
			id?: string;
			type: "response";
			command: "respond_tool_permission";
			success: true;
			data: { handled: boolean };
	  }

	// Compaction
	| { id?: string; type: "response"; command: "compact"; success: true; data: CompactionResult }
	| { id?: string; type: "response"; command: "set_auto_compaction"; success: true }

	// Retry
	| { id?: string; type: "response"; command: "set_auto_retry"; success: true }
	| { id?: string; type: "response"; command: "abort_retry"; success: true }

	// Bash
	| { id?: string; type: "response"; command: "bash"; success: true; data: BashResult }
	| { id?: string; type: "response"; command: "abort_bash"; success: true }

	// Session
	| { id?: string; type: "response"; command: "get_session_stats"; success: true; data: SessionStats }
	| {
			id?: string;
			type: "response";
			command: "get_execution_traces";
			success: true;
			data: { traces: ExecutionTrace[] };
	  }
	| { id?: string; type: "response"; command: "export_html"; success: true; data: { path: string } }
	| { id?: string; type: "response"; command: "switch_session"; success: true; data: { cancelled: boolean } }
	| { id?: string; type: "response"; command: "fork"; success: true; data: { text: string; cancelled: boolean } }
	| {
			id?: string;
			type: "response";
			command: "set_feedback";
			success: true;
			data: { entryId: string; rating: "up" | "down" | null };
	  }
	| { id?: string; type: "response"; command: "clone"; success: true; data: { cancelled: boolean } }
	| {
			id?: string;
			type: "response";
			command: "get_fork_messages";
			success: true;
			data: { messages: Array<{ entryId: string; text: string }> };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_entries";
			success: true;
			data: { entries: SessionEntry[]; leafId: string | null };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_tree";
			success: true;
			data: { tree: SessionTreeNode[]; leafId: string | null };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_last_assistant_text";
			success: true;
			data: { text: string | null };
	  }
	| { id?: string; type: "response"; command: "set_session_name"; success: true }

	// Messages
	| { id?: string; type: "response"; command: "get_messages"; success: true; data: { messages: AgentMessage[] } }

	// Memory
	| {
			id?: string;
			type: "response";
			command: "get_memory_facts";
			success: true;
			data: MemoryFactsResult;
	  }
	| {
			id?: string;
			type: "response";
			command: "get_memory_suggestions";
			success: true;
			data: MemorySuggestionsResult;
	  }
	| {
			id?: string;
			type: "response";
			command: "memory_fact_update";
			success: true;
			data: MemoryFactUpdateResult;
	  }
	| {
			id?: string;
			type: "response";
			command: "memory_suggestion_resolve";
			success: true;
			data: { ok: true; sectionId?: string };
	  }

	// Commands
	| {
			id?: string;
			type: "response";
			command: "get_commands";
			success: true;
			data: { commands: RpcSlashCommand[] };
	  }

	// Error response (any command can fail)
	| { id?: string; type: "response"; command: string; success: false; error: string };

// ============================================================================
// Extension UI Events (stdout)
// ============================================================================

/** Emitted when an extension needs user input */
export type RpcExtensionUIRequest =
	| { type: "extension_ui_request"; id: string; method: "select"; title: string; options: string[]; timeout?: number }
	| {
			type: "extension_ui_request";
			id: string;
			method: "confirm";
			title: string;
			message: string;
			timeout?: number;
			variant?: "default" | "danger";
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "input";
			title: string;
			placeholder?: string;
			timeout?: number;
	  }
	| { type: "extension_ui_request"; id: string; method: "editor"; title: string; prefill?: string }
	| {
			type: "extension_ui_request";
			id: string;
			method: "notify";
			message: string;
			notifyType?: "info" | "warning" | "error";
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "setStatus";
			statusKey: string;
			statusText: string | undefined;
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "setWidget";
			widgetKey: string;
			widgetLines: string[] | undefined;
			widgetPlacement?: "aboveEditor" | "belowEditor";
	  }
	| { type: "extension_ui_request"; id: string; method: "setTitle"; title: string }
	| { type: "extension_ui_request"; id: string; method: "set_editor_text"; text: string };

/** Emitted when a pending request is aborted or expires. */
export type RpcExtensionUICancel = { type: "extension_ui_cancel"; id: string };

// ============================================================================
// Extension UI Commands (stdin)
// ============================================================================

/** Response to an extension UI request */
export type RpcExtensionUIResponse =
	| { type: "extension_ui_response"; id: string; value: string }
	| { type: "extension_ui_response"; id: string; confirmed: boolean }
	| { type: "extension_ui_response"; id: string; cancelled: true };

// ============================================================================
// Helper type for extracting command types
// ============================================================================

export type RpcCommandType = RpcCommand["type"];
