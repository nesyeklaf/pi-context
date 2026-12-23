/**
 * Read pipeline: exact-path delta reads [F2], on-arrival output filtering [F3] and codemode attribution [F4].
 *
 * Pure functions over text. Nothing here modifies the raw log.
 */

import { posix } from "node:path";
import type {
	CodemodeSection,
	CodemodeSplitResult,
	ContextConfig,
	DeltaReadResult,
	FileBaseline,
	LineChange,
	NestedCallInfo,
	OmittedSpan,
	OutputFilterResult,
} from "./types.ts";

// ---------------------------------------------------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Absolute, forward-slash, dot-segment-free key of a file. Lowercased for Windows paths, whose file system ignores case.
 * Directories are part of the key, so equal file names elsewhere never match.
 */
export function normalizeFilePath(path: string, cwd?: string): string {
	let full = path.replace(/\\/g, "/");
	if (cwd && !full.startsWith("/") && !/^[a-z]:\//i.test(full)) {
		full = `${cwd.replace(/\\/g, "/").replace(/\/+$/, "")}/${full}`;
	}
	const unc = full.startsWith("//");
	let normalized = posix.normalize(full);
	if (unc) normalized = `/${normalized}`;
	if (normalized.length > 1) normalized = normalized.replace(/\/$/, "");
	const windows = unc || /^[a-z]:/i.test(normalized) || process.platform === "win32";
	return windows ? normalized.toLowerCase() : normalized;
}

// ---------------------------------------------------------------------------------------------------------------------
// Output filtering
// ---------------------------------------------------------------------------------------------------------------------

export interface FilterOutputParams {
	readonly text: string;
	/** Anything but `true` disables truncation: the omitted lines could not be fetched again. */
	readonly rawPersisted?: boolean;
	readonly config: Pick<ContextConfig, "outputFilterThresholdChars" | "outputFilterMaxChars">;
	readonly toolName?: string;
	readonly isError?: boolean;
	readonly aborted?: boolean;
	/** Task-relevant strings, matched case-insensitively: the search pattern, a symbol, a test name. */
	readonly terms?: readonly string[];
	/** Line spans the caller asked for, 1-based and inclusive. */
	readonly requestedLines?: readonly OmittedSpan[];
	/** Padding that only keeps line numbers in step: never printed, and no omission of its own. */
	readonly paddingLines?: readonly OmittedSpan[];
}

const SEARCH_TOOLS = new Set(["grep", "find", "history_search", "web_search"]);
const MAX_LINE_CHARS = 1000;
const TAIL_LINES = 8;
const HEAD_LINES = 5;

const FAILURE_LINE =
	/^\s*(FAIL\b|[✗✕×✘❯]\s.*\b(fail|error)|[✗✕×✘]\s|not ok\b|Traceback\b|panic:|fatal:|error(\[\w+\])?:)|\b\w*(Error|Exception)\b\s*:|\b(error TS\d+|ERR!|ERROR|FAILED)\b|\b[1-9]\d* (failed|failing|errors?)\b/;
const FAILURE_DETAIL = /^(\s+|\s*(at |Expected|Received|Caused by|[-+] |❯ |\^))/;
const PASSING_LINE = /^\s*([✓✔]|PASS\b|ok\b)/;

/**
 * Keeps requested spans, term hits, failures (wherever they are) and the tail of an oversized output, and marks every
 * omitted span.
 */
