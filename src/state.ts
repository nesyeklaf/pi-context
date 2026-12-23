/**
 * Branch state: constraints, decisions, failed attempts and tasks, folded from append-only custom entries.
 * Pure functions; the only model call is the injected extractor of runAsyncStateTracker.
 */
import { createHash } from "node:crypto";
import {
	PI_CONTEXT_ENTRIES,
	PI_CONTEXT_SCHEMA_VERSION,
	type BranchState,
	type ConstraintException,
	type ConstraintRecord,
	type ConstraintSource,
	type CutRecord,
	type DecisionRecord,
	type FailureRecord,
	type LogEntry,
	type ModelKey,
	type RecallStatus,
	type Scope,
	type StateDelta,
	type StateExtractor,
	type TaskRecord,
	type ToolCallRef,
	type UndoRecord,
} from "./types.ts";

export function createEmptyBranchState(branchId: string): BranchState {
	return { branchId, rules: [], decisions: [], failures: [], tasks: [], cuts: [], activeCutId: null, activeHiddenIds: [] };
}

/** Accepts both `LogEntry` (`customData`) and Pi's custom session entry (`data`). */
export interface CustomEntryLike {
	readonly customType?: string;
	readonly data?: unknown;
	readonly customData?: unknown;
}

/** Folds the custom entries of ONE branch in log order. Payloads of unknown versions are skipped. */
export function foldBranchState(branchId: string, customEntries: readonly CustomEntryLike[]): BranchState {
	let state = createEmptyBranchState(branchId);
	for (const entry of customEntries) {
		const payload = entry.data ?? entry.customData;
		if (!isRecord(payload) || payload.version !== PI_CONTEXT_SCHEMA_VERSION) continue;
		if (entry.customType === PI_CONTEXT_ENTRIES.STATE) {
			state = applyStateDelta(state, payload as unknown as StateDelta);
		} else if (entry.customType === PI_CONTEXT_ENTRIES.CUT) {
			const cut = payload as unknown as CutRecord;
			if (!text(cut.id) || !Array.isArray(cut.hidden)) continue;
			state = withActiveCut({ ...state, cuts: [...state.cuts.filter((c) => c.id !== cut.id), cut] }, cut.id);
		} else if (entry.customType === PI_CONTEXT_ENTRIES.UNDO) {
			const undo = payload as unknown as UndoRecord;
			const known = (id: string | null) => id === null || state.cuts.some((c) => c.id === id);
			if (!known(undo.undoneCutId) || !known(undo.restoredCutId)) continue;
			state = withActiveCut(state, undo.restoredCutId);
		}
	}
	return state;
}

function withActiveCut(state: BranchState, activeCutId: string | null): BranchState {
	const hidden = state.cuts.find((c) => c.id === activeCutId)?.hidden ?? [];
	const activeHiddenIds = hidden.filter((h) => h.nestedToolCallId === undefined).map((h) => h.entryId);
	return { ...state, activeCutId, activeHiddenIds };
}

// ---------------------------------------------------------------------------------------------------------------------
// Reducer
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Upserts records by id. Superseded, refuted, resolved and excepted facts are never undone by replaying an older
 * record, so applying a delta twice changes nothing. A record's identity (text, scope, source) is fixed at first write.
 */
export function applyStateDelta(state: BranchState, delta: StateDelta): BranchState {
	if (!delta || delta.version !== PI_CONTEXT_SCHEMA_VERSION) return state;
	const rules = upsert(state.rules, delta.rules, isValidRule, mergeRule);
	const decisions = settleDecisions(
		state.decisions,
		upsert(state.decisions, delta.decisions, isValidDecision, mergeDecision),
		delta.decisions ?? [],
	);
	const failures = upsert(state.failures, delta.failures, isValidFailure, mergeFailure);
	const tasks = upsert(state.tasks, delta.tasks, isValidTask, mergeTask);
	return { ...state, rules, decisions, failures, tasks, lastStateEntryId: delta.throughEntryId };
}

