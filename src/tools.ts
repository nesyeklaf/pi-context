/** Pure logic of history_search, history_read and notebook. Nothing here touches the system prompt or the raw log. */
import type { LogEntry, NotebookRecord, ToolCallRef } from "./types.ts";
import { PI_CONTEXT_SCHEMA_VERSION, PI_CONTEXT_TOOLS } from "./types.ts";

/** startLine and startColumn (1-indexed) locate the snippet for history_read. */
export interface HistorySearchHit extends Pick<LogEntry, "kind" | "toolName"> {
	readonly entryId: string;
	readonly index: number;
	readonly score: number;
	readonly snippet: string;
	readonly lineCount: number;
	readonly startLine: number;
	readonly startColumn: number;
}
export type HistorySearchResult = { query: string; hits: readonly HistorySearchHit[]; totalMatches: number };
/** content is the exact slice. text is what the tool returns: the slice, its position and the call that continues it. */
export type HistoryReadResult = { found: boolean; content: string; text: string; totalLines: number };
export type NotebookState = { readonly content: string; readonly bytes: number; readonly updatedAt: number | null };

const SELF = `(?:${PI_CONTEXT_TOOLS.SEARCH}|${PI_CONTEXT_TOOLS.READ})`;
const SELF_SPAN = new RegExp(`\\b${SELF}\\s*[({][^\\n]*?(?:[)}]+|$)`, "gm");
const SELF_NAME = new RegExp(`\\b${SELF}\\b`);
const isSelfCall = ({ toolName, args }: ToolCallRef): boolean =>
	SELF_NAME.test(toolName) || (toolName.endsWith("codemode") && SELF_NAME.test(JSON.stringify(args)));
/** Keeps length and line breaks, so positions in masked text are valid in the original. */
const blank = (text: string): string => text.replace(/[^\n]/g, " ");
const clamp = (value: number, max = Infinity): number => Math.min(max, Math.max(1, Math.floor(value)));
/** Providers reject half of a surrogate pair. */
const trimHalfPairs = (text: string): string => text.replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
const readHint = (entryId: string, line: number, column: number): string =>
	`history_read entryId=${entryId} startLine=${line}${column > 1 ? ` startColumn=${column}` : ""}`;
