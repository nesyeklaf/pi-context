/** Output filter, nested-call extraction and visible-only delta reads. Pure functions: the raw log stays untouched. */
import { posix } from "node:path";
import { DEFAULT_CONFIG } from "./policy.ts";
import type { ContextConfig, LogEntry, NestedCallInfo, ToolCallRef } from "./types.ts";

type Dict = Record<string, unknown>;
const isDict = (value: unknown): value is Dict => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): Dict[] => (Array.isArray(value) ? value.filter(isDict) : []);

/** Forward slashes, no dot segments, upper-case drive letter. Relative paths stay relative without a `cwd`. */
export function normalizeFilePath(path: string, cwd?: string): string {
	let full = path.trim().replace(/\\/g, "/");
	if (cwd && !/^([a-z]:)?\//i.test(full)) full = `${cwd.replace(/\\/g, "/")}/${full}`;
	// posix.normalize would turn the UNC prefix "//server" into "/server".
	const normalized = (/^\/\/[^/]/.test(full) ? "/" : "") + posix.normalize(full);
	const trimmed = /^([a-z]:)?\/$/i.test(normalized) ? normalized : normalized.replace(/\/$/, "");
	return trimmed.replace(/^[a-z]:/, (drive) => drive.toUpperCase());
}

/** Codemode stores arguments as JSON cut for display, so the short fields are recovered from invalid JSON. */
function parseArgs(raw: unknown): Dict | undefined {
	if (isDict(raw)) return raw;
	if (typeof raw !== "string") return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === "string" ? parseArgs(parsed) : isDict(parsed) ? parsed : undefined;
	} catch {
		const fields = raw.matchAll(/"(path|file_path|command)":("(?:[^"\\]|\\.)*")/g);
		const found = Object.fromEntries([...fields].reverse().map(([, key, value]) => [key, JSON.parse(value ?? '""')]));
		return Object.keys(found).length > 0 ? found : undefined;
	}
}

/**
 * Calls made inside a Pi tool result, from `nestedCalls` or else codemode's `details.calls`. `output` stays unset:
 * Pi records none, and the parent text does not say which call printed what.
 */
export function extractNestedCalls(toolResult: unknown): NestedCallInfo[] {
	if (!isDict(toolResult)) return [];
	const { nestedCalls, details } = toolResult;
	const shown = list(isDict(details) ? details.calls : undefined);
	const recorded = list(isDict(nestedCalls) ? nestedCalls.calls : nestedCalls);
	return (recorded.length > 0 ? recorded : shown).map((call, index) => {
		// Pi drops oversized arguments from its record. The display copy still starts with the path or command.
		const args = parseArgs(call.arguments ?? call.args) ?? parseArgs(shown.find(({ id }) => id === call.id)?.args);
		return {
			toolCallId: String(call.id ?? call.toolCallId ?? index),
			toolName: String(call.name ?? call.toolName ?? "unknown"),
			status: call.status === "ok" || call.status === "error" ? call.status : "unfinished",
			...(args ? { args } : {}),
		};
	});
}

export function callPath({ args }: { readonly args?: ToolCallRef["args"] }): string | undefined {
	const path = args?.path ?? args?.file_path;
	return typeof path === "string" && path !== "" ? path : undefined;
}

/** The tool call behind a tool result, followed by the calls it made itself. */
export function entryCalls(entry: LogEntry): NestedCallInfo[] {
	if (entry.kind !== "tool-result") return [];
	const { toolCallId = entry.id, toolName = "unknown", args, isError, nestedCalls = [] } = entry;
	return [{ toolCallId, toolName, ...(args ? { args } : {}), status: isError ? "error" : "ok" }, ...nestedCalls];
}

const isSlice = (args: ToolCallRef["args"] | undefined): boolean =>
	args?.limit !== undefined || (args?.offset !== undefined && args.offset !== 1);

export interface FileActivity {
	/** Normalized, in order of first use. A file that was read and changed is in both lists. */
	readFiles: string[];
	modifiedFiles: string[];
	/** Entry id of the newest full read. A slice does not replace what a full read showed. */
	latestReadByPath: Map<string, string>;
}

