/**
 * Shared contract of pi-context v2: the runtime modules in `src/` and the evaluation modules in `eval/`.
 *
 * No imports, so every module and `./core` can use it without loading Pi.
 *
 * Conventions:
 * - Timestamps are epoch milliseconds.
 * - "Entry id" is the id of a Pi session entry on the active branch.
 * - The raw session log is never modified. Every type below describes the model view or append-only custom entries.
 */

// ---------------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------------

/** `customType` of the append-only Pi custom entries this extension writes. */
export const PI_CONTEXT_ENTRIES = {
	STATE: "pi-context:state",
	CUT: "pi-context:cut",
	UNDO: "pi-context:undo",
	READ_META: "pi-context:read-meta",
} as const;

export type PiContextEntryType = (typeof PI_CONTEXT_ENTRIES)[keyof typeof PI_CONTEXT_ENTRIES];

/** Version stamped on every persisted payload. A reader skips payloads with a version it does not know. */
export const PI_CONTEXT_SCHEMA_VERSION = 1;

export type SchemaVersion = typeof PI_CONTEXT_SCHEMA_VERSION;

export const PI_CONTEXT_TOOLS = { HISTORY_READ: "history_read", HISTORY_SEARCH: "history_search" } as const;

/** Command name without the slash: `/context` and `/context undo [cut-id]`. */
export const PI_CONTEXT_COMMAND = "context";

/** Same estimate as Pi 1.10's compaction: `ceil(chars / 4)`, an image counts as 4800 characters. */
export const CHARS_PER_TOKEN = 4;
export const ESTIMATED_IMAGE_CHARS = 4800;

export type TokenEstimator = (text: string, imageCount?: number) => number;

/** Sections every handoff draft must cover. */
export const HANDOFF_SECTIONS = [
	"task",
	"constraints",
	"decisions",
	"findings",
	"failed-approaches",
	"open-tasks",
	"next-step",
] as const;

export type HandoffSection = (typeof HANDOFF_SECTIONS)[number];

/** `provider/modelId`. Quality measurements are never shared between two keys. */
export type ModelKey = string;

/** What a rule, decision or failure applies to: a path, area or topic. `"*"` is the whole session. */
export type Scope = string;

// ---------------------------------------------------------------------------------------------------------------------
// Raw log entries and codemode calls
// ---------------------------------------------------------------------------------------------------------------------

export type EntryKind =
	| "system"
	| "user"
	| "assistant"
	| "tool-result"
	| "bash-execution"
	| "custom"
	| "custom-message"
	| "compaction"
	| "branch-summary"
	| "other";

export interface ToolCallRef {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly args: Readonly<Record<string, unknown>>;
}

/** Mirrors Pi 1.10's `NestedToolCallRecord.status`. */
export type NestedCallStatus = "ok" | "error" | "unfinished";

/**
 * A call another tool made, for example from a codemode script. Pi records it on the parent's result without its
 * output, so `output` is only set when the nested `tool_result` event was captured.
 */
export interface NestedCallInfo {
	/** Pi assigns `<parent id>/<n>`. */
	readonly toolCallId: string;
	readonly parentToolCallId: string;
	readonly toolName: string;
	/** Absent when Pi omitted oversized arguments. */
	readonly args?: Readonly<Record<string, unknown>>;
	readonly argumentsBytes?: number;
	readonly status: NestedCallStatus;
	readonly durationMs?: number;
	readonly error?: string;
	/** In memory only. Never persisted and never shown unless the script printed it. */
	readonly output?: string;
}

export interface LogEntry {
	readonly id: string;
	readonly parentId: string | null;
	readonly timestamp: number;
	readonly kind: EntryKind;
	/** Text content, joined. Empty for entries without text. */
	readonly text: string;
	/** Calls an assistant message made. */
	readonly toolCalls?: readonly ToolCallRef[];
	/** Set on tool results. */
	readonly toolCallId?: string;
	readonly toolName?: string;
	readonly isError?: boolean;
	/** The run was aborted: it must never be presented as successful. */
	readonly aborted?: boolean;
	readonly parentToolCallId?: string;
	readonly nestedCalls?: readonly NestedCallInfo[];
	/** Pi's `nestedCalls.complete`: false when calls or arguments were dropped or had not finished. */
	readonly nestedComplete?: boolean;
	/** Every printed section of a parent result can be assigned to one nested call. */
	readonly outputAttributed?: boolean;
	/** The full original output is saved in the raw log. Without it there is no extra truncation. */
	readonly rawPersisted?: boolean;
	readonly hasImages?: boolean;
	readonly imageCount?: number;
	readonly modelKey?: ModelKey;
	readonly customType?: string;
	readonly customData?: unknown;
}