/** JSON with real line breaks, so scripts and file contents keep their lines. */
const renderArgs = (args: ToolCallRef["args"] = {}): string =>
	JSON.stringify(args).replace(/\\([nt"\\])/g, (_, c: string) => ({ n: "\n", t: "\t" })[c] ?? c);

/** The text history_read shows. Search uses the masked form, which has the same line numbers. */
function render(entry: LogEntry, mask = false): string {
	const text = mask && entry.kind === "assistant" ? entry.text.replace(SELF_SPAN, blank) : entry.text;
	const calls = (entry.toolCalls ?? []).map((call) => {
		const line = `[call ${call.toolName}] ${renderArgs(call.args)}`;
		return mask && isSelfCall(call) ? blank(line) : line;
	});
	return [...(text ? [text] : []), ...calls].join("\n");
}

/** Empty for output of earlier searches. A script's other output stays searchable if it can be separated. */
function searchableText(entry: LogEntry, selfCallIds: ReadonlySet<string>): string {
	if (entry.kind !== "tool-result") return render(entry, true);
	const nested = entry.nestedCalls ?? [];
	if (SELF_NAME.test(entry.toolName ?? "") || (!nested.length && selfCallIds.has(entry.toolCallId ?? ""))) return "";
	const outputs = nested.filter((call) => SELF_NAME.test(call.toolName)).map((call) => call.output);
	if (outputs.some((output) => !output || !entry.text.includes(output))) return "";
	return outputs.reduce<string>((text, output) => text.replaceAll(output ?? "", blank), entry.text);
}

/** Emits each word, path or number, then its path suffixes and its parts (whole = false). */
function eachToken(source: string, emit: (token: string, at: number, whole: boolean) => void): void {
	// "\n" can be an escaped line break or the start of a Windows path segment, so both readings are indexed.
	for (const text of /\\[nrt]/.test(source) ? [source, source.replace(/\\[nrt]/g, "  ")] : [source])
		for (const { 0: raw, index } of text.matchAll(/[\p{L}\p{N}_]+(?:[-./\\]+[\p{L}\p{N}_]+)*/gu)) {
			const word = raw.replace(/\\+/g, "/").replace(/(?<=\d)_(?=\d)/g, "");
			emit(word.toLowerCase(), index, true);
			const suffixes = [...word.matchAll(/\//g)].map((slash) => word.slice(slash.index + 1));
			const parts = word.split(/[^\p{L}\p{N}]+|(?<=[\p{Ll}\p{N}])(?=\p{Lu})/u).filter((part) => part && part !== word);
			for (const token of [...suffixes, ...parts]) emit(token.toLowerCase(), index, false);
		}
}

const normalize = (text: string): string => text.toLowerCase().replace(/\\/g, "/");

/** BM25 over the raw log. Earlier history_search and history_read calls and results never match. */
export function historySearch(
	entries: readonly LogEntry[],
	params: { query: string; limit?: number; role?: "all" | "user" | "assistant" | "tool" },
): HistorySearchResult {
	const { query, limit = 8, role = "all" } = params;
	const searched = role === "all" ? ["user", "assistant", "tool-result", "other"] : [role === "tool" ? "tool-result" : role];
	const phrase = normalize(query.trim());
	const terms = new Map<string, number>();
	eachToken(query, (token, _, whole) => terms.set(token, whole ? 1 : (terms.get(token) ?? 0.3)));
	const selfCallIds = new Set(entries.flatMap((e) => (e.toolCalls ?? []).filter(isSelfCall).map((c) => c.toolCallId)));
	const docs = entries.flatMap((entry, index) => {
		const text = searched.includes(entry.kind) ? searchableText(entry, selfCallIds) : "";
		if (!text.trim()) return [];
		const counts = new Map<string, number>();
		let length = 0;
		// A result is also found by the path or command that produced it.
		eachToken(selfCallIds.has(entry.toolCallId ?? "") ? text : `${text}\n${renderArgs(entry.args)}`, (token) => {
			length++;
			if (terms.has(token)) counts.set(token, (counts.get(token) ?? 0) + 1);
		});
		return [{ entry, index, text, counts, length, exact: phrase !== "" && normalize(text).includes(phrase) }];
	});
	const averageLength = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;
	for (const [term, weight] of terms) {
		const df = docs.filter((doc) => doc.counts.has(term)).length;
		terms.set(term, weight * Math.log(1 + (docs.length - df + 0.5) / (df + 0.5)));
	}
	const ranked = docs
		.map((doc) => {
			// k1 = 1.2, b = 0.3. The length ratio is capped, or a fact inside one very long output would rank last.
			const norm = 1.2 * (0.7 + 0.3 * Math.min(4, doc.length / averageLength));
			let score = doc.exact ? 1 : 0;
			for (const [term, n] of doc.counts) score += ((terms.get(term) ?? 0) * n * (doc.exact ? 3.3 : 2.2)) / (n + norm);
			return { ...doc, score };
		})
		.filter((doc) => doc.score > 0)
		.sort((a, b) => b.score - a.score || b.index - a.index);
	const hits = ranked.slice(0, clamp(limit, 20)).map(({ entry, index, text, score }): HistorySearchHit => {
		const lines = text.split("\n");
		const { line, column } = locate(lines, terms, phrase);
		// A snippet has 300 characters. Deep inside a long line it starts shortly before the match.
		const startColumn = column > 150 ? column - 80 : 1;
		const snippet = trimHalfPairs(lines.slice(line - 1).join("\n").slice(startColumn - 1, startColumn + 299)).trim();
		const { id: entryId, kind, toolName } = entry;
		return { entryId, index, kind, toolName, score, snippet, lineCount: lines.length, startLine: line, startColumn };
	});
	return { query, hits, totalMatches: ranked.length };
}

/** The line that matches the query best, and the column of its strongest match. */
function locate(lines: readonly string[], weights: ReadonlyMap<string, number>, phrase: string) {
	let best = { line: 1, column: 1, score: 0 };
	for (const [i, text] of lines.entries()) {
		const exactAt = phrase ? normalize(text).indexOf(phrase) : -1;
		let [score, top, column] = exactAt >= 0 ? [100, Infinity, exactAt + 1] : [0, 0, 1];
		const seen = new Set<string>();
		eachToken(text, (token, at) => {
			const weight = seen.has(token) ? 0 : (weights.get(token) ?? 0);
			if (weight > 0) seen.add(token);
			score += weight;
			if (weight > top) [top, column] = [weight, at + 1];
		});
		if (score > best.score) best = { line: i + 1, column, score };
	}
	return best;
}

export function formatSearchResult({ query, hits, totalMatches }: HistorySearchResult): string {
	if (hits.length === 0) return `No match for "${query}". Try an exact path, identifier or error text.`;
	const blocks = hits.map((hit, i) => {
		const source = `${i + 1}. ${hit.toolName ?? hit.kind}, ${hit.lineCount} lines, score ${hit.score.toFixed(2)}`;
		return [source, readHint(hit.entryId, hit.startLine, hit.startColumn), hit.snippet.replace(/^/gm, "> ")].join("\n");
	});
	return [`${hits.length} of ${totalMatches} matches for "${query}":`, ...blocks].join("\n\n");
}

/** startColumn applies to the first line only. */
export function historyRead(
	entries: readonly LogEntry[],
	params: { entryId: string; startLine?: number; endLine?: number; startColumn?: number; maxChars?: number },
): HistoryReadResult {
	const { entryId, startLine = 1, endLine = Infinity, startColumn = 1, maxChars = 8_000 } = params;
	const entry = entries.find((e) => e.id === entryId);
	if (!entry) return { found: false, content: "", text: `Entry "${entryId}" not found in the session log.`, totalLines: 0 };
	const lines = render(entry).split("\n");
	const totalLines = lines.length;
	const [from, column] = [clamp(startLine), clamp(startColumn)];
	const columns = lines[from - 1]?.length ?? -1;
	const outside = `Out of range: entry ${entryId} has ${totalLines} lines, line ${from} has ${Math.max(0, columns)} columns.`;
	if (columns < 0 || column > Math.max(1, columns)) return { found: true, content: "", text: outside, totalLines };

	const body = lines.slice(from - 1, Math.max(from, endLine)).join("\n").slice(column - 1);
	let end = Math.max(2, clamp(maxChars, 32_000));
	if (end < body.length && /[\uD800-\uDBFF]/.test(body.charAt(end - 1))) end--;
	const content = trimHalfPairs(body.slice(0, end));
	const shown = body.slice(0, end).split("\n");
	const last = from + shown.length - 1;
	const head = `[entry ${entryId}, ${entry.toolName ?? entry.kind}, lines ${from}-${last} of ${totalLines}]\n${content}`;
	const nextColumn = (shown.length === 1 ? column : 1) + (shown.at(-1)?.length ?? 0);
	const cutInLine = end < body.length && body[end] !== "\n";
	if (!cutInLine && last >= totalLines) return { found: true, content, text: head, totalLines };
	const left = cutInLine ? `${(lines[last - 1]?.length ?? 0) - nextColumn + 1} columns of line ${last} and ` : "";
	const hint = cutInLine ? readHint(entryId, last, nextColumn) : readHint(entryId, last + 1, 1);
	const text = `${head}\n[${left}${totalLines - last} lines remain. Continue: ${hint}]`;
	return { found: true, content, text, totalLines };
}

/** The newest record wins. Records of other schema versions are skipped. */
export function foldNotebook(records: readonly NotebookRecord[]): NotebookState {
	const last = records.findLast((r) => r?.version === PI_CONTEXT_SCHEMA_VERSION && typeof r.content === "string");
	const content = last?.content ?? "";
	return { content, bytes: Buffer.byteLength(content), updatedAt: last?.timestamp ?? null };
}

/** The caller persists record with pi.appendEntry. Writing an empty string clears the notebook. */
export function applyNotebookAction(
	current: NotebookState,
	params: { action: "read" | "write" | "append"; content?: string },
	maxBytes = 4_096,
): { ok: boolean; text: string; record?: NotebookRecord } {
	const { action, content: input } = params;
	if (action === "read") return { ok: true, text: current.content || "(notebook is empty)" };
	if (input === undefined || (action === "append" && !input)) return { ok: false, text: `${action} needs content.` };
	const content = action === "append" && current.content ? `${current.content}\n${input}` : input;
	const bytes = Buffer.byteLength(content);
	if (bytes > maxBytes) return { ok: false, text: `Not saved: ${bytes} bytes exceed the limit of ${maxBytes}.` };
	const record: NotebookRecord = { version: PI_CONTEXT_SCHEMA_VERSION, timestamp: Date.now(), content };
	return { ok: true, text: `Notebook saved: ${bytes} of ${maxBytes} bytes.`, record };
}