export function collectFileActivity(entries: readonly LogEntry[], cwd?: string): FileActivity {
	const read = new Set<string>();
	const modified = new Set<string>();
	const latestReadByPath = new Map<string, string>();
	for (const entry of entries) {
		for (const call of entryCalls(entry)) {
			const raw = callPath(call);
			if (raw === undefined || call.status !== "ok") continue;
			const path = normalizeFilePath(raw, cwd);
			if (call.toolName === "edit" || call.toolName === "write") modified.add(path);
			if (call.toolName !== "read") continue;
			read.add(path);
			if (!isSlice(call.args)) latestReadByPath.set(path, entry.id);
		}
	}
	return { readFiles: [...read], modifiedFiles: [...modified], latestReadByPath };
}

export type FilterConfig = Pick<ContextConfig, "outputFilterThresholdChars" | "outputFilterMaxChars">;

const OMITTED = "[omitted lines ";
const countNewlines = (text: string): number => text.split("\n").length - 1;
const splitsPair = (text: string, at: number): boolean => /^[\uDC00-\uDFFF]/.test(text.charAt(at));

/**
 * Head and tail of an oversized output. The marker names the omitted 1-based lines of the raw entry. Cuts fall on line
 * ends unless a line is too long for that; a line shown only in part counts as omitted.
 */
export function filterOutput(
	text: string,
	entryId: string,
	config: FilterConfig,
): { text: string; filtered: boolean; omittedLines: number } {
	const { outputFilterThresholdChars: threshold, outputFilterMaxChars: max } = config;
	if (text.length <= Math.max(threshold, max)) return { text, filtered: false, omittedLines: 0 };

	const half = Math.floor(max / 2);
	let headEnd = half > 0 ? text.lastIndexOf("\n", half - 1) + 1 : 0;
	if (headEnd < half / 2) headEnd = splitsPair(text, half) ? half - 1 : half;
	let tailStart = text.indexOf("\n", text.length - half - 1) + 1;
	if (tailStart === 0 || tailStart > text.length - half / 2) tailStart = text.length - half;
	if (splitsPair(text, tailStart)) tailStart++;

	const head = text.slice(0, headEnd);
	const cutInHead = head !== "" && !head.endsWith("\n");
	const cutInTail = text[tailStart - 1] !== "\n";
	const startLine = countNewlines(head) + 1;
	const endLine = countNewlines(text.slice(0, tailStart)) + (cutInTail ? 1 : 0);
	const column = cutInHead ? ` startColumn=${headEnd - head.lastIndexOf("\n")}` : "";
	const partial = cutInHead || cutInTail ? ", first or last of them partly shown" : "";
	const marker =
		`${OMITTED}${startLine}-${endLine} of ${countNewlines(text) + 1}, ${tailStart - headEnd} chars${partial}; use ` +
		`history_read entryId=${entryId} startLine=${startLine} endLine=${endLine}${column} or history_search]`;
	return {
		text: `${head}${cutInHead ? "\n" : ""}${marker}\n${text.slice(tailStart)}`,
		filtered: true,
		omittedLines: endLine - startLine + 1,
	};
}

const UNCHANGED = "[unchanged: ";
const DELTA = "[delta: ";
const DEFAULT_MAX_BASELINE = DEFAULT_CONFIG.outputFilterThresholdChars;
const MAX_DIFF_CELLS = 250_000;

