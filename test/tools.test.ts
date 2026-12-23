import { describe, expect, it } from "vitest";
import { applyNotebookAction, foldNotebook, formatSearchResult, historyRead, historySearch } from "../src/tools.ts";
import type { LogEntry, NotebookRecord } from "../src/types.ts";

type Spec = Partial<LogEntry> & Pick<LogEntry, "id" | "kind">;
const log = (...specs: Spec[]): LogEntry[] =>
	specs.map((spec, i) => ({ parentId: specs[i - 1]?.id ?? null, timestamp: i, text: "", ...spec }));
const call = (id: string, toolName: string, args: Record<string, unknown>, text = ""): Spec => ({
	id,
	kind: "assistant",
	text,
	toolCalls: [{ toolCallId: `tc-${id}`, toolName, args }],
});
const result = (id: string, callId: string, toolName: string, text: string, extra: Partial<LogEntry> = {}): Spec => ({
	id,
	kind: "tool-result",
	toolCallId: `tc-${callId}`,
	toolName,
	text,
	...extra,
});
const ids = (entries: readonly LogEntry[], query: string, limit?: number): string[] =>
	historySearch(entries, { query, ...(limit === undefined ? {} : { limit }) }).hits.map((hit) => hit.entryId);

const filler = (n: number): string => Array.from({ length: n }, (_, i) => `line ${i} module loaded without problems`).join("\n");
/** Turns a "history_read entryId=x startLine=1 startColumn=2" hint into parameters. */
const parseHint = (text: string) => {
	const hint = /history_read entryId=(\S+) startLine=(\d+)(?: startColumn=(\d+))?/.exec(text);
	if (!hint) return undefined;
	return { entryId: hint[1] ?? "", startLine: Number(hint[2]), startColumn: Number(hint[3] ?? 1) };
};

describe("historySearch", () => {
	const entries = log(
		{ id: "sys", kind: "system", text: "SQLITE_BUSY system prompt" },
		{ id: "rule", kind: "user", text: "Never touch the billing table.\nAlways deploy with the canary flag first." },
		call("a1", "bash", { command: "npm run build" }, "Building now."),
		result("build", "a1", "bash", `${filler(3000)}\nerror SQLITE_BUSY in connectionPool at port 48213\n${filler(3000)}`),
		call("a2", "read", { path: "C:\\repo\\src\\net\\retry.ts" }),
		result("file", "a2", "read", "export const maxRetryDelay = 272_000;", { args: { path: "C:\\repo\\src\\net\\retry.ts" } }),
		{ id: "grep", kind: "tool-result", toolName: "grep", text: "src/cache/store.ts:88: ttl\nsrc/cache/other.ts:9: ttl" },
		{ id: "chat", kind: "assistant", text: "The module loaded. The port is open and the table is fine." },
		{ id: "note", kind: "custom", text: "SQLITE_BUSY notebook copy" },
	);

	it.each([
		["SQLITE_BUSY", "build"],
		["connectionPool", "build"],
		["48213", "build"],
		["maxRetryDelay", "file"],
		["272000", "file"],
		["src/cache/store.ts", "grep"],
		["cache/store.ts", "grep"],
		["deploy canary flag", "rule"],
		["billing table", "rule"],
	])("ranks the entry for %s first", (query, expected) => {
		expect(ids(entries, query)[0]).toBe(expected);
	});

	it("finds a result by the Windows path that produced it", () => {
		expect(ids(entries, "src/net/retry.ts").slice(0, 2).sort()).toEqual(["a2", "file"]);
	});

	it("finds a word behind an escaped line break", () => {
		const escaped = log({ id: "json", kind: "tool-result", toolName: "codemode", text: '{"output":"done\\nCACHE_DIR missing"}' });
		expect(ids(escaped, "CACHE_DIR")).toEqual(["json"]);
	});

	it("points history_read at the matching line", () => {
		const found = historySearch(entries, { query: "SQLITE_BUSY" });
		expect(found.hits[0]).toMatchObject({ index: 3, kind: "tool-result", toolName: "bash", startLine: 3001, lineCount: 6001 });
		expect(found.hits[0]?.snippet).toContain("SQLITE_BUSY in connectionPool at port 48213");
		const text = formatSearchResult(found);
		expect(text).toContain("history_read entryId=build startLine=3001\n");
		expect(historyRead(entries, { ...parseHint(text)!, endLine: 3001 }).content).toBe(
			"error SQLITE_BUSY in connectionPool at port 48213",
		);
	});

	it("points into a long single line by column", () => {
		const long = log({ id: "min", kind: "tool-result", toolName: "bash", text: `${"x,".repeat(9000)}needleKey:7,${"y,".repeat(900)}` });
		const text = formatSearchResult(historySearch(long, { query: "needleKey" }));
		const hint = parseHint(text)!;
		expect(hint.startColumn).toBeGreaterThan(17_000);
		expect(historyRead(long, { ...hint, maxChars: 200 }).content).toContain("needleKey:7");
	});

	it("filters by role and skips system and custom entries", () => {
		expect(historySearch(entries, { query: "table", role: "user" }).hits.map((h) => h.entryId)).toEqual(["rule"]);
		expect(historySearch(entries, { query: "table", role: "assistant" }).hits.map((h) => h.entryId)).toEqual(["chat"]);
		expect(historySearch(entries, { query: "SQLITE_BUSY", role: "tool" }).hits.map((h) => h.entryId)).toEqual(["build"]);
		expect(ids(entries, "SQLITE_BUSY")).toEqual(["build"]);
	});

	it("limits hits to 8 by default and 20 at most", () => {
		const many = log(...Array.from({ length: 30 }, (_, i) => ({ id: `u${i}`, kind: "user" as const, text: `widget ${i}` })));
		expect(ids(many, "widget")).toHaveLength(8);
		expect(ids(many, "widget", 3)).toHaveLength(3);
		expect(ids(many, "widget", 500)).toHaveLength(20);
		expect(historySearch(many, { query: "widget" }).totalMatches).toBe(30);
	});

	it("reports no match, also for a blank query or an empty log", () => {
		expect(formatSearchResult(historySearch(entries, { query: "zzzUnknown" }))).toContain('No match for "zzzUnknown"');
		expect(ids(entries, "  ")).toEqual([]);
		expect(ids([], "x")).toEqual([]);
	});
});

