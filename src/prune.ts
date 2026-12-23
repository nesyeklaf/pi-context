/**
 * Smart pruning [F1], working set protection [F5], verbatim chat [F6] and batching at semantic boundaries [F13, F14].
 *
 * Only tool results are ever hidden, and only when something shows they are redundant. A hidden result keeps its place
 * in the view as a stub, so a call is never separated from its result.
 */

import { normalizeFilePath, splitCodemodeOutput, splitReadNotice } from "./read.ts";
import {
	type BranchState,
	CHARS_PER_TOKEN,
	type CutRecord,
	type HiddenEntryRecord,
	type LogEntry,
	PI_CONTEXT_SCHEMA_VERSION,
	type ProtectedEntryRecord,
	type ProtectReason,
	type PruneBoundary,
	type PrunePlan,
	type PruneReason,
	type ThresholdInfo,
	type TokenBreakdown,
	type WorkingSet,
} from "./types.ts";

export interface WorkingSetOptions {
	readonly cwd?: string;
	/** Model turns at the end of the log that are never touched. */
	readonly recentTurns?: number;
	/** Files read or edited within this many turns are active. */
	readonly activeTurns?: number;
	/** Entries the view still needs, for example the baselines of visible delta reads. */
	readonly requiredEntryIds?: ReadonlySet<string>;
}

export interface IdentifiedWorkingSet extends WorkingSet {
	readonly protected: readonly ProtectedEntryRecord[];
}

/** `mid-step` is no boundary: only a tight window prunes there. */
export type BoundaryKind = "step-complete" | "todo-complete" | "turn-end" | "agent-end" | "mid-step";

export interface PlanBatchPruneParams extends WorkingSetOptions {
	readonly entries: readonly LogEntry[];
	readonly state: BranchState;
	readonly boundary: { readonly kind: BoundaryKind };
	readonly tightWindow?: boolean;
}

const SHELL_TOOLS = new Set(["bash", "powershell"]);
const EDIT_TOOLS = new Set(["edit", "write"]);
/** Roughly what the stub replacing a hidden result costs. `view.ts` renders it. */
const STUB_TOKENS = 50;
/** Commands whose successful output is only a progress log. Anything else may be needed for its content. */
const LOG_COMMAND = /\b(build|test|tests|vitest|jest|pytest|tsc|typecheck|lint|install|ci|compile|make|cargo|gradle|mvn)\b/;
const FAILURE_MARKER = /\b[1-9]\d* (failed|failing)\b|^\s*FAIL\b|\b(error TS\d+|ERR!)/m;

/** One hideable piece: a tool result, or one nested call's section of a codemode result. */
interface Unit {
	readonly entry: LogEntry;
	readonly index: number;
	/** Log position, including the call order inside one codemode result. */
	readonly order: number;
	readonly nestedToolCallId?: string;
	readonly toolName: string;
	readonly args?: Readonly<Record<string, unknown>>;
	/** Tool and arguments. Equal signatures mean the same source. */
	readonly source?: string;
	readonly text: string;
	readonly failed: boolean;
	readonly path?: string;
	readonly range?: readonly [start: number, end: number];
	/** A codemode result whose sections cannot be told apart. */
	readonly unattributed?: boolean;
}

const unitKey = (entryId: string, nestedToolCallId?: string): string => `${entryId} ${nestedToolCallId ?? ""}`;