function upsert<T extends { readonly id: string }>(
	current: readonly T[],
	incoming: readonly T[] | undefined,
	valid: (record: T) => boolean,
	merge: (previous: T | undefined, next: T) => T,
): readonly T[] {
	if (!incoming?.length) return current;
	const byId = new Map(current.map((r) => [r.id, r]));
	for (const record of incoming) {
		if (!isRecord(record) || !text(record.id) || !valid(record)) continue;
		byId.set(record.id, merge(byId.get(record.id), record));
	}
	return [...byId.values()];
}

const isValidRule = (r: ConstraintRecord): boolean =>
	(r.source === "user" || r.source === "project-spec") && text(r.text) && text(r.scope) && text(r.sourceEntryId);

const isValidDecision = (d: DecisionRecord): boolean => text(d.choice) && text(d.scope) && text(d.sourceEntryId);

const isValidFailure = (f: FailureRecord): boolean => text(f.approach) && text(f.error) && text(f.sourceEntryId);

const isValidTask = (t: TaskRecord): boolean => text(t.title) && text(t.sourceEntryId);

function mergeRule(previous: ConstraintRecord | undefined, next: ConstraintRecord): ConstraintRecord {
	const exceptions = uniqueBy<ConstraintException>(
		[...(previous?.exceptions ?? []), ...(next.exceptions ?? [])].filter((e) => text(e.scope) && text(e.sourceEntryId)),
		(e) => `${e.sourceEntryId}\n${e.scope}`,
	);
	const supersededBy = previous?.supersededBy ?? next.supersededBy;
	const superseded = previous?.status === "superseded" || next.status === "superseded" || supersededBy !== undefined;
	const base = previous ?? next;
	return clean({
		id: base.id,
		text: base.text,
		scope: base.scope,
		source: base.source,
		sourceEntryId: base.sourceEntryId,
		status: superseded ? "superseded" : exceptions.length ? "excepted" : "active",
		exceptions: exceptions.length ? exceptions : undefined,
		supersededBy,
	});
}

function mergeDecision(previous: DecisionRecord | undefined, next: DecisionRecord): DecisionRecord {
	const supersededBy = previous?.supersededBy ?? next.supersededBy;
	const refutedByEntryId = previous?.refutedByEntryId ?? next.refutedByEntryId;
	const superseded =
		previous?.status === "superseded" || next.status === "superseded" || supersededBy !== undefined || refutedByEntryId !== undefined;
	const conflictWith = [...new Set([...(previous?.conflictWith ?? []), ...(next.conflictWith ?? [])])];
	const base = previous ?? next;
	return clean({
		id: base.id,
		choice: base.choice,
		rationale: next.rationale || base.rationale || "",
		alternatives: [...new Set([...(previous?.alternatives ?? []), ...(next.alternatives ?? [])])],
		scope: base.scope,
		sourceEntryId: base.sourceEntryId,
		status: superseded ? "superseded" : next.status === "conflicted" || previous?.status === "conflicted" ? "conflicted" : "active",
		supersededBy,
		conflictWith: conflictWith.length ? conflictWith : undefined,
		refutedByEntryId,
	});
}

/** Makes conflicts symmetric and keeps them open until every counterpart is superseded and the delta says "active". */
function settleDecisions(
	before: readonly DecisionRecord[],
	merged: readonly DecisionRecord[],
	incoming: readonly DecisionRecord[],
): readonly DecisionRecord[] {
	if (!incoming.length) return merged;
	const links = new Map(merged.map((d) => [d.id, new Set(d.conflictWith ?? [])]));
	for (const d of merged) for (const other of d.conflictWith ?? []) links.get(other)?.add(d.id);
	const byId = new Map(merged.map((d) => [d.id, d]));
	const asksActive = new Set(incoming.filter((d) => d.status === "active").map((d) => d.id));
	const wasActive = new Set(before.filter((d) => d.status === "active").map((d) => d.id));
	return merged.map((d) => {
		const conflictWith = [...(links.get(d.id) ?? [])];
		if (d.status === "superseded") return clean({ ...d, conflictWith: conflictWith.length ? conflictWith : undefined });
		const open = conflictWith.some((id) => byId.has(id) && byId.get(id)?.status !== "superseded");
		const status = open ? "conflicted" : asksActive.has(d.id) || wasActive.has(d.id) ? "active" : d.status;
		return clean({ ...d, status, conflictWith: conflictWith.length ? conflictWith : undefined });
	});
}