describe("historySearch ignores earlier searches", () => {
	const query = "SQLITE_BUSY connectionPool";
	const real = result("real", "x", "bash", "error SQLITE_BUSY in connectionPool");
	const hit = `1 of 1 matches for "${query}": > error SQLITE_BUSY in connectionPool`;

	it("never returns 10 earlier search and read calls or their results", () => {
		const searches = Array.from({ length: 10 }, (_, i): Spec[] => {
			const tool = i % 2 ? "history_read" : "history_search";
			return [call(`call${i}`, tool, { query, entryId: query }), result(`result${i}`, `call${i}`, tool, hit, { args: { query } })];
		}).flat();
		const entries = log(...searches.slice(0, 10), real, ...searches.slice(10));
		for (const q of [query, "SQLITE_BUSY", "connectionPool", "history_search", "matches"]) {
			expect(ids(entries, q, 20).filter((id) => /^(call|result)/.test(id))).toEqual([]);
		}
		const found = historySearch(entries, { query, limit: 20 });
		expect(found.hits.map((h) => h.entryId)).toEqual(["real"]);
		expect(found.totalMatches).toBe(1);
	});

	it.each(["history_search", "history_read"])("ignores a %s result whose call is not in the log", (tool) => {
		expect(ids(log(result("orphan", "gone", tool, hit), real), query)).toEqual(["real"]);
	});

	it("strips only the search call from a mixed assistant entry and keeps line numbers", () => {
		const mixed: Spec = {
			id: "mixed",
			kind: "assistant",
			text: `Checking.\nhistory_search({"query":"${query}"})`,
			toolCalls: [
				{ toolCallId: "t1", toolName: "history_search", args: { query: `${query}\nsecond line` } },
				{ toolCallId: "t2", toolName: "bash", args: { command: "npm run lintAll" } },
			],
		};
		const entries = log(mixed, real);
		expect(ids(entries, query)).toEqual(["real"]);
		const lint = historySearch(entries, { query: "lintAll" }).hits[0];
		expect(lint?.entryId).toBe("mixed");
		const line = historyRead(entries, { entryId: "mixed", startLine: lint!.startLine, endLine: lint!.startLine });
		expect(line.content).toContain("npm run lintAll");
	});

	it("ignores searches made inside a codemode script", () => {
		const code = `return await tools.history_search({ query: "${query}" })`;
		const nested = (output?: string) => [
			{ toolCallId: "n1", toolName: "history_search", status: "ok" as const, ...(output ? { output } : {}) },
			{ toolCallId: "n2", toolName: "bash", status: "ok" as const },
		];
		const entries = log(
			call("s1", "codemode", { code }),
			result("unattributed", "s1", "codemode", hit, { args: { code }, nestedCalls: nested() }),
			call("s2", "codemode", { code }),
			result("unrecorded", "s2", "codemode", hit, { args: { code } }),
			call("s3", "codemode", { code }),
			result("separable", "s3", "codemode", `${hit}\nfreshFact 991`, { args: { code }, nestedCalls: nested(hit) }),
			real,
		);
		expect(ids(entries, query)).toEqual(["real"]);
		expect(ids(entries, "freshFact")).toEqual(["separable"]);
	});

	it("keeps ordinary calls that mention the tool names", () => {
		const entries = log(call("w", "write", { path: "docs.md", content: "history_search({ query }) finds zebraFact" }));
		expect(ids(entries, "zebraFact")).toEqual(["w"]);
	});
});