function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		return `{${Object.entries(value)
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([key, inner]) => `${JSON.stringify(key)}:${stableJson(inner)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function filePath(args: Readonly<Record<string, unknown>> | undefined, cwd?: string): string | undefined {
	const path = args?.path ?? args?.file_path;
	return typeof path === "string" ? normalizeFilePath(path, cwd) : undefined;
}

function makeUnit(
	base: Pick<Unit, "entry" | "index" | "order" | "toolName" | "text" | "failed">,
	args: Readonly<Record<string, unknown>> | undefined,
	cwd: string | undefined,
	extra: Partial<Unit> = {},
): Unit {
	const path = base.toolName === "read" && !base.failed ? filePath(args, cwd) : undefined;
	let range: Unit["range"];
	if (path !== undefined) {
		const offset = typeof args?.offset === "number" ? args.offset : 1;
		const limit = typeof args?.limit === "number" ? args.limit : undefined;
		const end = splitReadNotice(base.text).shownEnd ?? (limit === undefined ? Infinity : offset + limit - 1);
		range = [offset, end];
	}
	return {
		...base,
		...(args ? { args, source: `${base.toolName} ${stableJson(args)}` } : {}),
		...(path !== undefined && range ? { path, range } : {}),
		...extra,
	};
}

interface Log {
	readonly units: readonly Unit[];
	/** Successful edits and writes. */
	readonly edits: readonly { path: string; order: number }[];
	/** Paths read or edited, with their entry index. */
	readonly touched: readonly { path: string; index: number }[];
}

function readLog(entries: readonly LogEntry[], cwd?: string): Log {
	const calls = new Map(entries.flatMap((e) => (e.toolCalls ?? []).map((call) => [call.toolCallId, call] as const)));
	const units: Unit[] = [];
	const edits: { path: string; order: number }[] = [];
	const touched: { path: string; index: number }[] = [];
	const touch = (toolName: string, args: Readonly<Record<string, unknown>> | undefined, index: number): void => {
		const path = toolName === "read" || EDIT_TOOLS.has(toolName) ? filePath(args, cwd) : undefined;
		if (path !== undefined) touched.push({ path, index });
	};

	entries.forEach((entry, index) => {
		if (entry.kind !== "tool-result" && entry.kind !== "bash-execution") return;
		// A nested result was never sent to the model, so it can neither be hidden nor serve as the kept copy.
		if (entry.parentToolCallId !== undefined) return;
		const call = entry.toolCallId ? calls.get(entry.toolCallId) : undefined;
		const toolName = entry.toolName ?? call?.toolName ?? "bash";
		const failed = entry.isError === true || entry.aborted === true;
		const base = { entry, index, order: index, toolName, text: entry.text, failed };
		const nested = entry.nestedCalls ?? [];
		touch(toolName, call?.args, index);
		if (!failed && EDIT_TOOLS.has(toolName)) {
			const path = filePath(call?.args, cwd);
			if (path !== undefined) edits.push({ path, order: index });
		}
		if (nested.length === 0) {
			units.push(makeUnit(base, call?.args, cwd));
			return;
		}

		const orderOf = (id: string): number => index + Number(id.slice(id.lastIndexOf("/") + 1) || 0) / 10_000;
		for (const inner of nested) {
			touch(inner.toolName, inner.args, index);
			const path = inner.status === "ok" && EDIT_TOOLS.has(inner.toolName) ? filePath(inner.args, cwd) : undefined;
			if (path !== undefined) edits.push({ path, order: orderOf(inner.toolCallId) });
		}
		const split = splitCodemodeOutput({
			parentText: entry.text,
			nestedCalls: nested,
			...(entry.nestedComplete === undefined ? {} : { nestedComplete: entry.nestedComplete }),
		});
		units.push(makeUnit(base, call?.args, cwd, split.separable ? {} : { unattributed: true }));
		if (!split.separable) return;
		for (const section of split.sections) {
			const inner = section.call;
			units.push(
				makeUnit(
					{
						entry,
						index,
						order: orderOf(inner.toolCallId),
						toolName: inner.toolName,
						text: entry.text.slice(section.start, section.end),
						failed: inner.status !== "ok",
					},
					inner.args,
					cwd,
					{ nestedToolCallId: inner.toolCallId },
				),
			);
		}
	});
	return { units, edits, touched };
}

/** Index of the first entry of the last `turns` model turns. */
function turnStart(entries: readonly LogEntry[], turns: number): number {
	if (turns <= 0) return entries.length;
	let seen = 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i]?.kind === "assistant" && ++seen === turns) return i;
	}
	return 0;
}

interface Analysis extends Log {
	readonly activePaths: ReadonlySet<string>;
	/** Entries that must not be hidden for any reason. */
	readonly pinned: ReadonlyMap<string, ProtectReason>;
	readonly openErrors: ReadonlySet<string>;
}

const succeeded = (unit: Unit): boolean => !unit.failed && !(SHELL_TOOLS.has(unit.toolName) && FAILURE_MARKER.test(unit.text));

