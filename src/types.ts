/**
 * Shared contract of pi-context v2.1. No imports, so `./core` loads without Pi. Timestamps are epoch milliseconds.
 * An "entry id" is the id of a Pi session entry on the active branch.
 * The raw session log is never modified: these types describe the model view or append-only custom entries.
 */

export const PI_CONTEXT_ENTRIES = {
	CUT: "pi-context:cut",
	CHAPTER: "pi-context:chapter",
	NOTEBOOK: "pi-context:notebook",
	UNDO: "pi-context:undo",
} as const;

export const PI_CONTEXT_TOOLS = { SEARCH: "history_search", READ: "history_read", NOTEBOOK: "notebook" } as const;
/** Registered without the slash: `/context` and `/context undo [cutId]`. */
export const PI_CONTEXT_COMMAND = "context";
/** Stamped on every persisted payload. Readers skip versions they do not know, including v2.0's version 1. */
export const PI_CONTEXT_SCHEMA_VERSION = 2;
export type SchemaVersion = typeof PI_CONTEXT_SCHEMA_VERSION;

/** Pi 1.10's own uncalibrated estimate. Images are billed by size, so they keep this fixed cost. */
export const CHARS_PER_TOKEN = 4;
export const ESTIMATED_IMAGE_CHARS = 4800;

/** `provider/modelId`. */
export type ModelKey = string;

export interface ToolCallRef {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly args: Readonly<Record<string, unknown>>;
}

/** A call made by another tool, normalized from Pi's `nestedCalls` record or codemode's `details.calls`. */
export interface NestedCallInfo extends Omit<ToolCallRef, "args"> {
	/** Absent when Pi omitted oversized arguments. */
	readonly args?: ToolCallRef["args"];
	readonly status: "ok" | "error" | "unfinished";
	/** Pi does not record nested output. Set only when it was attributed from the parent's printed text. */
	readonly output?: string;
}

/** `toolCalls` is set on assistant messages; the `ToolCallRef` fields, `isError` and `nestedCalls` on tool results. */
export interface LogEntry extends Partial<ToolCallRef> {
	readonly id: string;
	readonly parentId: string | null;
	readonly timestamp: number;
	readonly kind: "system" | "user" | "assistant" | "tool-result" | "custom" | "other";
	readonly text: string;
	readonly imageCount?: number;
	readonly toolCalls?: readonly ToolCallRef[];
	readonly isError?: boolean;
	readonly nestedCalls?: readonly NestedCallInfo[];
}

/** Rolling ratio of real provider tokens to raw prompt characters. Keep one per model key. */
export interface TokenCalibration {
	readonly tokensPerChar: number;
	readonly samples: number;
}

export type ProviderCeilings = Readonly<Record<string, number>>;

export interface HistorianConfig {
	readonly enabled: boolean;
	readonly chunkTokens: number;
	readonly maxOutputTokens: number;
	/** Model id by session provider. The model must belong to that provider. */
	readonly modelByProvider: Readonly<Record<string, string>>;
	readonly allowCrossProviderFallback: false;
}

/** Ratios are fractions of the resolved max context. */
export interface ContextConfig {
	/** Overrides every provider ceiling when set. */
	readonly maxContextTokens?: number;
	readonly maxContextByProvider: ProviderCeilings;
	readonly defaultMaxContextTokens: number;
	readonly reserveTokens: number;
	readonly tailTokens: number;
	readonly tailTurns: number;
	readonly outputFilterThresholdChars: number;
	readonly outputFilterMaxChars: number;
	readonly coldPruneMinTokens: number;
	readonly coldPruneMinSavings: number;
	readonly warmPruneRatio: number;
	readonly warmBreakEvenMultiplier: number;
	readonly warmHardPressureRatio: number;
	readonly warmHardPressureMinSavings: number;
	readonly historianStartRatio: number;
	readonly historianSwapRatio: number;
	readonly fallbackCutRatio: number;
	readonly pinnedUserTokens: number;
	readonly chapterBudgetTokens: number;
	readonly notebookMaxBytes: number;
	readonly cacheTtlMsByProvider: Readonly<Record<string, number>>;
	readonly historian: HistorianConfig;
}

export type PolicyAction = "none" | "cold-prune" | "warm-prune" | "prepare-historian" | "swap-handoff" | "fallback-cut";

export interface PolicyDecision {
	readonly action: PolicyAction;
	readonly reason: string;
}

/** Tokens by category. `other` is the handoff view and further injected content. */
export type TokenCategory = "system" | "user" | "assistant" | "toolResults" | "other" | "total";
export type TokenBreakdown = Readonly<Record<TokenCategory, number>>;

/** `tokens` is stored because the stub prints it: recomputing it after recalibration would change cached text. */
export interface PrunedEntry {
	readonly entryId: string;
	readonly tokens: number;
	readonly reason: "old" | "superseded";
}

interface PersistedRecord {
	readonly version: SchemaVersion;
	readonly timestamp: number;
}

interface CutBase extends PersistedRecord {
	readonly id: string;
	/** Last entry the cut saw. Later entries stay verbatim. */
	readonly snapshotEntryId: string;
	readonly tokensBefore: number;
	readonly tokensAfter: number;
}

/** Replaces tool results with stubs. Lists only the entries this cut added. */
export interface PruneCut extends CutBase {
	readonly kind: "prune";
	readonly trigger: "cold-prune" | "warm-prune";
	readonly pruned: readonly PrunedEntry[];
}

/** Replaces everything before `firstKeptEntryId` with `handoffText`. */
export interface HandoffCut extends CutBase {
	readonly kind: "handoff";
	/** `fallback` was assembled without waiting for the background historian. */
	readonly trigger: "swap-handoff" | "fallback-cut";
	readonly firstKeptEntryId: string;
	readonly chapterIds: readonly string[];
	/** Rendered once, so later notebook writes do not change the cached prefix. */
	readonly handoffText: string;
}

/** Payload of `pi-context:cut`. */
export type CutRecord = PruneCut | HandoffCut;

/** Payload of `pi-context:chapter`. Written once from raw entries, never from other chapters. */
export interface ChapterCard extends PersistedRecord {
	readonly id: string;
	readonly fromEntryId: string;
	readonly toEntryId: string;
	readonly text: string;
	readonly tokens: number;
	readonly modelKey: ModelKey;
}

/** Payload of `pi-context:notebook`. Holds the full content; the newest record wins. */
export interface NotebookRecord extends PersistedRecord {
	readonly content: string;
}

/** Payload of `pi-context:undo`. */
export interface UndoRecord extends PersistedRecord {
	readonly undoneCutId: string;
}

export interface InspectorReport {
	readonly modelKey: ModelKey;
	readonly maxContext: number;
	readonly current: TokenBreakdown;
	/** `samples: 0` means `current` rests on the default ratio. */
	readonly calibration: TokenCalibration;
	readonly cuts: readonly { readonly cut: CutRecord; readonly undone: boolean }[];
	readonly hiddenEntryIds: readonly string[];
}