describe("historyRead", () => {
	const entries = log(
		{ id: "ten", kind: "user", text: Array.from({ length: 10 }, (_, i) => `row ${i + 1}`).join("\n") },
		{ id: "json", kind: "tool-result", toolName: "bash", text: `{"data":"${"0123456789".repeat(2000).slice(0, 19_989)}"}` },
		call("cmd", "bash", { command: "echo one\necho two" }, "Running."),
		{ id: "emoji", kind: "user", text: "a😀".repeat(50) },
		{ id: "big", kind: "tool-result", toolName: "bash", text: "z".repeat(50_000) },
	);
	const readAll = (entryId: string, maxChars: number): string => {
		let [out, line] = ["", 1];
		let params: Parameters<typeof historyRead>[1] | undefined = { entryId, maxChars };
		for (let i = 0; params && i < 500; i++) {
			const page = historyRead(entries, params);
			const next = parseHint(page.text.slice(page.text.lastIndexOf("\n[")));
			out += page.content;
			line = (params.startLine ?? 1) + page.content.split("\n").length - 1;
			if (next && next.startLine > line) out += "\n";
			params = next && { ...next, maxChars };
		}
		return out;
	};

	it("returns the requested lines and the remaining count", () => {
		const page = historyRead(entries, { entryId: "ten", startLine: 3, endLine: 5 });
		expect(page).toMatchObject({ found: true, content: "row 3\nrow 4\nrow 5", totalLines: 10 });
		expect(page.text).toContain("lines 3-5 of 10");
		expect(page.text).toContain("[5 lines remain. Continue: history_read entryId=ten startLine=6]");
	});

	it("shows no continuation at the end", () => {
		expect(historyRead(entries, { entryId: "ten", startLine: 9, endLine: 99 }).text).toBe(
			"[entry ten, user, lines 9-10 of 10]\nrow 9\nrow 10",
		);
	});

	it("slices a 20,000 character line by column", () => {
		const text = entries[1]!.text;
		expect(text).toHaveLength(20_000);
		const page = historyRead(entries, { entryId: "json", startColumn: 12_001, maxChars: 500 });
		expect(page.content).toBe(text.slice(12_000, 12_500));
		expect(page.text).toContain("[7500 columns of line 1 and 0 lines remain.");
		expect(page.text).toContain("startLine=1 startColumn=12501]");
	});

	it("caps output at 8,000 characters by default and 32,000 at most", () => {
		const page = historyRead(entries, { entryId: "big" });
		expect(page.content).toHaveLength(8_000);
		expect(page.text).toContain("[42000 columns of line 1 and 0 lines remain.");
		expect(historyRead(entries, { entryId: "big", maxChars: 1_000_000 }).content).toHaveLength(32_000);
	});

	it.each([1, 7, 13, 6, 5000])("reproduces every entry when following the hints with maxChars %i", (maxChars) => {
		expect(readAll("ten", maxChars)).toBe(entries[0]!.text);
		expect(readAll("emoji", maxChars)).toBe(entries[3]!.text);
		if (maxChars > 100) expect(readAll("json", maxChars)).toBe(entries[1]!.text);
	});

	it("shows tool calls with real line breaks", () => {
		expect(historyRead(entries, { entryId: "cmd" }).content).toBe('Running.\n[call bash] {"command":"echo one\necho two"}');
	});

	it("explains a missing entry and an out-of-range position", () => {
		expect(historyRead(entries, { entryId: "nope" })).toMatchObject({ found: false, content: "", totalLines: 0 });
		expect(historyRead(entries, { entryId: "nope" }).text).toContain('Entry "nope" not found');
		expect(historyRead(entries, { entryId: "ten", startLine: 11 }).text).toContain("has 10 lines");
		expect(historyRead(entries, { entryId: "ten", startColumn: 99 }).text).toContain("line 1 has 5 columns");
	});
});

