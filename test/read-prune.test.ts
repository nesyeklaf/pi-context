import { describe, expect, it } from "vitest";
import { createCalibration, DEFAULT_CONFIG, updateCalibration } from "../src/policy.ts";
import {
	buildPruneCut,
	entryTokens,
	findProtectedEntryIds,
	formatPrunedStub,
	planToolPrune,
	projectEntries,
} from "../src/prune.ts";
import {
	applyVisibleDeltaRead,
	collectFileActivity,
	extractNestedCalls,
	filterOutput,
	normalizeFilePath,
	projectToolResult,
} from "../src/read.ts";
import type { LogEntry, PrunedEntry } from "../src/types.ts";

const CWD = "C:/repo";
const cal = createCalibration();
const config = DEFAULT_CONFIG;

const chat = (id: string, kind: "system" | "user" | "assistant", text = kind + " text " + id): LogEntry => ({
	id,
	parentId: null,
	timestamp: 0,
	kind,
	text,
});
const result = (
	id: string,
	toolName: string,
	args: Record<string, unknown>,
	text: string,
	extra: Partial<LogEntry> = {},
): LogEntry => ({ id, parentId: null, timestamp: 0, kind: "tool-result", toolCallId: "call-" + id, toolName, args, text, ...extra });
const read = (id: string, path: string, text: string, extra: Partial<LogEntry> = {}) =>
	result(id, "read", { path }, text, extra);
const lines = (count: number, label: string) =>
	Array.from({ length: count }, (_, i) => label + " line " + (i + 1) + " with some ordinary content").join("\n");
const nestedRead = (path: string) => [{ toolCallId: "n/1", toolName: "read", args: { path }, status: "ok" as const }];

describe("normalizeFilePath", () => {
	it.each([
		["src\\a.ts", CWD, "C:/repo/src/a.ts"],
		["./src/../src/a.ts", "c:\\repo\\", "C:/repo/src/a.ts"],
		["c:\\repo\\src\\a.ts", undefined, "C:/repo/src/a.ts"],
		["src/a.ts", "/home/me/repo", "/home/me/repo/src/a.ts"],
		["/etc//hosts", CWD, "/etc/hosts"],
		["\\\\server\\share\\a.ts", CWD, "//server/share/a.ts"],
		["./a.ts", undefined, "a.ts"],
		["c:/", undefined, "C:/"],
	])("%s in %s", (path, cwd, expected) => expect(normalizeFilePath(path, cwd)).toBe(expected));
});

describe("extractNestedCalls", () => {
	it("prefers Pi's record and recovers arguments Pi dropped from the display copy", () => {
		const calls = extractNestedCalls({
			nestedCalls: {
				complete: false,
				calls: [
					{ id: "c/1", name: "read", arguments: { path: "src/a.ts" }, status: "ok" },
					{ id: "c/2", name: "write", argumentsBytes: 90_000, status: "ok" },
					{ id: "c/3", name: "bash", arguments: { command: "npm test" }, status: "unfinished" },
				],
			},
			details: { calls: [{ id: "c/2", name: "write", args: '{"path":"C:\\\\repo\\\\b.ts","content":"const x', status: "ok" }] },
		});
		expect(calls).toEqual([
			{ toolCallId: "c/1", toolName: "read", args: { path: "src/a.ts" }, status: "ok" },
			{ toolCallId: "c/2", toolName: "write", args: { path: "C:\\repo\\b.ts" }, status: "ok" },
			{ toolCallId: "c/3", toolName: "bash", args: { command: "npm test" }, status: "unfinished" },
		]);
	});

	it("falls back to codemode details with JSON arguments and maps its statuses", () => {
		const call = (n: number, name: string, args: string, status: string) => ({ id: "c/" + n, name, args, status });
		const calls = extractNestedCalls({
			details: {
				calls: [
					call(1, "bash", JSON.stringify({ command: 'echo "a\\b" && ls' }), "ok"),
					call(2, "edit", JSON.stringify(JSON.stringify({ path: "src\\a.ts" })), "error"),
					call(3, "read", '{"path":"src/c.ts"}', "running"),
					call(4, "read", '{"path":"src/cut-in-the-mid', "cancelled"),
				],
			},
		});
		expect(calls.map(({ status }) => status)).toEqual(["ok", "error", "unfinished", "unfinished"]);
		expect(calls.map(({ args }) => args)).toEqual([
			{ command: 'echo "a\\b" && ls' },
			{ path: "src\\a.ts" },
			{ path: "src/c.ts" },
			undefined,
		]);
	});

	it.each([undefined, null, "text", {}, { details: null }, { nestedCalls: { calls: [] }, details: { calls: "x" } }])(
		"returns nothing for %j",
		(value) => expect(extractNestedCalls(value)).toEqual([]),
	);
});