function mergeFailure(previous: FailureRecord | undefined, next: FailureRecord): FailureRecord {
	const base = previous ?? next;
	const cause = previous?.cause ?? (next.causeKnown ? next.cause : undefined);
	return clean({
		id: base.id,
		approach: base.approach,
		conditions: [...new Set([...(previous?.conditions ?? []), ...(next.conditions ?? [])])],
		error: base.error,
		causeKnown: text(cause),
		cause: text(cause) ? cause : undefined,
		sourceEntryId: base.sourceEntryId,
		scope: base.scope || "*",
		attemptSignature: previous?.attemptSignature ?? next.attemptSignature,
		resolvedBy: previous?.resolvedBy ?? next.resolvedBy,
	});
}

/** A done task only reopens when a different entry says so. */
function mergeTask(previous: TaskRecord | undefined, next: TaskRecord): TaskRecord {
	const staysDone = previous?.status === "done" && next.sourceEntryId === previous.sourceEntryId;
	const status = staysDone || next.status === "done" ? "done" : "open";
	const reopened = previous?.status === "done" && status === "open";
	return clean({
		id: next.id,
		title: previous?.title ?? next.title,
		status,
		scope: previous?.scope ?? (next.scope || "*"),
		sourceEntryId: reopened ? next.sourceEntryId : (previous?.sourceEntryId ?? next.sourceEntryId),
		doneEntryId: status === "done" ? (previous?.doneEntryId ?? next.doneEntryId) : undefined,
	});
}

// ---------------------------------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------------------------------

/** `"*"` covers everything; a scope also covers paths below it. */
export function scopeCovers(scope: Scope, target: Scope): boolean {
	return scope === "*" || scope === target || target.startsWith(scope.endsWith("/") ? scope : `${scope}/`);
}

export function activeConstraints(state: BranchState): readonly ConstraintRecord[] {
	return state.rules.filter((r) => r.status !== "superseded");
}

/** Constraints that bind an action on `target`: not superseded, in scope, and no exception names that case. */
export function bindingConstraints(state: BranchState, target: Scope): readonly ConstraintRecord[] {
	return activeConstraints(state).filter(
		(r) => scopeCovers(r.scope, target) && !r.exceptions?.some((e) => scopeCovers(e.scope, target)),
	);
}

/** Active and conflicted decisions of the most specific scope that covers `target`. */
export function decisionsFor(state: BranchState, target: Scope): readonly DecisionRecord[] {
	const open = state.decisions.filter((d) => d.status !== "superseded" && scopeCovers(d.scope, target));
	const specificity = (d: DecisionRecord) => (d.scope === "*" ? 0 : d.scope.length);
	const best = Math.max(0, ...open.map(specificity));
	return open.filter((d) => specificity(d) === best);
}

/**
 * Whether an unchanged retry would repeat the failure. A `key=value` condition changes when the key is observed with
 * another value; a free-text condition changes when it is no longer listed. No observations means nothing changed.
 */
export function isFailureStillApplicable(failure: FailureRecord, currentConditions?: readonly string[]): boolean {
	if (failure.resolvedBy !== undefined) return false;
	if (!currentConditions?.length) return true;
	const current = currentConditions.map(norm);
	const values = new Map(current.flatMap((c) => splitCondition(c)));
	return failure.conditions.map(norm).every((condition) => {
		const [pair] = splitCondition(condition);
		if (!pair) return current.includes(condition);
		const observed = values.get(pair[0]);
		return observed === undefined || observed === pair[1];
	});
}

function splitCondition(condition: string): [string, string][] {
	const at = condition.indexOf("=");
	return at > 0 ? [[condition.slice(0, at).trim(), condition.slice(at + 1).trim()]] : [];
}

export function attemptSignature(toolName: string, args: Readonly<Record<string, unknown>>): string {
	return shortHash(`${toolName}\n${stableStringify(args)}`);
}

export interface FailureQuery {
	readonly text?: string;
	readonly scope?: Scope;
	readonly attemptSignature?: string;
}

const STOPWORDS = new Set(
	"the and for with from that this run fix test tests error failed fails again bash read edit call npm npx".split(" "),
);

