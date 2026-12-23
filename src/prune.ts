/** Stage-1 pruning: old tool results become one-line stubs. System, user and assistant entries are never touched. */
import { estimateMessageTokens } from "./policy.ts";
import { callPath, collectFileActivity, entryCalls, normalizeFilePath, projectToolResult } from "./read.ts";
import type { FilterConfig } from "./read.ts";
import {
	type ContextConfig,
	type LogEntry,
	type NestedCallInfo,
	PI_CONTEXT_SCHEMA_VERSION,
	type PruneCut,
	type PrunedEntry,
	type TokenCalibration,
} from "./types.ts";

/** A stub costs up to about 60 tokens, so smaller results are not worth hiding. */
const MIN_PRUNABLE_TOKENS = 150;
const MAX_TARGET_CHARS = 80;

/** Calibrated tokens of the raw entry, including the arguments of the tool calls an assistant message makes. */
export function entryTokens(entry: LogEntry, cal: TokenCalibration): number {
	const calls = entry.toolCalls?.map(({ toolName, args }) => toolName + JSON.stringify(args)).join("") ?? "";
	return estimateMessageTokens(entry.text + calls, cal, entry.imageCount);
}

const callCommand = ({ args }: Pick<NestedCallInfo, "args">): string | undefined =>
	typeof args?.command === "string" ? args.command : undefined;

/** What a call worked on, as the model wrote it. A codemode result is described by the calls it made. */
function describeTarget(entry: LogEntry): string {
	const [own, ...nested] = entryCalls(entry);
	const describe = (call: NestedCallInfo) => callPath(call) ?? callCommand(call);
	const direct = own && describe(own);
	const inner = nested.map((call) => [call.toolName, describe(call)].filter(Boolean).join(" ")).join(", ");
	const text = (direct ?? (inner || String(entry.args?.query ?? entry.args?.pattern ?? ""))).replace(/\s+/g, " ").trim();
	return text.length > MAX_TARGET_CHARS ? `${text.slice(0, MAX_TARGET_CHARS).replace(/[\uD800-\uDBFF]$/, "")}...` : text;
}

/** Built from the stored token count and the immutable log entry only, so it never changes after the cut. */
export function formatPrunedStub(pruned: PrunedEntry, entry: LogEntry): string {
	const label = [entry.toolName ?? "tool", describeTarget(entry)].filter(Boolean).join(" ");
	const hint = `use history_read entryId=${pruned.entryId} or history_search`;
	return `[pruned ${label}: ~${pruned.tokens} tokens; ${hint}]`;
}

/** Tool plus file path, or the command without pipes and redirects. Tools with neither are matched by name alone. */
function callKey(call: NestedCallInfo, cwd?: string): string {
	const path = callPath(call);
	const command = callCommand(call)?.replace(/\s(?:\d?>|\|(?!\|)).*$/s, "").replace(/\s+/g, " ").trim();
	return [call.toolName, path === undefined ? command : normalizeFilePath(path, cwd)].filter(Boolean).join(" ");
}

/** A success resolves a failure with the same key, or with a narrower command: "npm test" resolves "npm test a.ts". */
function findUnresolvedErrors(entries: readonly LogEntry[], cwd?: string): string[] {
	const succeededLater = new Set<string>();
	const unresolved: string[] = [];
	const isResolved = (key: string): boolean => {
		const words = key.split(" ");
		return words.some((_, i) => (i > 0 || words.length === 1) && succeededLater.has(words.slice(0, i + 1).join(" ")));
	};
	for (const entry of entries.toReversed()) {
		const calls = entryCalls(entry);
		if (entry.isError) {
			// A failed script is resolved once the calls that failed inside it succeed.
			const failedInside = calls.slice(1).filter(({ status }) => status === "error");
			const failed = failedInside.length > 0 ? failedInside : calls.slice(0, 1);
			if (!failed.every((call) => isResolved(callKey(call, cwd)))) unresolved.push(entry.id);
		}
		for (const call of calls) if (call.status === "ok") succeededLater.add(callKey(call, cwd));
	}
	return unresolved;
}

/** Start of the recent tail: last `tailTurns` user turns (capped at 2x `tailTokens`) or newest `tailTokens`. */
export function findTailStart(
	entries: readonly LogEntry[],
	config: Pick<ContextConfig, "tailTokens" | "tailTurns">,
	cal: TokenCalibration,
): number {
	let byTokens = entries.length;
	let capStart = entries.length;
	const maxTurnTokens = config.tailTokens > 0 ? config.tailTokens * 2 : Number.POSITIVE_INFINITY;
	for (let tokens = 0, i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry) tokens += entryTokens(entry, cal);
		if (tokens <= config.tailTokens) byTokens = i;
		if (tokens <= maxTurnTokens) capStart = i;
		else break;
	}
	const turns = entries.flatMap(({ kind }, index) => (kind === "user" ? [index] : []));
	const byTurns = config.tailTurns > 0 ? turns.slice(-config.tailTurns)[0] : undefined;
	return Math.min(byTokens, Math.max(capStart, byTurns ?? entries.length));
}