describe("filterOutput", () => {
	it("keeps head and tail of a 32 KB log without failures and names the exact raw lines", () => {
		const raw = lines(1_000, "build");
		expect(raw.length).toBeGreaterThan(32 * 1024);
		const { text, filtered, omittedLines } = filterOutput(raw, "e42", config);
		expect(filtered).toBe(true);
		expect(text.length).toBeLessThan(config.outputFilterMaxChars + 300);

		const marker = /^\[omitted lines (\d+)-(\d+) of 1000, .*history_read entryId=e42 startLine=(\d+) endLine=(\d+) or history_search\]$/m;
		const match = marker.exec(text);
		const [start, end] = [Number(match?.[1]), Number(match?.[2])];
		expect([Number(match?.[3]), Number(match?.[4])]).toEqual([start, end]);
		expect(omittedLines).toBe(end - start + 1);
		// Replacing the marker with those raw lines restores the output byte for byte.
		const omitted = raw.split("\n").slice(start - 1, end).join("\n");
		expect(text.replace(match?.[0] ?? "", () => omitted)).toBe(raw);
	});

	it("cuts inside a line when the output is one long line, without splitting an emoji", () => {
		const raw = "x" + "\u{1F600}".repeat(20_000);
		const { text, omittedLines } = filterOutput(raw, "e1", config);
		expect(omittedLines).toBe(1);
		expect(text).toContain("startLine=1 endLine=1 startColumn=");
		expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
		const column = Number(/startColumn=(\d+)/.exec(text)?.[1]);
		expect(text.split("\n")[0]).toBe(raw.slice(0, column - 1));
	});

	it("returns text up to the threshold verbatim and does not filter twice", () => {
		const raw = "x".repeat(16_000);
		expect(filterOutput(raw, "e1", config)).toEqual({ text: raw, filtered: false, omittedLines: 0 });
		const once = filterOutput(lines(1_000, "a"), "e1", config).text;
		expect(filterOutput(once, "e1", config).text).toBe(once);
	});
});