export function filterOutput(params: FilterOutputParams): OutputFilterResult {
	const { text, config, aborted, isError } = params;
	const whole = (skippedReason?: OutputFilterResult["skippedReason"]): OutputFilterResult => ({
		// Pi's own error flag travels with a result; an abort has to be spelled out.
		text: aborted ? `${ABORTED_NOTE}\n${text}` : text,
		truncated: false,
		omitted: [],
		originalChars: text.length,
		keptChars: text.length,
		...(skippedReason ? { skippedReason } : {}),
	});
	if (text.length <= config.outputFilterThresholdChars) return whole();
	if (params.rawPersisted !== true) return whole("raw-not-persisted");

	const lines = text.split("\n");
	const isSearch = SEARCH_TOOLS.has(params.toolName ?? "");
	const terms = (params.terms ?? []).map((term) => term.toLowerCase()).filter((term) => term.length > 0);
	const matches = (line: string): boolean => {
		const lower = line.toLowerCase();
		return terms.some((term) => lower.includes(term));
	};

	const padding = new Set(
		(params.paddingLines ?? []).flatMap((s) => Array.from({ length: s.endLine - s.startLine + 1 }, (_, i) => s.startLine - 1 + i)),
	);
	const kept = new Set<number>();
	let used = 0;
	const keep = (index: number): void => {
		const line = lines[index];
		if (line === undefined || kept.has(index) || padding.has(index)) return;
		const cost = Math.min(line.length, MAX_LINE_CHARS) + 1;
		if (used + cost > config.outputFilterMaxChars) return;
		used += cost;
		kept.add(index);
	};

	for (const span of params.requestedLines ?? []) {
		for (let i = span.startLine - 1; i < span.endLine; i++) keep(i);
	}
	for (let i = lines.length - 1; i >= Math.max(0, lines.length - TAIL_LINES); i--) keep(i);
	const hits = lines.flatMap((line, i) => (matches(line) ? [i] : []));
	for (const i of hits) keep(i);
	// Bottom-up: the last failures of a long run are the ones most often missed.
	const failures = isSearch
		? []
		: lines.flatMap((line, i) => (FAILURE_LINE.test(line) && !PASSING_LINE.test(line) ? [i] : [])).reverse();
	for (const i of failures) keep(i);
	for (const i of failures) {
		keep(i - 1);
		keep(i - 2);
		for (let j = i + 1; j <= i + 12 && FAILURE_DETAIL.test(lines[j] ?? ""); j++) keep(j);
	}
	for (const i of hits) for (let j = i - 3; j <= i + 3; j++) keep(j);
	for (let i = 0; i < HEAD_LINES; i++) keep(i);
	// A failing log drops its passing noise. Everything else fills the remaining budget.
	if (failures.length === 0 || params.toolName === "read") {
		for (let i = 0; i < lines.length; i++) keep(i);
	}

	const omitted: OmittedSpan[] = [];
	const out: string[] = [];
	let keptChars = 0;
	let gapStart: number | null = null;
	const closeGap = (end: number): void => {
		if (gapStart === null) return;
		omitted.push({ startLine: gapStart + 1, endLine: end });
		out.push(`[... omitted lines ${gapStart + 1}-${end} (${end - gapStart} lines) ...]`);
		gapStart = null;
	};
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		if (padding.has(i)) continue;
		if (!kept.has(i)) {
			gapStart ??= i;
			continue;
		}
		closeGap(i);
		if (line.length > MAX_LINE_CHARS) {
			const lower = line.toLowerCase();
			const at = terms.map((term) => lower.indexOf(term)).find((index) => index >= 0) ?? 0;
			const from = Math.max(0, Math.min(at - MAX_LINE_CHARS / 2, line.length - MAX_LINE_CHARS));
			out.push(
				`${line.slice(from, from + MAX_LINE_CHARS)} [... line ${i + 1} clipped: ${line.length - MAX_LINE_CHARS} chars omitted ...]`,
			);
			omitted.push({ startLine: i + 1, endLine: i + 1 });
			keptChars += MAX_LINE_CHARS;
		} else {
			out.push(line);
			keptChars += line.length + 1;
		}
	}
	closeGap(lines.length);
	if (omitted.length === 0) return whole("nothing-disposable");

	const hiddenFailures = failures.filter((i) => !kept.has(i)).length;
	const header = [
		...(aborted ? [ABORTED_NOTE] : []),
		...(isError && !aborted ? ["[RUN FAILED: the tool reported an error. This is not a passing run.]"] : []),
		...(isSearch ? ["[PARTIAL SEARCH RESULTS: there are more results than shown. Do not treat this list as complete.]"] : []),
		`[TRUNCATED OUTPUT: ${kept.size} of ${lines.length} lines shown${
			hiddenFailures > 0 ? `, ${hiddenFailures} more failure lines omitted` : ""
		}. Omitted lines are in the raw log; fetch them with history_read (startLine/endLine), no re-run needed.]`,
	];
	return {
		text: [...header, ...out].join("\n"),
		truncated: true,
		omitted,
		originalChars: text.length,
		keptChars: Math.min(keptChars, text.length),
	};
}

const ABORTED_NOTE = "[RUN ABORTED: results are incomplete. This is not a passing run.]";