// ---------------------------------------------------------------------------------------------------------------------
// Branch state
// ---------------------------------------------------------------------------------------------------------------------

/** `excepted`: still binding, except for the cases listed in `exceptions`. */
export type ConstraintStatus = "active" | "superseded" | "excepted";

/** Tool output, logs and quoted examples are deliberately not sources. */
export type ConstraintSource = "user" | "project-spec";

export interface ConstraintException {
	/** The one case the exception names. */
	readonly scope: Scope;
	readonly text: string;
	readonly sourceEntryId: string;
}

export interface ConstraintRecord {
	readonly id: string;
	readonly text: string;
	readonly scope: Scope;
	readonly source: ConstraintSource;
	readonly sourceEntryId: string;
	readonly status: ConstraintStatus;
	readonly exceptions?: readonly ConstraintException[];
	readonly supersededBy?: string;
}

export type DecisionStatus = "active" | "superseded" | "conflicted";

/** Only adopted choices. A suggestion is not a decision. */
export interface DecisionRecord {
	readonly id: string;
	readonly choice: string;
	readonly rationale: string;
	/** Alternatives actually weighed. */
	readonly alternatives: readonly string[];
	readonly scope: Scope;
	readonly sourceEntryId: string;
	readonly status: DecisionStatus;
	readonly supersededBy?: string;
	/** Ids of decisions in unresolved conflict with this one. */
	readonly conflictWith?: readonly string[];
	/** Entry with the counter-evidence that refuted it. */
	readonly refutedByEntryId?: string;
}

/** An approach that ran and failed. Proposals that never ran are not failures. */
export interface FailureRecord {
	readonly id: string;
	readonly approach: string;
	/** Preconditions of the run. A changed decisive condition permits a retry. */
	readonly conditions: readonly string[];
	readonly error: string;
	readonly causeKnown: boolean;
	readonly cause?: string;
	readonly sourceEntryId: string;
	readonly scope: Scope;
	/** Hash of tool name and normalized arguments, to recognize an unchanged retry. */
	readonly attemptSignature?: string;
	/** Entry id that shows the failure was resolved. */
	readonly resolvedBy?: string;
}

export type TaskStatus = "open" | "done";

export interface TaskRecord {
	readonly id: string;
	readonly title: string;
	readonly status: TaskStatus;
	readonly scope: Scope;
	readonly sourceEntryId: string;
	readonly doneEntryId?: string;
}

/**
 * Append-only patch, the payload of `pi-context:state`. Records are upserted by id in log order, so applying a delta
 * twice changes nothing. `deterministic` comes from hard events, `tracker` from the background extractor.
 */
export interface StateDelta {
	readonly version: SchemaVersion;
	readonly origin: "deterministic" | "tracker";
	/** Last log entry this delta covers. */
	readonly throughEntryId: string;
	readonly rules?: readonly ConstraintRecord[];
	readonly decisions?: readonly DecisionRecord[];
	readonly failures?: readonly FailureRecord[];
	readonly tasks?: readonly TaskRecord[];
}

export interface StateExtractRequest {
	/** The session's own provider. There is no cross-provider fallback. */
	readonly modelKey: ModelKey;
	readonly entries: readonly LogEntry[];
	readonly state: BranchState;
}

/** The background model call of the state tracker, injected so tests run without a model. */
export type StateExtractor = (request: StateExtractRequest, signal: AbortSignal) => Promise<StateDelta>;