describe("visible-only delta reads", () => {
	const before = lines(80, "code");
	const after = before.replace("code line 40 ", "changed line 40 ").replace("code line 70 with some ordinary content\n", "");
	const first = read("r1", "src/a.ts", before);
	const again = (text: string, visibleEntries: LogEntry[], path = ".\\src\\a.ts") =>
		applyVisibleDeltaRead({ path, text, entryId: "r2", visibleEntries, cwd: CWD });

	it("reports an unchanged file and separate changed lines while the baseline is visible", () => {
		expect(again(before, [first])).toEqual({
			text: "[unchanged: .\\src\\a.ts is identical to the read in entry r1 above]",
			isDelta: true,
		});
		const { text, isDelta } = again(after, [first]);
		expect(isDelta).toBe(true);
		expect(text.split("\n").slice(1)).toEqual([
			"-40| code line 40 with some ordinary content",
			"+40| changed line 40 with some ordinary content",
			"-70| code line 70 with some ordinary content",
		]);
	});

	it("returns the full text once the baseline is pruned, and the kept read becomes the next baseline", () => {
		expect(again(before, [])).toEqual({ text: before, isDelta: false });
		const entries = [first, read("r2", "src/a.ts", before), read("r3", "src/a.ts", before)];
		const pruned: PrunedEntry[] = [{ entryId: "r1", tokens: 999, reason: "superseded" }];
		const shown = projectEntries(entries, pruned, config, CWD).map(({ text }) => text);
		expect(shown[0]).toMatch(/^\[pruned read src\/a\.ts/);
		expect(shown[1]).toBe(before);
		expect(shown[2]).toContain("read in entry r2");
	});

	it("does not use later, failed, sliced, filtered or other-path reads as baseline", () => {
		const own = read("r2", "src/a.ts", before);
		const slice = result("r1", "read", { path: "src/a.ts", offset: 5, limit: 80 }, before);
		expect(again(before, [own, read("r3", "src/a.ts", before)]).isDelta).toBe(false);
		expect(again(before, [{ ...first, isError: true }]).isDelta).toBe(false);
		expect(again(before, [slice]).isDelta).toBe(false);
		expect(again(before, [first], "lib/a.ts").isDelta).toBe(false);
		expect(again(before, [first, { ...slice, id: "r2" }]).isDelta).toBe(false);
		const big = lines(1_000, "big");
		expect(again(big, [read("r1", "src/a.ts", big)]).isDelta).toBe(false);
		expect(projectToolResult(read("r2", "src/a.ts", big), [read("r1", "src/a.ts", big)], config, CWD)).toContain("entryId=r2");
	});

	it("accepts a codemode read only when the script printed this exact text, also JSON-escaped", () => {
		const codemode = (text: string) =>
			result("c1", "codemode", { code: "..." }, text, { nestedCalls: nestedRead("C:\\repo\\src\\a.ts") });
		expect(again(before, [codemode("Script completed\n" + before)]).isDelta).toBe(true);
		expect(again(before, [codemode(JSON.stringify({ file: before }))]).isDelta).toBe(true);
		expect(again(before, [codemode("80 lines")])).toEqual({ text: before, isDelta: false });
	});

	it("collects direct and nested file activity", () => {
		const activity = collectFileActivity(
			[
				first,
				result("w1", "write", { path: "src/b.ts" }, "ok"),
				result("w2", "edit", { path: "src/failed.ts" }, "no match", { isError: true }),
				result("c1", "codemode", { code: "..." }, "ok", {
					nestedCalls: [
						...nestedRead("src/a.ts"),
						{ toolCallId: "n/2", toolName: "edit", args: { path: "src/c.ts" }, status: "ok" },
						{ toolCallId: "n/3", toolName: "read", args: { path: "src/d.ts" }, status: "unfinished" },
					],
				}),
				result("s1", "read", { path: "src/a.ts", limit: 5 }, "slice"),
			],
			CWD,
		);
		expect(activity.readFiles).toEqual(["C:/repo/src/a.ts"]);
		expect(activity.modifiedFiles).toEqual(["C:/repo/src/b.ts", "C:/repo/src/c.ts"]);
		expect([...activity.latestReadByPath]).toEqual([["C:/repo/src/a.ts", "c1"]]);
	});
});

/** 200 entries: system, 9 user turns, 95 assistant/tool pairs. The last two turns hold 20 tool results. */
function buildTrace(): LogEntry[] {
	const entries: LogEntry[] = [chat("sys", "system")];
	const failed = { isError: true };
	for (let step = 0; step < 95; step++) {
		if (step % 11 === 0) entries.push(chat("u" + step, "user", "please do part " + step + " of the work"));
		entries.push({
			...chat("a" + step, "assistant"),
			toolCalls: [{ toolCallId: "call-t" + step, toolName: "bash", args: { command: "step " + step } }],
		});
		const id = "t" + step;
		const body = lines(100, "step " + step);
		if (step === 7) entries.push(result(id, "bash", { command: "npm test -- a.test.ts 2>&1 | tail -50" }, body, failed));
		else if (step === 12) entries.push(result(id, "bash", { command: "npm run deploy" }, body, failed));
		else if (step === 30) entries.push(result(id, "bash", { command: "npm  test" }, body));
		else if (step === 31) entries.push(result(id, "bash", { command: "npm run deploy-docs" }, body));
		else if (step % 10 === 9) entries.push(result(id, "bash", { command: "git add ." }, "ok"));
		else if (step % 3 === 0) entries.push(read(id, "src/f" + (step % 4) + ".ts", body));
		else if (step % 3 === 1) entries.push(result(id, "bash", { command: "step " + step }, body));
		else
			entries.push(
				result(id, "codemode", { code: "text(await tools.read(...))" }, "Script completed\n" + body, {
					nestedCalls: nestedRead("src/g" + (step % 4) + ".ts"),
				}),
			);
	}
	return entries;
}

describe("aggressive tool-only pruning", () => {
	const entries = buildTrace();
	const base = { entries, config, cal, cwd: CWD };
	const plan = planToolPrune({ ...base, alreadyPruned: [] });
	const prunedIds = new Set(plan.newlyPruned.map(({ entryId }) => entryId));
	const twoTurns = entries.findIndex(({ id }) => id === "u77");
	// Here 30k tokens reach further back than two turns.
	const tokensFrom = (index: number) => entries.slice(index).reduce((sum, entry) => sum + entryTokens(entry, cal), 0);
	const tailStart = entries.findIndex((_, index) => index >= twoTurns || tokensFrom(index) <= 30_000);
	const byId = (id: string) => entries.find((entry) => entry.id === id) as LogEntry;

	it("prunes over 80% of old tool outputs, codemode included, and never chat", () => {
		expect(entries.length).toBe(200);
		expect(plan.newlyPruned.every(({ entryId }) => byId(entryId).kind === "tool-result")).toBe(true);
		const old = entries.slice(0, tailStart).filter(({ kind }) => kind === "tool-result");
		const hit = old.filter(({ id }) => prunedIds.has(id));
		expect(hit.length / old.length).toBeGreaterThan(0.8);
		// Only the unresolved error and one-word results stay.
		expect(old.filter(({ id, text }) => !prunedIds.has(id) && text !== "ok").map(({ id }) => id)).toEqual(["t12"]);
		expect(hit.some(({ toolName }) => toolName === "codemode")).toBe(true);

		const shown = projectEntries(entries, plan.newlyPruned, config, CWD);
		const isChat = ({ kind }: LogEntry) => kind !== "tool-result";
		expect(shown.filter(isChat)).toEqual(entries.filter(isChat));
	});

	it("keeps the recent tail: whichever of turns and tokens is longer", () => {
		expect(tailStart).toBeLessThan(twoTurns);
		expect(entries.slice(tailStart).some(({ id }) => prunedIds.has(id))).toBe(false);
		const tail = (tailTokens: number, tailTurns: number) => {
			const keep = findProtectedEntryIds(entries, { tailTokens, tailTurns }, cal, CWD);
			return entries.filter(({ id, kind }) => kind === "tool-result" && id !== "t12" && keep.has(id)).map(({ id }) => id);
		};
		expect(tail(0, 2)[0]).toBe("t77");
		expect(tail(0, 2)).toHaveLength(18);
		const byTokens = tail(30_000, 1);
		expect(byTokens.length).toBeGreaterThan(tail(0, 1).length);
		const tokens = tokensFrom(entries.indexOf(byId(byTokens[0] ?? "")));
		expect(tokens).toBeLessThanOrEqual(30_000);
		expect(tokens).toBeGreaterThan(28_000);
	});

	it("keeps an unresolved error and prunes a resolved one", () => {
		expect(prunedIds.has("t7")).toBe(true);
		expect(prunedIds.has("t12")).toBe(false);
		const keepsError = (...later: LogEntry[]) => {
			const nestedCalls = [{ toolCallId: "n", toolName: "edit", args: { path: "src/a.ts" }, status: "error" as const }];
			const error = result("err", "codemode", { code: "1" }, "Script failed", { isError: true, nestedCalls });
			return findProtectedEntryIds([error, ...later], { tailTokens: 0, tailTurns: 0 }, cal, CWD).has("err");
		};
		expect(keepsError()).toBe(true);
		expect(keepsError(result("x", "codemode", { code: "2" }, "ok"))).toBe(true);
		expect(keepsError(result("x", "edit", { path: "C:\\repo\\src\\a.ts" }, "ok"))).toBe(false);
		// A narrower or merely similar command proves nothing about the failed one.
		const failedTest = result("err", "bash", { command: "npm test" }, "x", { isError: true });
		const after = (command: string) =>
			findProtectedEntryIds([failedTest, result("x", "bash", { command }, "ok")], { tailTokens: 0, tailTurns: 0 }, cal);
		expect(after("npm test a.ts").has("err")).toBe(true);
		expect(after("npm tester").has("err")).toBe(true);
		expect(after("npm test > out.txt").has("err")).toBe(false);
	});

	it("labels reads that a later full read replaced", () => {
		const reasons = new Map(plan.newlyPruned.map(({ entryId, reason }) => [entryId, reason]));
		expect(reasons.get("t0")).toBe("superseded");
		expect(reasons.get("t2")).toBe("superseded");
		expect(reasons.get("t1")).toBe("old");
	});

	it("reports exact savings, floor and cut numbers", () => {
		const visible = (pruned: PrunedEntry[]) =>
			projectEntries(entries, pruned, config, CWD).reduce((sum, entry) => sum + entryTokens(entry, cal), 0);
		expect(plan.remainingVisibleTokens).toBe(visible(plan.newlyPruned));
		expect(plan.totalSavingsTokens).toBe(visible([]) - visible(plan.newlyPruned));
		expect(plan.baseFloorTokens).toBeLessThan(plan.remainingVisibleTokens);

		const meta = { id: "cut1", timestamp: 5, trigger: "cold-prune", snapshotEntryId: "t94" } as const;
		expect(buildPruneCut({ ...meta, tokensBefore: 200_000, plan })).toEqual({
			...meta,
			version: 2,
			kind: "prune",
			tokensBefore: 200_000,
			tokensAfter: 200_000 - plan.totalSavingsTokens,
			pruned: plan.newlyPruned,
		});
		const next = planToolPrune({ ...base, alreadyPruned: plan.newlyPruned });
		expect(next).toMatchObject({ newlyPruned: [], totalSavingsTokens: 0 });
	});

	it("counts filtered outputs at their shown size and subtracts delta reads that expand again", () => {
		const users = [chat("u1", "user"), chat("u2", "user")];
		const huge = result("h", "bash", { command: "make" }, "x".repeat(1_000_000));
		const filtered = planToolPrune({ ...base, entries: [huge, ...users], config: { ...config, tailTokens: 0 }, alreadyPruned: [] });
		expect(filtered.totalSavingsTokens).toBeLessThan(2_400);
		expect(filtered.newlyPruned[0]?.tokens).toBe(280_000);

		const text = lines(200, "same");
		const reread = [read("r1", "a.ts", text), ...users, read("r2", "a.ts", text)];
		const delta = planToolPrune({ ...base, entries: reread, config: { ...config, tailTokens: 0 }, alreadyPruned: [] });
		expect(delta.newlyPruned.map(({ entryId }) => entryId)).toEqual(["r1"]);
		expect(Math.abs(delta.totalSavingsTokens)).toBeLessThan(50);
	});

	it("prints byte-identical stubs after recalibration", () => {
		const recalibrated = updateCalibration(cal, 600, 1_000);
		expect(recalibrated.tokensPerChar).not.toBe(cal.tokensPerChar);
		const stubs = (pruned: readonly PrunedEntry[]) => pruned.map((item) => formatPrunedStub(item, byId(item.entryId)));
		const firstStubs = stubs(plan.newlyPruned);
		// More tokens per character shorten the tail, so more is prunable. Earlier stubs must keep their numbers.
		const later = planToolPrune({ ...base, cal: recalibrated, alreadyPruned: plan.newlyPruned });
		expect(later.newlyPruned.length).toBeGreaterThan(0);
		expect(later.newlyPruned.some(({ entryId }) => prunedIds.has(entryId))).toBe(false);
		expect(entryTokens(byId("t1"), recalibrated)).not.toBe(entryTokens(byId("t1"), cal));
		const shown = projectEntries(entries, [...plan.newlyPruned, ...later.newlyPruned], config, CWD);
		expect(shown.filter(({ id }) => prunedIds.has(id)).map(({ text }) => text)).toEqual(firstStubs);

		expect(formatPrunedStub({ entryId: "t1", tokens: 1234, reason: "old" }, byId("t1"))).toBe(
			"[pruned bash step 1: ~1234 tokens; use history_read entryId=t1 or history_search]",
		);
		expect(formatPrunedStub({ entryId: "t2", tokens: 9, reason: "old" }, byId("t2"))).toBe(
			"[pruned codemode read src/g2.ts: ~9 tokens; use history_read entryId=t2 or history_search]",
		);
	});
});