/** Exact lines of the raw output, 1-based. Out-of-range lines are left out. */
export function fetchOmittedSpan(rawText: string, startLine: number, lineCount: number): string {
	const from = Math.max(1, startLine);
	return rawText
		.split("\n")
		.slice(from - 1, Math.max(from - 1, startLine - 1 + lineCount))
		.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------
// Delta reads
// ---------------------------------------------------------------------------------------------------------------------

/** A baseline built from a delta is only usable while every read it builds on is still visible. */
export interface TrackedBaseline extends FileBaseline {
	readonly dependsOnEntryIds?: readonly string[];
}

export interface DeltaReadParams {
	readonly path: string;
	readonly cwd?: string;
	/** The content this read returned, without Pi's continuation notice (see `splitReadNotice`). */
	readonly content: string;
	/** 1-based, inclusive. Both absent for a full read; only `rangeStart` when the read ran to the end of the file. */
	readonly rangeStart?: number;
	readonly rangeEnd?: number;
	readonly baselines: readonly TrackedBaseline[];
	readonly visibleEntryIds: ReadonlySet<string>;
}

/** Separates the continuation notice Pi's `read` appends, which is not file content. */
export function splitReadNotice(text: string): { content: string; shownEnd?: number } {
	const notice =
		/\n*\[(?:Showing lines \d+-(\d+) of \d+[^\]]*|\d+ more lines in file\. )Use offset=(\d+) to continue\.\]\s*$/.exec(text);
	if (!notice) return { content: text };
	return { content: text.slice(0, notice.index), shownEnd: notice[1] ? Number(notice[1]) : Number(notice[2]) - 1 };
}

function toLines(content: string): string[] {
	const lines = content.split("\n");
	if (lines.length > 1 && lines.at(-1) === "") lines.pop();
	return lines;
}

/** FNV-1a. Only compares versions inside one process. */
function hashText(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
	return (hash >>> 0).toString(16);
}

interface Alignment {
	/** Indexes into the baseline and new lines. */
	readonly changes: readonly { type: LineChange["type"]; base: number; next: number }[];
	/** Baseline lines `[from, to)` the new lines correspond to. */
	readonly from: number;
	readonly to: number;
}

const MAX_DIFF_CELLS = 6_000_000;

/**
 * Line-level edit distance. With `freeStart`/`freeEnd`, baseline lines before or after the new lines cost nothing,
 * which places a slice inside its baseline even when earlier edits shifted the line numbers.
 */
function align(
	base: readonly string[],
	next: readonly string[],
	freeStart: boolean,
	freeEnd: boolean,
	expectedEnd: number,
): Alignment | null {
	const n = base.length;
	const m = next.length;
	const width = m + 1;
	if ((n + 1) * width > MAX_DIFF_CELLS) return null;
	const cost = new Int32Array((n + 1) * width);
	const at = (i: number, j: number): number => cost[i * width + j] as number;
	for (let j = 0; j <= m; j++) cost[j] = j;
	for (let i = 1; i <= n; i++) {
		cost[i * width] = freeStart ? 0 : i;
		for (let j = 1; j <= m; j++) {
			const substitute = at(i - 1, j - 1) + (base[i - 1] === next[j - 1] ? 0 : 1);
			cost[i * width + j] = Math.min(substitute, at(i - 1, j) + 1, at(i, j - 1) + 1);
		}
	}
	let to = n;
	if (freeEnd) {
		for (let i = 0; i <= n; i++) {
			const better = at(i, m) - at(to, m) || Math.abs(i - expectedEnd) - Math.abs(to - expectedEnd);
			if (better < 0) to = i;
		}
	}
	const changes: { type: LineChange["type"]; base: number; next: number }[] = [];
	let i = to;
	let j = m;
	while (j > 0 || (i > 0 && !freeStart)) {
		const same = i > 0 && j > 0 && base[i - 1] === next[j - 1];
		if (i > 0 && j > 0 && at(i, j) === at(i - 1, j - 1) + (same ? 0 : 1)) {
			if (!same) changes.push({ type: "modified", base: i - 1, next: j - 1 });
			i--;
			j--;
		} else if (i > 0 && at(i, j) === at(i - 1, j) + 1) {
			changes.push({ type: "deleted", base: i - 1, next: j });
			i--;
		} else {
			changes.push({ type: "added", base: i, next: j - 1 });
			j--;
		}
	}
	return { changes: changes.reverse(), from: i, to };
}

interface DeltaMatch {
	readonly result: DeltaReadResult;
	readonly normalizedPath: string;
	/** Set for a delta: the file as the model now knows it. */
	readonly update?: TrackedBaseline;
}