export function findProtectedEntryIds(
	entries: readonly LogEntry[],
	config: Pick<ContextConfig, "tailTokens" | "tailTurns">,
	cal: TokenCalibration,
	cwd?: string,
): Set<string> {
	const chat = entries.filter(({ kind }) => kind === "system" || kind === "user" || kind === "assistant");
	const tail = entries.slice(findTailStart(entries, config, cal));
	return new Set([...[...chat, ...tail].map(({ id }) => id), ...findUnresolvedErrors(entries, cwd)]);
}

export interface PrunePlanInput {
	/** Raw entries of the active branch after the last handoff cut, in log order. */
	readonly entries: readonly LogEntry[];
	readonly alreadyPruned: readonly PrunedEntry[];
	readonly config: Pick<ContextConfig, "tailTokens" | "tailTurns"> & FilterConfig;
	readonly cal: TokenCalibration;
	readonly cwd?: string;
}

export interface PrunePlan {
	readonly newlyPruned: PrunedEntry[];
	/** Net change of the visible prompt: stub costs and re-expanded delta reads are already subtracted. */
	readonly totalSavingsTokens: number;
	readonly remainingVisibleTokens: number;
	/** Part of the remainder no Stage-1 prune can remove: everything but small old tool results. */
	readonly baseFloorTokens: number;
}

/** The entries as the model sees them. Model view and plan must share this, or the savings are wrong. */
export function projectEntries(
	entries: readonly LogEntry[],
	pruned: readonly PrunedEntry[],
	config: FilterConfig,
	cwd?: string,
): LogEntry[] {
	const stubs = new Map(pruned.map((item) => [item.entryId, item]));
	const visible = entries.filter(({ id }) => !stubs.has(id));
	return entries.map((entry) => {
		const stub = stubs.get(entry.id);
		if (stub) return { ...entry, text: formatPrunedStub(stub, entry), imageCount: 0 };
		return entry.kind === "tool-result" ? { ...entry, text: projectToolResult(entry, visible, config, cwd) } : entry;
	});
}

export function planToolPrune({ entries, alreadyPruned, config, cal, cwd }: PrunePlanInput): PrunePlan {
	const before = projectEntries(entries, alreadyPruned, config, cwd);
	const keep = findProtectedEntryIds(before, config, cal, cwd);
	const stubbed = new Set(alreadyPruned.map(({ entryId }) => entryId));
	const { latestReadByPath } = collectFileActivity(entries, cwd);
	const seen = new Set<string>();
	const newlyPruned: PrunedEntry[] = [];
	for (const entry of entries) {
		seen.add(entry.id);
		const tokens = entryTokens(entry, cal);
		if (entry.kind !== "tool-result" || keep.has(entry.id) || stubbed.has(entry.id) || tokens < MIN_PRUNABLE_TOKENS) continue;
		const reads = entryCalls(entry).filter(({ toolName, status }) => toolName === "read" && status === "ok");
		const newest = reads.map((call) => latestReadByPath.get(normalizeFilePath(callPath(call) ?? "", cwd)));
		const superseded = newest.length > 0 && newest.every((id) => id !== undefined && !seen.has(id));
		newlyPruned.push({ entryId: entry.id, tokens, reason: superseded ? "superseded" : "old" });
	}
	for (const { entryId } of newlyPruned) stubbed.add(entryId);
	const after = projectEntries(entries, [...alreadyPruned, ...newlyPruned], config, cwd);
	const sum = (list: readonly LogEntry[]): number => list.reduce((total, entry) => total + entryTokens(entry, cal), 0);
	const remainingVisibleTokens = sum(after);
	return {
		newlyPruned,
		totalSavingsTokens: sum(before) - remainingVisibleTokens,
		remainingVisibleTokens,
		baseFloorTokens: sum(after.filter(({ id, kind }) => kind !== "tool-result" || keep.has(id) || stubbed.has(id))),
	};
}

export type PruneCutInput = Omit<PruneCut, "version" | "kind" | "pruned" | "tokensAfter"> & { readonly plan: PrunePlan };

/** Lists only what this cut adds, so undoing it leaves earlier cuts in place. */
export function buildPruneCut({ plan, ...base }: PruneCutInput): PruneCut {
	const tokensAfter = base.tokensBefore - plan.totalSavingsTokens;
	return { version: PI_CONTEXT_SCHEMA_VERSION, kind: "prune", ...base, tokensAfter, pruned: plan.newlyPruned };
}