function analyze(entries: readonly LogEntry[], state: BranchState, options: WorkingSetOptions): Analysis {
	const log = readLog(entries, options.cwd);
	const tail = turnStart(entries, options.recentTurns ?? 2);
	const active = turnStart(entries, options.activeTurns ?? 4);
	const activePaths = new Set(log.touched.filter((t) => t.index >= active).map((t) => t.path));

	const ruleSources = new Set(
		state.rules
			.filter((rule) => rule.status !== "superseded")
			.flatMap((rule) => [rule.sourceEntryId, ...(rule.exceptions ?? []).map((e) => e.sourceEntryId)]),
	);
	const taskSources = new Set(state.tasks.filter((t) => t.status === "open").map((t) => t.sourceEntryId));
	const pinned = new Map<string, ProtectReason>();
	entries.forEach((entry, index) => {
		if (ruleSources.has(entry.id)) pinned.set(entry.id, "active-constraint");
		else if (taskSources.has(entry.id)) pinned.set(entry.id, "open-task");
		else if (index >= tail) pinned.set(entry.id, "recent-tail");
		else if (options.requiredEntryIds?.has(entry.id)) pinned.set(entry.id, "working-set");
		else if (entry.rawPersisted === false) pinned.set(entry.id, "raw-not-persisted");
	});

	const openErrors = new Set(state.failures.filter((f) => !f.resolvedBy).map((f) => f.sourceEntryId));
	for (const unit of log.units) {
		if (succeeded(unit)) continue;
		const resolved =
			state.failures.some((f) => f.sourceEntryId === unit.entry.id && f.resolvedBy) ||
			(unit.source !== undefined && log.units.some((u) => u.order > unit.order && u.source === unit.source && succeeded(u)));
		if (resolved) openErrors.delete(unit.entry.id);
		else openErrors.add(unit.entry.id);
	}
	return { ...log, activePaths, pinned, openErrors };
}

function protect(entries: readonly LogEntry[], analysis: Analysis): ProtectedEntryRecord[] {
	const activeReads = new Map<string, string>();
	for (const unit of analysis.units) {
		if (unit.path !== undefined && analysis.activePaths.has(unit.path)) activeReads.set(unit.path, unit.entry.id);
	}
	const working = new Set(activeReads.values());
	const unattributed = new Set(analysis.units.filter((u) => u.unattributed).map((u) => u.entry.id));

	const reasonFor = (entry: LogEntry): ProtectReason | undefined => {
		switch (entry.kind) {
			case "system":
				return "system-prompt";
			case "user":
				return "user-message";
			case "assistant":
				return "assistant-message";
			case "custom":
			case "other":
				return undefined;
			case "tool-result":
			case "bash-execution": {
				if (analysis.openErrors.has(entry.id)) return "open-error";
				const pin = analysis.pinned.get(entry.id);
				if (pin) return pin;
				if (working.has(entry.id)) return "working-set";
				return unattributed.has(entry.id) ? "unattributed-output" : "ambiguous";
			}
			default:
				return "ambiguous";
		}
	};
	return entries.flatMap((entry) => {
		const reason = reasonFor(entry);
		return reason ? [{ entryId: entry.id, reason }] : [];
	});
}

/** What is being worked on, and why each entry stays visible. Neither age nor size ever makes an entry disposable. */
export function identifyWorkingSet(
	entries: readonly LogEntry[],
	state: BranchState,
	options: WorkingSetOptions = {},
): IdentifiedWorkingSet {
	const analysis = analyze(entries, state, options);
	return {
		normalizedPaths: [...analysis.activePaths],
		openErrorEntryIds: [...analysis.openErrors],
		protected: protect(entries, analysis),
	};
}

function command(args: Readonly<Record<string, unknown>> | undefined): string {
	return typeof args?.command === "string" ? args.command : "";
}

/** Records hidden by the active cut, so they are never planned or counted as visible copies again. */
function alreadyHidden(state: BranchState): { keys: Set<string>; wholeEntries: Set<string> } {
	const cut = state.cuts.find((c) => c.id === state.activeCutId);
	const records = cut?.hidden ?? (state.activeHiddenIds ?? []).map((entryId) => ({ entryId }) as HiddenEntryRecord);
	return {
		keys: new Set(records.map((r) => unitKey(r.entryId, r.nestedToolCallId))),
		wholeEntries: new Set(records.filter((r) => r.nestedToolCallId === undefined).map((r) => r.entryId)),
	};
}

function safeToCut(entries: readonly LogEntry[]): boolean {
	const last = entries.findLast((e) => e.kind === "assistant");
	const answered = new Set(entries.map((e) => e.toolCallId));
	return (last?.toolCalls ?? []).every((call) => answered.has(call.toolCallId));
}

/**
 * The next batch, or `null` when this is not the moment or nothing is disposable. Between batches nothing changes, so the
 * prompt prefix stays identical.
 */