describe("notebook", () => {
	const empty = foldNotebook([]);
	const record = (content: string, timestamp: number, version = 2): NotebookRecord =>
		({ version, timestamp, content }) as NotebookRecord;

	it("folds to the newest record of the known schema version", () => {
		expect(empty).toEqual({ content: "", bytes: 0, updatedAt: null });
		expect(foldNotebook([record("one", 1), record("zwölf", 2), record("future", 3, 3)])).toEqual({
			content: "zwölf",
			bytes: 6,
			updatedAt: 2,
		});
		expect(foldNotebook([record("one", 1), record("", 2)])).toEqual({ content: "", bytes: 0, updatedAt: 2 });
	});

	it("reads without producing a record", () => {
		expect(applyNotebookAction(empty, { action: "read" })).toEqual({ ok: true, text: "(notebook is empty)" });
		expect(applyNotebookAction(foldNotebook([record("goal", 1)]), { action: "read" })).toEqual({ ok: true, text: "goal" });
	});

	it("writes, appends and replaces through folded records", () => {
		const records: NotebookRecord[] = [];
		const apply = (action: "write" | "append", content: string): void => {
			const outcome = applyNotebookAction(foldNotebook(records), { action, content });
			expect(outcome.ok).toBe(true);
			records.push(outcome.record!);
		};
		apply("append", "first");
		apply("append", "second");
		expect(foldNotebook(records).content).toBe("first\nsecond");
		apply("write", "fresh");
		expect(foldNotebook(records).content).toBe("fresh");
		expect(records).toHaveLength(3);
		expect(records[0]).toMatchObject({ version: 2, content: "first" });
	});

	it("enforces 4,096 UTF-8 bytes, not characters", () => {
		const full = "ä".repeat(2048);
		const written = applyNotebookAction(empty, { action: "write", content: full });
		expect(written.ok).toBe(true);
		const state = foldNotebook([written.record!]);
		expect(state.bytes).toBe(4096);

		const over = applyNotebookAction(empty, { action: "write", content: `${full}a` });
		expect(over).toMatchObject({ ok: false });
		expect(over.text).toContain("4097 bytes");
		expect(over.record).toBeUndefined();

		const almost = foldNotebook([record("a".repeat(4094), 1)]);
		expect(applyNotebookAction(almost, { action: "append", content: "b" }).ok).toBe(true);
		expect(applyNotebookAction(almost, { action: "append", content: "ä" })).toMatchObject({ ok: false });
		expect(applyNotebookAction(state, { action: "append", content: "x" }).record).toBeUndefined();
	});

	it("rejects write and append without content", () => {
		expect(applyNotebookAction(empty, { action: "write" }).ok).toBe(false);
		expect(applyNotebookAction(empty, { action: "append", content: "" }).ok).toBe(false);
	});
});