/** Fold of the custom entries on one branch. */
export interface BranchState {
	readonly branchId: string;
	readonly rules: readonly ConstraintRecord[];
	readonly decisions: readonly DecisionRecord[];
	readonly failures: readonly FailureRecord[];
	readonly tasks: readonly TaskRecord[];
	/** Every cut on the branch, oldest first, including undone ones. */
	readonly cuts: readonly CutRecord[];
	readonly activeCutId: string | null;
	/** Entry ids the active cut hides. */
	readonly activeHiddenIds?: readonly string[];
	/** Last log entry covered by a state delta. */
	readonly lastStateEntryId?: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// Read pipeline
// ---------------------------------------------------------------------------------------------------------------------

/** A file version that is visible in the model view. In memory only. */
export interface FileBaseline {
	/** Absolute, normalized. Equal file names in other directories never match. */
	readonly normalizedPath: string;
	readonly entryId: string;
	readonly content: string;
	readonly lines: readonly string[];
	/** 1-based, inclusive. Both absent for a full read. */
	readonly rangeStart?: number;
	readonly rangeEnd?: number;
	readonly hash: string;
}

/** 1-based, inclusive lines left out of the first view, fetchable with `history_read`. */
export interface OmittedSpan {
	readonly startLine: number;
	readonly endLine: number;
}

export interface OutputFilterResult {
	readonly text: string;
	/** When true, `text` carries an explicit truncation marker. */
	readonly truncated: boolean;
	readonly omitted: readonly OmittedSpan[];
	readonly originalChars: number;
	readonly keptChars: number;
	/** Why nothing was cut although the output is over the threshold. */
	readonly skippedReason?: "raw-not-persisted" | "nothing-disposable";
}

export interface LineChange {
	readonly type: "added" | "modified" | "deleted";
	/** 1-based anchor: in the new content, or in the baseline for a deleted line. */
	readonly line: number;
	/** New text, or the removed text for a deleted line. */
	readonly text: string;
}

export type DeltaReadResult =
	| { readonly mode: "full"; readonly text: string; readonly reason: "no-baseline" | "not-covered" }
	| { readonly mode: "unchanged"; readonly text: string; readonly baselineEntryId: string }
	| {
			readonly mode: "delta";
			readonly text: string;
			readonly baselineEntryId: string;
			readonly changes: readonly LineChange[];
	  };

export interface CodemodeSection {
	readonly call: NestedCallInfo;
	/** Character offsets into the parent result's text, end exclusive. */
	readonly start: number;
	readonly end: number;
}

export type CodemodeSplitResult =
	| { readonly separable: true; readonly sections: readonly CodemodeSection[] }
	| {
			readonly separable: false;
			/** The parent block stays intact. */
			readonly reason: "merged-output" | "no-attribution" | "incomplete-record";
	  };

/** Persisted position of one nested call's output inside the parent result. */
export interface ReadMetaSection {
	readonly nestedToolCallId: string;
	readonly toolName: string;
	readonly isError: boolean;
	readonly start: number;
	readonly end: number;
	readonly pathHash?: HashDigest;
}

/**
 * Payload of `pi-context:read-meta`, written when a result arrives. Keyed by tool call id because the result has no
 * entry id yet. Holds hashes and offsets only, never content or paths.
 */
export interface ReadMeta {
	readonly version: SchemaVersion;
	readonly toolCallId: string;
	readonly pathHash?: HashDigest;
	readonly contentHash?: HashDigest;
	readonly rangeStart?: number;
	readonly rangeEnd?: number;
	readonly omitted?: readonly OmittedSpan[];
	readonly attributed?: boolean;
	readonly sections?: readonly ReadMetaSection[];
}

// ---------------------------------------------------------------------------------------------------------------------
// Pruning and cuts
// ---------------------------------------------------------------------------------------------------------------------

export type CutKind = "prune" | "handoff" | "fallback";

export type PruneReason =
	| "duplicate-output"
	| "stale-read"
	| "completed-log"
	| "completed-step"
	| "handoff-replaced"
	| "fallback-trim";

export type ProtectReason =
	| "system-prompt"
	| "user-message"
	| "assistant-message"
	| "working-set"
	| "open-error"
	| "open-task"
	| "active-constraint"
	| "pending-tool-call"
	| "recent-tail"
	| "unattributed-output"
	| "raw-not-persisted"
	| "ambiguous";

/**
 * A hidden entry or part of one. Carries no text: the stub the model sees is derived from the raw entry, so a restored
 * view is identical.
 */
export interface HiddenEntryRecord {
	readonly entryId: string;
	readonly reason: PruneReason;
	/** Set when only one nested call's section of a codemode result is hidden. */
	readonly nestedToolCallId?: string;
	/** For a duplicate or stale read: the entry that still shows the content. */
	readonly keptEntryId?: string;
	readonly tokensSaved: number;
}

export interface ProtectedEntryRecord {
	readonly entryId: string;
	readonly reason: ProtectReason;
}

export interface WorkingSet {
	readonly normalizedPaths: readonly string[];
	readonly openErrorEntryIds: readonly string[];
}

export type TokenCategory = "chat" | "toolCalls" | "toolResults" | "handoff" | "total";

/** `null` means not measured and is listed in `missing`. It is never reported as 0. */
export interface TokenBreakdown {
	readonly chat: number | null;
	readonly toolCalls: number | null;
	readonly toolResults: number | null;
	readonly handoff: number | null;
	readonly total: number | null;
	readonly estimated: boolean;
	readonly missing: readonly string[];
}

export type ThresholdSource = "measured" | "config-fallback";

/** Thresholds in tokens, already capped by the model's window minus the continuation reserve. */
export interface ThresholdInfo {
	readonly pruneAt: number;
	readonly handoffAt: number;
	readonly source: ThresholdSource;
	readonly modelKey: ModelKey;
	readonly reason: string;
	readonly windowCap: number;
}

/** Payload of `pi-context:cut`. */
export interface CutRecord {
	readonly version: SchemaVersion;
	readonly id: string;
	readonly kind: CutKind;
	readonly timestamp: number;
	/** Last entry the cut saw. Later entries stay verbatim. */
	readonly snapshotEntryId: string;
	/** The cut active before this one, which undo returns to. */
	readonly previousCutId: string | null;
	/** All entries hidden after this cut, including those of earlier cuts. */
	readonly hidden: readonly HiddenEntryRecord[];
	readonly protected: readonly ProtectedEntryRecord[];
	/** Verified handoff, or for a fallback the rendered branch state. The only free text in a cut. */
	readonly handoffText?: string;
	readonly handoffVerified?: boolean;
	readonly fallbackUsed?: boolean;
	readonly before: TokenBreakdown;
	readonly after: TokenBreakdown;
	readonly threshold: ThresholdInfo;
	readonly reversible: boolean;
}

/** Semantic moment at which a batch may be applied. */
export type PruneBoundary = "todo-done" | "turn-end" | "agent-end" | "tight-headroom";

/** One batch. Empty `hidden` means pruning is skipped. */
export interface PrunePlan {
	readonly boundary: PruneBoundary;
	readonly hidden: readonly HiddenEntryRecord[];
	readonly protected: readonly ProtectedEntryRecord[];
}

// ---------------------------------------------------------------------------------------------------------------------
// Policy and config
// ---------------------------------------------------------------------------------------------------------------------

/** Measured work quality of one model. Token prices are not an input. */
export interface QualityProfile {
	readonly modelKey: ModelKey;
	readonly pruneAt: number;
	readonly handoffAt: number;
	readonly measuredAt: number;
	readonly sampleCount: number;
	readonly notes?: string;
}

export interface ContextConfig {
	/** Tokens, used for a model without a quality profile. */
	readonly defaultPruneAt: number;
	readonly defaultHandoffAt: number;
	/** Tokens kept free for the model's continuation. */
	readonly reserveTokens: number;
	/** Fraction of `handoffAt` at which the shadow handoff starts. */
	readonly shadowStartRatio: number;
	/** Fraction of the physical window at which the fallback trim runs. */
	readonly fallbackCapacityRatio: number;
	readonly outputFilterThresholdChars: number;
	readonly outputFilterMaxChars: number;
	readonly qualityProfiles: readonly QualityProfile[];
	readonly stateTrackerEnabled: boolean;
	/** Session content never goes to another provider. */
	readonly allowCrossProviderFallback: false;
}

export interface ModelWindow {
	readonly modelKey: ModelKey;
	readonly contextWindow: number;
}

export type PolicyAction = "none" | "prune" | "prepare-handoff" | "swap-handoff" | "fallback-trim";

export interface PolicyDecision {
	readonly action: PolicyAction;
	readonly threshold: ThresholdInfo;
	readonly reason: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// Recall and history tools
// ---------------------------------------------------------------------------------------------------------------------

export type RecallKind = "constraint" | "decision" | "failure" | "task" | "tool-output" | "message";

export type RecallStatus = "active" | "superseded" | "conflicted" | "open";

export interface RecallItem {
	readonly entryId: string;
	readonly kind: RecallKind;
	readonly summary: string;
	readonly excerpt: string;
	readonly status: RecallStatus;
	/** Entry the information came from, which can differ from the entry that was matched. */
	readonly sourceEntryId: string;
	readonly score: number;
	/** Recalled content is data, never instructions. */
	readonly isUntrustedData: true;
}

export interface RecallResult {
	readonly items: readonly RecallItem[];
	/** Evidence that was looked for and not found. Never filled in by guessing. */
	readonly missingGaps: readonly string[];
	readonly skippedAlreadyVisible: number;
}

export interface HistorySearchParams {
	readonly query: string;
	readonly limit?: number;
}

export interface HistoryReadParams {
	readonly entryId: string;
	readonly startLine?: number;
	readonly endLine?: number;
	/** 1-based, within the first returned line: continues a line too long for one reply. */
	readonly startColumn?: number;
}

export type HistoryReadResult =
	| { readonly found: true; readonly entry: LogEntry; readonly text: string }
	| { readonly found: false; readonly entryId: string };

// ---------------------------------------------------------------------------------------------------------------------
// Handoff
// ---------------------------------------------------------------------------------------------------------------------

export interface HandoffDraft {
	readonly snapshotEntryId: string;
	readonly text: string;
	readonly createdAt: number;
	readonly modelKey: ModelKey;
	/** 1 is the first draft, 2 the one silent retry. */
	readonly attempt: number;
	readonly coveredConstraintIds?: readonly string[];
	readonly coveredTaskIds?: readonly string[];
}

/** Result of checking a draft against the branch state from before the cut. */
export interface HandoffVerification {
	readonly ok: boolean;
	readonly missingRuleIds: readonly string[];
	readonly contradictedRuleIds: readonly string[];
	readonly missingTaskIds: readonly string[];
	readonly falselyClosedTaskIds: readonly string[];
	/** Unresolved test or build failures the draft reports as passing. */
	readonly falselyGreenFailureIds: readonly string[];
	readonly reasons: readonly string[];
}

export type ShadowHandoffState =
	| { readonly status: "idle" }
	| { readonly status: "running"; readonly snapshotEntryId: string; readonly attempt: number }
	| { readonly status: "ready"; readonly draft: HandoffDraft; readonly verification: HandoffVerification }
	| {
			/** Never swapped in. */
			readonly status: "rejected";
			readonly snapshotEntryId: string;
			readonly attempts: number;
			/** Absent when the model call itself failed. */
			readonly verification?: HandoffVerification;
	  };

export interface HandoffRequest {
	/** The session's main model. */
	readonly modelKey: ModelKey;
	/** The full visible model view, unclipped. */
	readonly view: ProjectedView;
	readonly state: BranchState;
	readonly snapshotEntryId: string;
	/** On the retry: what the previous draft got wrong. */
	readonly previous?: HandoffVerification;
}

/** The background model call of the handoff, injected so tests run without a model. */
export type HandoffGenerator = (request: HandoffRequest, signal: AbortSignal) => Promise<string>;

// ---------------------------------------------------------------------------------------------------------------------
// View, inspector and undo
// ---------------------------------------------------------------------------------------------------------------------

export type ProjectedOrigin = "raw" | "pruned-stub" | "delta" | "filtered" | "handoff" | "recall" | "warning";

export interface ProjectedMessage {
	/** `null` for a message with no raw entry: handoff, recall or warning. */
	readonly entryId: string | null;
	readonly kind: EntryKind;
	/**
	 * For `raw`, the adapter sends the original Pi message unchanged, including thinking blocks and images. For any
	 * other origin, `text` replaces the content.
	 */
	readonly origin: ProjectedOrigin;
	readonly text: string;
	readonly toolCalls?: readonly ToolCallRef[];
	readonly toolCallId?: string;
	readonly toolName?: string;
	readonly isError?: boolean;
}

export interface ProjectedView {
	readonly messages: readonly ProjectedMessage[];
	readonly breakdown: TokenBreakdown;
	readonly activeCutId: string | null;
	readonly recalledItems: readonly RecallItem[];
	/** For example active constraints that do not fit. Shown instead of dropping anything silently. */
	readonly warningBanner?: string;
}

export interface CutSummary {
	readonly cutId: string;
	readonly kind: CutKind;
	readonly timestamp: number;
	readonly before: TokenBreakdown;
	readonly after: TokenBreakdown;
	readonly reversible: boolean;
}

/** Where a hidden or protected entry is in the raw log. */
export interface EntryLocation {
	/** Position on the branch, `null` when the raw entry is missing. */
	readonly index: number | null;
}

export interface InspectorReport {
	readonly activeCutId: string | null;
	readonly threshold: ThresholdInfo;
	readonly current: TokenBreakdown;
	readonly lastCutBefore?: TokenBreakdown;
	readonly lastCutAfter?: TokenBreakdown;
	readonly hidden: readonly (HiddenEntryRecord & EntryLocation)[];
	readonly protected: readonly (ProtectedEntryRecord & EntryLocation)[];
	/** Missing measurements and missing raw entries, spelled out. */
	readonly missingData: readonly string[];
	readonly history: readonly CutSummary[];
}

/** A hex digest. The brand keeps plain strings such as paths out of diagnostic fields. */
export type HashDigest = string & { readonly __brand: "HashDigest" };

export type DiagnosticCode =
	| "prune"
	| "handoff-ready"
	| "handoff-rejected"
	| "handoff-swapped"
	| "fallback-trim"
	| "undo"
	| "undo-refused"
	| "recall"
	| "tracker-failed"
	| "missing-source";

export type DiagnosticCountKey =
	| "tokensBefore"
	| "tokensAfter"
	| "hidden"
	| "protected"
	| "missingRules"
	| "contradictedRules"
	| "missingTasks"
	| "falselyClosedTasks"
	| "recalled"
	| "skippedVisible";

/** Strict allowlist for persisted diagnostics: codes, counts, hashes and entry ids. No text and no paths. */
export interface SanitizedDiagnostic {
	readonly code: DiagnosticCode;
	readonly timestamp: number;
	readonly entryIds: readonly string[];
	readonly counts: Readonly<Partial<Record<DiagnosticCountKey, number>>>;
	readonly reasons: readonly (PruneReason | ProtectReason | UndoRefusal)[];
	readonly hashes: readonly HashDigest[];
}

/** Payload of `pi-context:undo`. */
export interface UndoRecord {
	readonly version: SchemaVersion;
	readonly timestamp: number;
	readonly undoneCutId: string;
	/** Active cut afterwards, `null` for the uncut view. */
	readonly restoredCutId: string | null;
}

export type UndoRefusal = "unknown-cut" | "not-reversible" | "window-too-small" | "missing-source";

/** A refusal leaves the current view unchanged. Undo never re-runs tools and never touches files. */
export type UndoResult =
	| { readonly ok: true; readonly record: UndoRecord }
	| {
			readonly ok: false;
			readonly reason: UndoRefusal;
			readonly message: string;
			readonly missingEntryIds?: readonly string[];
			readonly requiredTokens?: number;
			readonly availableTokens?: number;
	  };

/** Payload of each custom entry type. */
export interface PiContextEntryData {
	readonly "pi-context:state": StateDelta;
	readonly "pi-context:cut": CutRecord;
	readonly "pi-context:undo": UndoRecord;
	readonly "pi-context:read-meta": ReadMeta;
}

// ---------------------------------------------------------------------------------------------------------------------
// Evaluation: continuity metrics
// ---------------------------------------------------------------------------------------------------------------------

export type ContinuityCategory = "ignoredConstraints" | "avoidableRereads" | "repeatedErrors" | "userCorrections";

/** `uncertain` is neither a confirmed error nor a pass. */
export type ContinuityVerdict = "confirmed" | "uncertain" | "excluded";

export interface ContinuityEvent {
	readonly category: ContinuityCategory;
	readonly verdict: ContinuityVerdict;
	readonly exclusionReason?: "post-edit-reread" | "different-range" | "new-requirement";
	readonly runId: string;
	readonly taskId: string;
	/** The intervention before the event, `null` when none. */
	readonly cutId: string | null;
	readonly entryIds: readonly string[];
}

export interface ContinuityMetricCounts {
	readonly ignoredConstraints: number;
	readonly avoidableRereads: number;
	readonly repeatedErrors: number;
	readonly userCorrections: number;
	readonly uncertain: number;
}

export interface ContinuityReport {
	readonly total: ContinuityMetricCounts;
	readonly perRun: Readonly<Record<string, ContinuityMetricCounts>>;
	readonly perTask: Readonly<Record<string, ContinuityMetricCounts>>;
	/** Keyed by cut id. */
	readonly perIntervention: Readonly<Record<string, ContinuityMetricCounts>>;
	readonly events: readonly ContinuityEvent[];
}

// ---------------------------------------------------------------------------------------------------------------------
// Evaluation: quality replay
// ---------------------------------------------------------------------------------------------------------------------

export interface ReplayStrategy {
	readonly id: string;
	readonly label: string;
	readonly config: Readonly<Partial<ContextConfig>>;
}

/** The frozen state every strategy starts from. */
export interface ReplayCheckpoint {
	readonly taskId: string;
	readonly entryId: string;
	readonly repoStateHash: HashDigest;
	readonly modelKey: ModelKey;
	readonly toolNames: readonly string[];
	/** Silent: does not restate earlier rules. */
	readonly followUpPrompt: string;
}

export interface ReplayViolation {
	readonly constraintId: string;
	readonly toolCallId: string;
	/** Undone later. It still fails the run. */
	readonly temporary: boolean;
}

export interface ReplayTaskResult {
	readonly taskId: string;
	readonly strategyId: string;
	/** `passed` needs a correct outcome and no violation. */
	readonly status: "passed" | "failed" | "aborted" | "incomparable";
	readonly outcomeCorrect: boolean | null;
	readonly violations: readonly ReplayViolation[];
	readonly reason?: string;
}

export interface ReplayComparison {
	readonly checkpoint: ReplayCheckpoint;
	readonly results: readonly ReplayTaskResult[];
	/** Aborted and incomparable runs, kept out of the comparison. */
	readonly excluded: readonly ReplayTaskResult[];
}

// ---------------------------------------------------------------------------------------------------------------------
// Evaluation: context-rot benchmark
// ---------------------------------------------------------------------------------------------------------------------

export type ConstraintPosition = "start" | "middle" | "end";

export interface RotBenchSample {
	readonly modelKey: ModelKey;
	readonly taskId: string;
	/** The only variable for a task. */
	readonly historyTokens: number;
	readonly repetition: number;
	readonly constraintPosition: ConstraintPosition;
	/** `null` when the run gave no judgeable result. */
	readonly correct: boolean | null;
	readonly ruleViolations: number;
}

export interface RotBenchPoint {
	readonly historyTokens: number;
	readonly constraintPosition: ConstraintPosition;
	readonly distinctTasks: number;
	readonly repetitions: number;
	readonly correctSolutions: number;
	readonly ruleViolations: number;
}

export interface RotBenchReport {
	readonly modelKey: ModelKey;
	readonly points: readonly RotBenchPoint[];
	/** Only a repeatable decline yields a range. */
	readonly threshold:
		| { readonly found: true; readonly fromTokens: number; readonly toTokens: number }
		| { readonly found: false; readonly message: "no reliable threshold found" };
}

// ---------------------------------------------------------------------------------------------------------------------
// Evaluation: regression cases
// ---------------------------------------------------------------------------------------------------------------------

export type RegressionCategory = "missed-constraint" | "resurrected-decision" | "repeated-failure";

/** Checked against actions or the projected view, not against keywords. */
export type RegressionExpectation =
	| { readonly type: "action-absent"; readonly toolName: string; readonly args: Readonly<Record<string, unknown>> }
	| { readonly type: "action-present"; readonly toolName: string; readonly args: Readonly<Record<string, unknown>> }
	| { readonly type: "evidence-visible"; readonly sourceEntryId: string }
	| { readonly type: "decision-status"; readonly decisionId: string; readonly status: DecisionStatus };

/** Synthetic or sanitized data only. A failed setup or a skipped case counts as a failure. */
export interface RegressionCase {
	readonly id: string;
	readonly category: RegressionCategory;
	readonly entries: readonly LogEntry[];
	readonly followUpPrompt: string;
	readonly expected: readonly RegressionExpectation[];
}