export function planBatchPrune(params: PlanBatchPruneParams): PrunePlan | null {
	const { entries, state } = params;
	if (!params.tightWindow && params.boundary.kind === "mid-step") return null;
	if (!safeToCut(entries)) return null;
	const boundaries: Record<BoundaryKind, PruneBoundary> = {
		"step-complete": "todo-done",
		"todo-complete": "todo-done",
		"turn-end": "turn-end",
		"agent-end": "agent-end",
		"mid-step": "tight-headroom",
	};

	const analysis = analyze(entries, state, params);
	const previous = alreadyHidden(state);
	const visible = analysis.units.filter(
		(u) => !previous.wholeEntries.has(u.entry.id) && !previous.keys.has(unitKey(u.entry.id, u.nestedToolCallId)),
	);
	const hidden = new Map<Unit, { reason: PruneReason; kept?: Unit }>();
	const hideable = (unit: Unit): boolean => !analysis.pinned.has(unit.entry.id);

	// Outdated file versions: a later read of the same path covers this one, after an edit or with other content.
	for (const unit of visible) {
		if (unit.path === undefined || !unit.range || !hideable(unit)) continue;
		const [start, end] = unit.range;
		const newer = visible.findLast((u) => {
			if (u.path !== unit.path || !u.range || u.order <= unit.order) return false;
			if (u.range[0] > start || u.range[1] < end) return false;
			if (analysis.edits.some((e) => e.path === unit.path && e.order > unit.order && e.order < u.order)) return true;
			return u.range[0] === start && u.range[1] === end && u.text !== unit.text;
		});
		if (newer) hidden.set(unit, { reason: "stale-read", kept: newer });
	}

	// Finished logs: a successful build or test run, or a failed one that the same command later passed.
	for (const unit of visible) {
		if (!SHELL_TOOLS.has(unit.toolName) || !hideable(unit) || analysis.openErrors.has(unit.entry.id)) continue;
		const passedLater = !succeeded(unit) && !analysis.openErrors.has(unit.entry.id);
		if (passedLater || (succeeded(unit) && LOG_COMMAND.test(command(unit.args)))) {
			hidden.set(unit, { reason: "completed-log" });
		}
	}

	// Identical output from the same source: the first copy stays, so the cached prefix changes as late as possible.
	const first = new Map<string, Unit>();
	for (const unit of visible) {
		if (unit.source === undefined || hidden.has(unit)) continue;
		const key = `${unit.source}\n${unit.text.trimEnd()}`;
		const kept = first.get(key);
		if (!kept) first.set(key, unit);
		else if (hideable(unit) && !unit.unattributed) hidden.set(unit, { reason: "duplicate-output", kept });
	}

	const records: HiddenEntryRecord[] = [];
	const wholeHidden = new Set([...hidden.keys()].filter((u) => u.nestedToolCallId === undefined).map((u) => u.entry.id));
	for (const [unit, found] of hidden) {
		if (unit.nestedToolCallId !== undefined && wholeHidden.has(unit.entry.id)) continue;
		// A kept copy that is hidden as a duplicate itself points on to the copy that stays.
		let kept = found.kept;
		while (kept && hidden.get(kept)?.kept) kept = hidden.get(kept)?.kept;
		const record: HiddenEntryRecord = {
			entryId: unit.entry.id,
			reason: found.reason,
			...(unit.nestedToolCallId === undefined ? {} : { nestedToolCallId: unit.nestedToolCallId }),
			...(kept ? { keptEntryId: kept.entry.id } : {}),
			tokensSaved: 0,
		};
		const tokensSaved = Math.ceil(unit.text.length / CHARS_PER_TOKEN) - STUB_TOKENS;
		if (tokensSaved > 0) records.push({ ...record, tokensSaved });
	}
	if (records.length === 0) return null;

	const hiddenIds = new Set([...records.map((r) => r.entryId), ...previous.wholeEntries]);
	return {
		boundary: params.tightWindow ? "tight-headroom" : boundaries[params.boundary.kind],
		hidden: records,
		protected: protect(entries, analysis).filter((p) => !hiddenIds.has(p.entryId)),
	};
}

export interface PruneCutParams {
	readonly plan: PrunePlan;
	readonly state: BranchState;
	readonly id: string;
	readonly timestamp: number;
	readonly snapshotEntryId: string;
	readonly before: TokenBreakdown;
	readonly after: TokenBreakdown;
	readonly threshold: ThresholdInfo;
}

/** The record to persist: this batch on top of everything the active cut already hides. Holds no stub text. */
export function buildPruneCut(params: PruneCutParams): CutRecord {
	const { plan, state } = params;
	const previous = state.cuts.find((c) => c.id === state.activeCutId);
	return {
		version: PI_CONTEXT_SCHEMA_VERSION,
		id: params.id,
		kind: "prune",
		timestamp: params.timestamp,
		snapshotEntryId: params.snapshotEntryId,
		previousCutId: state.activeCutId,
		hidden: [...(previous?.hidden ?? []), ...plan.hidden],
		protected: plan.protected,
		before: params.before,
		after: params.after,
		threshold: params.threshold,
		reversible: true,
	};
}