function matchBaseline(params: DeltaReadParams): DeltaMatch {
	const { content, rangeStart, rangeEnd, visibleEntryIds } = params;
	const normalizedPath = normalizeFilePath(params.path, params.cwd);
	const full = (reason: "no-baseline" | "not-covered"): DeltaMatch => ({
		normalizedPath,
		result: { mode: "full", text: content, reason },
	});
	const visible = params.baselines.filter(
		(baseline) =>
			baseline.normalizedPath === normalizedPath &&
			[baseline.entryId, ...(baseline.dependsOnEntryIds ?? [])].every((id) => visibleEntryIds.has(id)),
	);
	if (visible.length === 0) return full("no-baseline");

	const isSlice = rangeStart !== undefined || rangeEnd !== undefined;
	const start = rangeStart ?? 1;
	const base = visible.findLast(
		(baseline) =>
			(baseline.rangeStart === undefined && baseline.rangeEnd === undefined) ||
			(isSlice && start >= (baseline.rangeStart ?? 1) && rangeEnd !== undefined && rangeEnd <= (baseline.rangeEnd ?? 0)),
	);
	if (!base) return full("not-covered");

	const next = toLines(content);
	const baseStart = base.rangeStart ?? 1;
	const expectedEnd = start - baseStart + next.length;
	const alignment = align(base.lines, next, isSlice && start > 1, rangeEnd !== undefined, expectedEnd);
	if (!alignment) return full("not-covered");

	const changes: LineChange[] = alignment.changes.map((change) => ({
		type: change.type,
		line: change.type === "deleted" ? baseStart + change.base : start + change.next,
		text: (change.type === "deleted" ? base.lines[change.base] : next[change.next]) ?? "",
	}));
	const span = isSlice ? `lines ${start}-${start + next.length - 1} of ` : "";
	const previousStart = baseStart + alignment.from;
	const moved = isSlice && previousStart !== start ? ` They were at line ${previousStart} before.` : "";
	if (changes.length === 0) {
		return {
			normalizedPath,
			result: {
				mode: "unchanged",
				baselineEntryId: base.entryId,
				text: `[unchanged: ${span}${params.path} matches the read in entry ${base.entryId}.${moved}]`,
			},
		};
	}

	const sign = { added: "+", modified: "~", deleted: "-" } as const;
	const text = [
		`[delta of ${span}${params.path} against the read in entry ${base.entryId}: "+" added and "~" modified (new line numbers), "-" deleted (old line numbers). All other lines are unchanged.${moved}]`,
		...changes.map((change) => `${sign[change.type]} ${change.line}| ${change.text}`),
	].join("\n");
	const lines = [...base.lines.slice(0, alignment.from), ...next, ...base.lines.slice(alignment.to)];
	const merged = lines.join("\n");
	return {
		normalizedPath,
		result: { mode: "delta", text, baselineEntryId: base.entryId, changes },
		update: {
			...base,
			lines,
			content: merged,
			hash: hashText(merged),
			...(base.rangeEnd === undefined ? {} : { rangeEnd: baseStart + lines.length - 1 }),
			dependsOnEntryIds: [...(base.dependsOnEntryIds ?? []), base.entryId],
		},
	};
}

/**
 * What the model should see for a re-read: a note, a line-anchored diff, or the full content when no visible baseline of
 * this exact path covers the requested range.
 */
export function computeDeltaRead(params: DeltaReadParams): DeltaReadResult {
	return matchBaseline(params).result;
}

/**
 * The baselines after this read was shown as `computeDeltaRead` returned it. Append-only: a slice never replaces what an
 * earlier read showed. Pass `omitted` when the output filter left lines out, so they do not count as read.
 */
export function recordRead(
	params: DeltaReadParams & { readonly entryId: string; readonly omitted?: readonly OmittedSpan[] },
): TrackedBaseline[] {
	const { result, normalizedPath, update } = matchBaseline(params);
	if (result.mode === "unchanged") return [...params.baselines];
	if (update) return [...params.baselines, { ...update, entryId: params.entryId }];

	const all = toLines(params.content);
	const start = params.rangeStart ?? 1;
	const isSlice = params.rangeStart !== undefined || params.rangeEnd !== undefined;
	const baseline = (from: number, to: number, partial: boolean): TrackedBaseline => {
		const lines = all.slice(from, to);
		const content = lines.join("\n");
		return {
			normalizedPath,
			entryId: params.entryId,
			content,
			lines,
			hash: hashText(content),
			...(partial ? { rangeStart: start + from, rangeEnd: start + to - 1 } : {}),
		};
	};
	if (!params.omitted?.length) return [...params.baselines, baseline(0, all.length, isSlice)];

	const shown: TrackedBaseline[] = [];
	let from = 0;
	for (const span of [...params.omitted].sort((a, b) => a.startLine - b.startLine)) {
		if (span.startLine - 1 > from) shown.push(baseline(from, span.startLine - 1, true));
		from = Math.max(from, span.endLine);
	}
	if (from < all.length) shown.push(baseline(from, all.length, true));
	return [...params.baselines, ...shown];
}

// ---------------------------------------------------------------------------------------------------------------------
// Codemode attribution
// ---------------------------------------------------------------------------------------------------------------------