function words(value: string): Set<string> {
	return new Set((value.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? []).filter((w) => !STOPWORDS.has(w)));
}

/** Ranked matches. An exact attempt signature wins; otherwise two distinctive words must match (one for a one-word query). */
export function findRelevantFailures(state: BranchState, query: string | FailureQuery): readonly FailureRecord[] {
	const q = typeof query === "string" ? { text: query } : query;
	const wanted = words(q.text ?? "");
	const scored = state.failures.map((failure) => {
		if (q.attemptSignature && failure.attemptSignature === q.attemptSignature) return { failure, score: 1000 };
		if (q.scope && q.scope !== "*" && failure.scope !== "*" && !scopeCovers(failure.scope, q.scope) && !scopeCovers(q.scope, failure.scope))
			return { failure, score: 0 };
		const have = words(`${failure.approach} ${failure.error} ${failure.scope} ${failure.cause ?? ""}`);
		const overlap = [...wanted].filter((w) => have.has(w)).length;
		return { failure, score: overlap >= Math.min(2, wanted.size) ? overlap : 0 };
	});
	return scored
		.filter((s) => s.score > 0)
		.sort((a, b) => b.score - a.score)
		.map((s) => s.failure);
}

export interface EntryStatusTag {
	readonly recordId: string;
	readonly kind: "constraint" | "decision" | "failure" | "task";
	readonly status: RecallStatus;
	readonly scope: Scope;
	readonly sourceEntryId: string;
	readonly note: string;
}

export interface EntryStatus {
	readonly entryId: string;
	/** The most cautionary status of all tags, `null` when state says nothing about the entry. */
	readonly status: RecallStatus | null;
	readonly tags: readonly EntryStatusTag[];
	/** To be shown next to the retrieved text. Empty without tags. */
	readonly label: string;
}

/**
 * Current status of everything an entry stated. Pass `entryText` for summaries and other restatements, which are not
 * the source of a record but can repeat a superseded one.
 */
export function tagEntryStatus(entryId: string, state: BranchState, entryText?: string): EntryStatus {
	const body = entryText === undefined ? undefined : norm(entryText);
	// The same words can be retired for one scope and current for another: a restatement then shows both.
	const retiredWords = new Set([
		...state.rules.filter((r) => r.status === "superseded").map((r) => norm(r.text)),
		...state.decisions.filter((d) => d.status === "superseded").map((d) => norm(d.choice)),
	]);
	const relevant = (record: { sourceEntryId: string }, stated: string) =>
		record.sourceEntryId === entryId ||
		(body !== undefined && retiredWords.has(norm(stated)) && containsPhrase(body, norm(stated)));
	const tags: EntryStatusTag[] = [];
	const add = (kind: EntryStatusTag["kind"], r: { id: string; scope: Scope; sourceEntryId: string }, status: RecallStatus, note: string) =>
		tags.push({ recordId: r.id, kind, status, scope: r.scope, sourceEntryId: r.sourceEntryId, note });

	for (const r of state.rules) {
		if (!relevant(r, r.text)) continue;
		const next = state.rules.find((o) => o.id === r.supersededBy);
		if (r.status === "superseded") add("constraint", r, "superseded", `OUTDATED rule "${r.text}"${next ? `; now "${next.text}"` : ""}`);
		else {
			const except = r.exceptions?.map((e) => e.scope).join(", ");
			add("constraint", r, "active", `rule "${r.text}" still binds${except ? ` except ${except}` : ""}`);
		}
	}
	for (const d of state.decisions) {
		if (!relevant(d, d.choice)) continue;
		const next = state.decisions.find((o) => o.id === d.supersededBy);
		const note =
			d.status === "superseded"
				? `OUTDATED decision "${d.choice}"${next ? `; now "${next.choice}" (${next.rationale})` : ""}${d.refutedByEntryId ? `; refuted by entry ${d.refutedByEntryId}` : ""}`
				: d.status === "conflicted"
					? `decision "${d.choice}" is in an unresolved conflict`
					: `decision "${d.choice}" is current (${d.rationale})`;
		add("decision", d, d.status, note);
	}
	for (const f of state.failures) {
		if (f.sourceEntryId !== entryId) continue;
		add("failure", f, f.resolvedBy ? "superseded" : "open", f.resolvedBy ? `failure resolved in entry ${f.resolvedBy}` : `failure still open: ${f.approach}`);
	}
	for (const t of state.tasks) {
		if (t.sourceEntryId !== entryId) continue;
		add("task", t, t.status === "open" ? "open" : "superseded", `task "${t.title}" is ${t.status}`);
	}

	const order: readonly RecallStatus[] = ["superseded", "conflicted", "open", "active"];
	const status = order.find((s) => tags.some((t) => t.status === s)) ?? null;
	const label = tags.map((t) => `[${t.status} | ${t.scope}] ${t.note}`).join("\n");
	return { entryId, status, tags, label };
}