/** Longest-common-subsequence diff of the lines between the common start and end. Undefined when too large. */
function diffLines(before: readonly string[], after: readonly string[]): string[] | undefined {
	let start = 0;
	while (start < before.length && start < after.length && before[start] === after[start]) start++;
	let [endA, endB] = [before.length, after.length];
	while (endA > start && endB > start && before[endA - 1] === after[endB - 1]) [endA, endB] = [endA - 1, endB - 1];
	const [a, b] = [before.slice(start, endA), after.slice(start, endB)];
	if (a.length * b.length > MAX_DIFF_CELLS) return undefined;
	const width = b.length + 1;
	const common = new Uint32Array((a.length + 1) * width);
	const at = (i: number, j: number): number => common[i * width + j] ?? 0;
	for (let i = a.length - 1; i >= 0; i--)
		for (let j = b.length - 1; j >= 0; j--)
			common[i * width + j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
	const out: string[] = [];
	for (let i = 0, j = 0; i < a.length || j < b.length; ) {
		if (i < a.length && j < b.length && a[i] === b[j]) [i, j] = [i + 1, j + 1];
		else if (i < a.length && (j === b.length || at(i + 1, j) >= at(i, j + 1))) out.push(`-${start + ++i}| ${a[i - 1]}`);
		else out.push(`+${start + ++j}| ${b[j - 1]}`);
	}
	return out;
}

export interface VisibleDeltaReadInput {
	readonly path: string;
	readonly text: string;
	readonly entryId: string;
	/** Raw, unpruned entries in log order. Only those before `entryId` can be a baseline. */
	readonly visibleEntries: readonly LogEntry[];
	readonly cwd?: string | undefined;
	/** Longer outputs were shown filtered, so they are no baseline. */
	readonly maxBaselineChars?: number;
}

/** Shortens a repeated full read against the newest visible read of the same path, else returns `text` unchanged. */
export function applyVisibleDeltaRead(input: VisibleDeltaReadInput): { text: string; isDelta: boolean } {
	const { path, text, entryId, visibleEntries, cwd, maxBaselineChars: maxChars = DEFAULT_MAX_BASELINE } = input;
	const target = normalizeFilePath(path, cwd);
	const own = visibleEntries.findIndex(({ id }) => id === entryId);
	const full = { text, isDelta: false };
	if (isSlice(visibleEntries[own]?.args)) return full;
	const readsTarget = (call: NestedCallInfo): boolean =>
		call.toolName === "read" && call.status === "ok" && normalizeFilePath(callPath(call) ?? "", cwd) === target;
	const delta = (result: string) =>
		result.length < Math.min(text.length / 2, maxChars) ? { text: result, isDelta: true } : full;

	for (let i = (own < 0 ? visibleEntries.length : own) - 1; i >= 0; i--) {
		const entry = visibleEntries[i];
		if (!entry || entry.text.length > maxChars || entry.text.includes(OMITTED)) continue;
		const [direct, ...nested] = entryCalls(entry);
		const same = delta(`${UNCHANGED}${path} is identical to the read in entry ${entry.id} above]`);
		// A script may print anything, so a nested read counts only when this exact text is in the parent output.
		const escaped = nested.some(readsTarget) ? JSON.stringify(text).slice(1, -1) : undefined;
		if (escaped !== undefined && (entry.text.includes(text) || entry.text.includes(escaped))) return same;
		if (!direct || !readsTarget(direct) || isSlice(direct.args) || entry.imageCount) continue;
		if (entry.text === text) return same;
		const changes = diffLines(entry.text.split("\n"), text.split("\n"));
		const note = `${DELTA}${path} against the read in entry ${entry.id} above. "-" old, "+" new, rest unchanged]`;
		return changes ? delta([note, ...changes].join("\n")) : full;
	}
	return full;
}

/** What the model sees of an unpruned tool result. Depends only on earlier visible entries, so it is cache-stable. */
export function projectToolResult(
	entry: LogEntry,
	visibleEntries: readonly LogEntry[],
	config: FilterConfig,
	cwd?: string,
): string {
	const path = entry.toolName === "read" && !entry.isError && !entry.imageCount ? callPath(entry) : undefined;
	if (path !== undefined) {
		const source = { path, text: entry.text, entryId: entry.id, visibleEntries, cwd };
		const read = applyVisibleDeltaRead({ ...source, maxBaselineChars: config.outputFilterThresholdChars });
		if (read.isDelta) return read.text;
	}
	return filterOutput(entry.text, entry.id, config).text;
}