export interface SplitCodemodeParams {
	/** Text of the parent result: only what the script printed. */
	readonly parentText: string;
	/** Pi's nested call records, with the outputs captured from the nested `tool_result` events. */
	readonly nestedCalls?: readonly NestedCallInfo[];
	readonly nestedComplete?: boolean;
}

/** Shorter outputs ("ok", a number) match by accident, and hiding them saves nothing. */
const MIN_SECTION_CHARS = 16;
const DISTINCT_LINE_CHARS = 20;

function encodedCandidates(raw: string, body: string): string[] {
	const out = [body];
	const jsonRaw = JSON.stringify(raw);
	if (jsonRaw !== body) out.push(jsonRaw);
	const jsonBody = JSON.stringify(body);
	if (!out.includes(jsonBody)) out.push(jsonBody);
	const jsonInner = jsonBody.slice(1, -1);
	if (jsonInner.length >= MIN_SECTION_CHARS && !out.includes(jsonInner)) out.push(jsonInner);
	return out;
}

/**
 * Locates each nested output printed verbatim (or JSON-stringified, as Pi's codemode prints object results) in the
 * parent result. Outputs that were never printed get no section. Sections follow the printed order, whatever order the
 * calls finished in.
 */
export function splitCodemodeOutput(params: SplitCodemodeParams): CodemodeSplitResult {
	const { parentText, nestedCalls } = params;
	const fail = (reason: "merged-output" | "no-attribution" | "incomplete-record"): CodemodeSplitResult => ({
		separable: false,
		reason,
	});
	if (!nestedCalls?.length) return fail("no-attribution");
	if (params.nestedComplete === false || nestedCalls.some((call) => call.status === "unfinished")) {
		return fail("incomplete-record");
	}
	if (nestedCalls.every((call) => call.output === undefined)) return fail("no-attribution");
	if (nestedCalls.some((call) => call.status === "ok" && call.output === undefined)) return fail("incomplete-record");

	const byOutput = new Map<string, { raw: string; calls: NestedCallInfo[] }>();
	for (const call of nestedCalls) {
		const raw = call.output ?? "";
		const body = raw.trimEnd();
		if (body.length < MIN_SECTION_CHARS) continue;
		const existing = byOutput.get(body);
		if (existing) existing.calls.push(call);
		else byOutput.set(body, { raw, calls: [call] });
	}

	const sections: CodemodeSection[] = [];
	const unprinted: string[] = [];
	const claimed = (from: number, to: number): boolean => sections.some((s) => from < s.end && to > s.start);
	// Longest first, so an output contained in a longer one does not claim a piece of it.
	for (const [body, { raw, calls }] of [...byOutput].sort((a, b) => b[0].length - a[0].length)) {
		let matched = false;
		for (const candidate of encodedCandidates(raw, body)) {
			const found: number[] = [];
			for (let at = parentText.indexOf(candidate); at >= 0; at = parentText.indexOf(candidate, at + 1)) {
				if (claimed(at, at + candidate.length) || (found.length > 0 && at < (found.at(-1) as number) + candidate.length))
					continue;
				found.push(at);
			}
			if (found.length === 0) continue;
			if (found.length > calls.length) return fail("merged-output");
			found.forEach((start, i) => sections.push({ call: calls[i] as NestedCallInfo, start, end: start + candidate.length }));
			matched = true;
			break;
		}
		if (!matched) unprinted.push(body);
	}

	// Parts of an output outside every section mean the script cut or interleaved it.
	let rest = parentText;
	for (const s of [...sections].sort((a, b) => b.start - a.start)) rest = `${rest.slice(0, s.start)}\n${rest.slice(s.end)}`;
	const leaked = unprinted.some((body) =>
		body.split("\n").some((line) => {
			const trimmed = line.trim();
			if (trimmed.length < DISTINCT_LINE_CHARS) return false;
			return rest.includes(trimmed) || rest.includes(JSON.stringify(trimmed).slice(1, -1));
		}),
	);
	if (leaked) return fail("merged-output");

	return { separable: true, sections: sections.sort((a, b) => a.start - b.start) };
}

/** The parent text with the chosen sections replaced. Everything else stays byte for byte. */
export function hideSections(
	parentText: string,
	sections: readonly CodemodeSection[],
	stubFor: (section: CodemodeSection) => string | undefined,
): string {
	let text = parentText;
	for (const section of [...sections].sort((a, b) => b.start - a.start)) {
		const stub = stubFor(section);
		if (stub !== undefined) text = text.slice(0, section.start) + stub + text.slice(section.end);
	}
	return text;
}