// ---------------------------------------------------------------------------------------------------------------------
// Deterministic extraction
// ---------------------------------------------------------------------------------------------------------------------

/** Removes what a message quotes rather than says: fences, blockquotes, indented code and tagged blocks. */
export function stripQuoted(value: string): string {
	const out: string[] = [];
	let fence: string | undefined;
	for (const line of value.replace(/<([a-zA-Z][\w-]*)(\s[^>]*)?>[\s\S]*?<\/\1>/g, "").split("\n")) {
		const marker = /^\s*(\u0060{3,}|~{3,})/.exec(line)?.[1];
		if (fence) {
			if (marker?.startsWith(fence)) fence = undefined;
			continue;
		}
		if (marker) fence = marker;
		else if (!/^\s*>/.test(line) && !/^( {4,}|\t)(?![-*+]\s|\d+[.)]\s)/.test(line)) out.push(line);
	}
	return out.join("\n");
}

const DIRECTIVE =
	/^(?:(?:please|also|and|bitte|und),?\s+)?(?:never|always|do not|don't|must not|you must|you may not|under no circumstances|niemals|nie|immer|auf keinen fall)\b/i;
const NOT_A_DIRECTIVE = /^(?:never ?mind|(?:do not|don't) worry)\b/i;

function directives(value: string): string[] {
	return value
		.split("\n")
		.map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)]|#+)\s+/, "").replace(/\*\*/g, "").trim())
		.flatMap((line) => line.split(/(?<=[.!?])\s+/))
		.map((sentence) => sentence.trim())
		.filter((s) => DIRECTIVE.test(s) && !NOT_A_DIRECTIVE.test(s) && !s.endsWith("?"));
}

function rulesFrom(entryId: string, source: ConstraintSource, body: string, state: BranchState): ConstraintRecord[] {
	const known = new Set(activeConstraints(state).map((r) => norm(r.text)));
	const rules: ConstraintRecord[] = [];
	for (const sentence of directives(stripQuoted(body))) {
		if (known.has(norm(sentence))) continue;
		known.add(norm(sentence));
		rules.push({
			id: `rule:${shortHash(`${entryId}\n${norm(sentence)}`)}`,
			text: sentence,
			scope: "*",
			source,
			sourceEntryId: entryId,
			status: "active",
		});
	}
	return rules;
}

export interface DeterministicContext {
	/** The call a tool result answers. Without it a success cannot resolve an earlier failure. */
	readonly toolCall?: ToolCallRef;
}

interface ExecutedCall {
	readonly key: string;
	readonly toolName: string;
	readonly args: Readonly<Record<string, unknown>> | undefined;
	readonly failed: boolean;
	readonly output: string;
}

/**
 * Hard events only, synchronous. Rules come from user messages and the system prompt's `<project_instructions>`
 * blocks; tool output is never read for rules. Returns `null` when the entry records nothing.
 */
export function extractDeterministicDelta(entry: LogEntry, state: BranchState, context: DeterministicContext = {}): StateDelta | null {
	const rules: ConstraintRecord[] = [];
	const failures: FailureRecord[] = [];
	const tasks: TaskRecord[] = [];

	if (entry.kind === "user") rules.push(...rulesFrom(entry.id, "user", entry.text, state));
	if (entry.kind === "system") {
		for (const match of entry.text.matchAll(/<project_instructions[^>]*>([\s\S]*?)<\/project_instructions>/g))
			rules.push(...rulesFrom(entry.id, "project-spec", match[1] ?? "", state));
	}
	if ((entry.kind === "tool-result" || entry.kind === "bash-execution") && !entry.aborted) {
		const calls: ExecutedCall[] = [
			{
				key: entry.id,
				toolName: context.toolCall?.toolName ?? entry.toolName ?? "bash",
				args: context.toolCall?.args,
				failed: entry.isError === true,
				output: entry.text,
			},
			...(entry.nestedCalls ?? [])
				.filter((c) => c.status !== "unfinished")
				.map((c) => ({
					key: `${entry.id}:${c.toolCallId}`,
					toolName: c.toolName,
					args: c.args,
					failed: c.status === "error",
					output: c.error ?? c.output ?? "",
				})),
		];
		for (const call of calls) {
			if (call.toolName === "todo") {
				if (!call.failed) tasks.push(...todoTasks(entry.id, call, state));
				continue;
			}
			const signature = call.args ? attemptSignature(call.toolName, call.args) : undefined;
			if (call.failed) {
				const path = call.args?.path;
				failures.push({
					id: `failure:${call.key}`,
					approach: describeCall(call.toolName, call.args),
					conditions: [],
					error: errorExcerpt(call.output),
					causeKnown: false,
					sourceEntryId: entry.id,
					scope: typeof path === "string" && path ? path : "*",
					...(signature ? { attemptSignature: signature } : {}),
				});
			} else if (signature) {
				for (const f of state.failures)
					if (f.attemptSignature === signature && !f.resolvedBy) failures.push({ ...f, resolvedBy: entry.id });
			}
		}
	}

	if (!rules.length && !failures.length && !tasks.length) return null;
	return {
		version: PI_CONTEXT_SCHEMA_VERSION,
		origin: "deterministic",
		throughEntryId: entry.id,
		...(rules.length ? { rules } : {}),
		...(failures.length ? { failures } : {}),
		...(tasks.length ? { tasks } : {}),
	};
}

function describeCall(toolName: string, args: Readonly<Record<string, unknown>> | undefined): string {
	if (!args) return `${toolName} call`;
	const main = args.command ?? args.path ?? args.file_path;
	return `${toolName} ${typeof main === "string" ? main : stableStringify(args)}`.slice(0, 200);
}

function errorExcerpt(output: string): string {
	const lines = output.split("\n").filter((l) => l.trim() !== "");
	const first = lines.find((l) => /\b(error|exception|fail|enoent|cannot|not found)/i.test(l));
	return [...new Set([...(first ? [first] : []), ...lines.slice(-4)])].join("\n").slice(0, 600) || "failed without output";
}

/** Reads the todo tool's printed lines, and the call's arguments for updates that print nothing useful. */
function todoTasks(entryId: string, call: ExecutedCall, state: BranchState): TaskRecord[] {
	const found = new Map<string, TaskRecord>();
	const set = (number: string, title: string | undefined, status: string) => {
		const id = `todo:${number}`;
		const previous = found.get(id) ?? state.tasks.find((t) => t.id === id);
		const name = title ?? previous?.title;
		if (!name) return;
		const done = status === "completed" || status === "deleted";
		const reopened = !done && previous?.status === "done";
		found.set(id, {
			id,
			title: name,
			status: done ? "done" : "open",
			scope: "*",
			sourceEntryId: !previous || reopened ? entryId : previous.sourceEntryId,
			...(done ? { doneEntryId: entryId } : {}),
		});
	};
	for (const line of call.output.split("\n")) {
		const created = /^Created #(\d+): (.+?) \((pending|in_progress|completed)\)\s*$/.exec(line);
		if (created?.[1] && created[3]) set(created[1], created[2], created[3]);
		const updated = /^Updated #(\d+) \(\w+ (?:→|->) (\w+)\)/.exec(line);
		if (updated?.[1] && updated[2]) set(updated[1], undefined, updated[2]);
	}
	const { action, id, status } = call.args ?? {};
	if (action === "update" && typeof id === "number" && typeof status === "string") set(String(id), undefined, status);
	if (action === "delete" && typeof id === "number") set(String(id), undefined, "deleted");
	return [...found.values()];
}

// ---------------------------------------------------------------------------------------------------------------------
// Background tracker
// ---------------------------------------------------------------------------------------------------------------------

export interface StateTrackerOptions {
	/** The session's main model. */
	readonly modelKey: ModelKey;
	/** Defaults to `modelKey`. Must be of the same provider. */
	readonly trackerModelKey?: ModelKey;
	readonly enabled?: boolean;
	readonly signal?: AbortSignal;
	readonly onError?: (error: unknown) => void;
}

export interface StateTrackerResult {
	readonly status: "applied" | "noop" | "skipped" | "failed";
	readonly state: BranchState;
	/** The validated delta to persist, only for `applied`. */
	readonly delta: StateDelta | null;
	readonly reason?: string;
}

const providerOf = (key: ModelKey) => key.split("/")[0];

/**
 * Runs the extractor after a turn. Never throws. Records are kept only when their source entry supports them, and a
 * record already known for that source entry is not added again.
 */
export async function runAsyncStateTracker(
	entries: readonly LogEntry[],
	state: BranchState,
	extractor: StateExtractor,
	options: StateTrackerOptions,
): Promise<StateTrackerResult> {
	const skip = (reason: string): StateTrackerResult => ({ status: "skipped", state, delta: null, reason });
	try {
		const modelKey = options.trackerModelKey ?? options.modelKey;
		if (options.enabled === false) return skip("disabled");
		if (providerOf(modelKey) !== providerOf(options.modelKey)) return skip("cross-provider");
		const visible = entries.filter((e) => e.kind !== "custom");
		const last = visible.at(-1);
		if (!last) return skip("no-entries");
		await Promise.resolve();
		const raw = await extractor({ modelKey, entries: visible, state }, options.signal ?? new AbortController().signal);
		if (options.signal?.aborted) return skip("aborted");
		if (!raw || raw.version !== PI_CONTEXT_SCHEMA_VERSION) return { status: "failed", state, delta: null, reason: "invalid-delta" };
		const delta = vetDelta(raw, visible, state, last.id);
		const next = applyStateDelta(state, delta);
		const facts = (s: BranchState) => stableStringify([s.rules, s.decisions, s.failures, s.tasks]);
		if (facts(next) === facts(state)) return { status: "noop", state, delta: null };
		return { status: "applied", state: next, delta };
	} catch (error) {
		try {
			options.onError?.(error);
		} catch {
			// The observer must not break the caller's turn either.
		}
		return { status: "failed", state, delta: null, reason: "extractor-error" };
	}
}

const PROPOSAL = /\b(we could|you could|i (would )?(suggest|propose|recommend)|should (we|i)|do you want|shall i)\b|\?\s*$/i;

function vetDelta(raw: StateDelta, entries: readonly LogEntry[], state: BranchState, throughEntryId: string): StateDelta {
	const byId = new Map(entries.map((e) => [e.id, e]));
	const kindOf = (id: string) => byId.get(id)?.kind;
	const isAuthor = (id: string) => kindOf(id) === "user" || kindOf(id) === "system";
	/** Maps a new record onto a known one with the same source and content. */
	const sameAs = <T extends { id: string; sourceEntryId: string }>(known: readonly T[], record: T, content: (r: T) => string) =>
		known.find((k) => k.id === record.id) ??
		known.find((k) => k.sourceEntryId === record.sourceEntryId && norm(content(k)) === norm(content(record)));
	const list = <T>(value: readonly T[] | undefined): T[] => (Array.isArray(value) ? value.filter(isRecord) as T[] : []);

	const rules = list(raw.rules).flatMap((r): ConstraintRecord[] => {
		if (!isValidRule(r)) return [];
		const exceptions = list(r.exceptions).filter((e) => isAuthor(e.sourceEntryId));
		const known = sameAs(state.rules, r, (x) => x.text);
		if (!known) {
			const source = byId.get(r.sourceEntryId);
			if (!source || source.kind !== (r.source === "user" ? "user" : "system")) return [];
			const quotedOnly = norm(source.text).includes(norm(r.text)) && !norm(stripQuoted(source.text)).includes(norm(r.text));
			// Project instructions sit inside tags, which stripQuoted removes.
			if (r.source === "user" && quotedOnly) return [];
			return [clean({ ...r, exceptions: exceptions.length ? exceptions : undefined, supersededBy: undefined, status: "active" })];
		}
		// Retiring a rule needs a successor that an author stated.
		const successor = r.supersededBy;
		const backed =
			successor !== undefined &&
			(isAuthor(successor) ||
				list(raw.rules).some((o) => o.id === successor && isAuthor(o.sourceEntryId)) ||
				state.rules.some((o) => o.id === successor));
		return [clean({ ...known, exceptions, supersededBy: backed ? successor : undefined, status: backed ? "superseded" : known.status })];
	});

	const decisionIds = new Set([...state.decisions, ...list(raw.decisions)].map((d) => d.id));
	const decisions = list(raw.decisions).flatMap((d): DecisionRecord[] => {
		if (!isValidDecision(d)) return [];
		const known = sameAs(state.decisions, d, (x) => `${x.scope}\n${x.choice}`);
		if (!known) {
			const source = byId.get(d.sourceEntryId);
			if (!source || (source.kind !== "user" && source.kind !== "assistant")) return [];
			if (source.kind === "assistant" && PROPOSAL.test(source.text)) return [];
		}
		const refuted = d.refutedByEntryId !== undefined && byId.has(d.refutedByEntryId) ? d.refutedByEntryId : undefined;
		const successor = d.supersededBy !== undefined && decisionIds.has(d.supersededBy) ? d.supersededBy : undefined;
		const retired = refuted !== undefined || successor !== undefined;
		const status = retired ? "superseded" : d.status === "superseded" ? (known?.status ?? "active") : d.status;
		return [clean({ ...d, id: known?.id ?? d.id, status, refutedByEntryId: refuted, supersededBy: successor })];
	});

	const failures = list(raw.failures).flatMap((f): FailureRecord[] => {
		if (!isValidFailure(f)) return [];
		const fromSource = state.failures.filter((k) => k.sourceEntryId === f.sourceEntryId);
		const known = sameAs(state.failures, f, (x) => x.approach) ?? (fromSource.length === 1 ? fromSource[0] : undefined);
		const kind = kindOf(f.sourceEntryId);
		// Only something that ran can fail: an assistant message alone is a proposal or a claim.
		if (!known && kind !== "tool-result" && kind !== "bash-execution" && kind !== "user") return [];
		const resolvedBy = f.resolvedBy !== undefined && byId.has(f.resolvedBy) ? f.resolvedBy : undefined;
		return [clean({ ...f, id: known?.id ?? f.id, resolvedBy })];
	});

	const tasks = list(raw.tasks).flatMap((t): TaskRecord[] => {
		if (!isValidTask(t)) return [];
		const known = sameAs(state.tasks, t, (x) => x.title);
		if (!known) {
			const source = byId.get(t.sourceEntryId);
			if (!source || (source.kind === "tool-result" && source.toolName !== "todo")) return [];
			return [t];
		}
		const done = t.status === "done" && t.doneEntryId !== undefined && byId.has(t.doneEntryId);
		return done ? [{ ...known, status: "done", doneEntryId: t.doneEntryId }] : [];
	});

	return { version: PI_CONTEXT_SCHEMA_VERSION, origin: "tracker", throughEntryId, rules, decisions, failures, tasks };
}

// ---------------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function text(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

/** `phrase` as whole words, so a short choice does not match inside another word. */
function containsPhrase(body: string, phrase: string): boolean {
	const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u").test(body);
}

function norm(value: string): string {
	return value.toLowerCase().replace(/\s+/g, " ").replace(/[.!;]+$/, "").trim();
}

/** Drops `undefined` properties so folded records compare equal after a JSON round trip. */
function clean<T extends object>(record: { [K in keyof T]: T[K] | undefined }): T {
	return Object.fromEntries(Object.entries(record).filter(([, v]) => v !== undefined)) as T;
}

function uniqueBy<T>(items: readonly T[], key: (item: T) => string): T[] {
	return [...new Map(items.map((i) => [key(i), i])).values()];
}

function stableStringify(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	if (!isRecord(value)) return JSON.stringify(value) ?? "null";
	const keys = Object.keys(value).sort().filter((k) => value[k] !== undefined);
	return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

function shortHash(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 16);
}
