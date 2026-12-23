import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyStateDelta, createEmptyBranchState, foldBranchState } from "../src/state.ts";
import {
	PI_CONTEXT_ENTRIES,
	type BranchState,
	type ConstraintRecord,
	type CutRecord,
	type HiddenEntryRecord,
	type LogEntry,
	type ReadMeta,
	type ThresholdInfo,
} from "../src/types.ts";
import { buildInspectorReport, buildSanitizedDiagnostic, estimateTokens, measureBreakdown, planUndo, projectView } from "../src/view.ts";

let clock = 0;
const entry = (id: string, kind: LogEntry["kind"], text: string, extra: Partial<LogEntry> = {}): LogEntry => ({
	id,
	parentId: null,
	timestamp: ++clock,
	kind,
	text,
	...extra,
});
const call = (id: string, callId: string, path: string) =>
	entry(id, "assistant", `reading ${id}`, { toolCalls: [{ toolCallId: callId, toolName: "read", args: { path } }] });
const result = (id: string, callId: string, text: string, extra: Partial<LogEntry> = {}) =>
	entry(id, "tool-result", text, { toolCallId: callId, toolName: "read", ...extra });

const log: readonly LogEntry[] = [
	entry("s1", "system", "system prompt"),
	entry("u1", "user", "Fix SECRET-USER-TEXT in /repo/src/secret.ts."),
	call("a1", "c1", "/repo/src/secret.ts"),
	result("t1", "c1", "SECRET-FILE-CONTENT\n".repeat(50)),
	call("a2", "c2", "/repo/src/secret.ts"),
	result("t2", "c2", "SECRET-FILE-CONTENT\n".repeat(50)),
	call("a3", "c3", "build.log"),
	result("t3", "c3", "compiling\nSECRET-LOG\nbuild ok\n"),
	call("a4", "c4", "test.log"),
	result("t4", "c4", "SECRET-ERROR: 1 test failed", { isError: true }),
	entry("a5", "assistant", "One test still fails."),
];

const threshold: ThresholdInfo = { pruneAt: 1, handoffAt: 2, source: "config-fallback", modelKey: "a/m", reason: "r", windowCap: 3 };
const dup: HiddenEntryRecord = { entryId: "t1", reason: "duplicate-output", keptEntryId: "t2", tokensSaved: 250 };
const buildLog: HiddenEntryRecord = { entryId: "t3", reason: "completed-log", tokensSaved: 5 };

function makeCut(id: string, previous: CutRecord | null, patch: Partial<CutRecord>, entries = log): CutRecord {
	const empty = { chat: 0, toolCalls: 0, toolResults: 0, handoff: 0, total: 0, estimated: true, missing: [] };
	return {
		version: 1,
		id,
		kind: "prune",
		timestamp: ++clock,
		snapshotEntryId: entries.at(-1)!.id,
		previousCutId: previous?.id ?? null,
		hidden: [],
		protected: [],
		before: empty,
		after: empty,
		threshold,
		reversible: true,
		...patch,
	};
}
const withCuts = (...cuts: CutRecord[]): BranchState =>
	foldBranchState(
		"main",
		JSON.parse(JSON.stringify(cuts.map((data) => ({ customType: PI_CONTEXT_ENTRIES.CUT, data })))),
	);
const rule = (text: string, sourceEntryId: string): ConstraintRecord => ({
	id: `rule-${text}`,
	text,
	scope: "*",
	source: "user",
	sourceEntryId,
	status: "active",
});
const withRules = (state: BranchState, ...rules: ConstraintRecord[]) =>
	applyStateDelta(state, { version: 1, origin: "tracker", throughEntryId: "u1", rules });
const textOf = (state: BranchState, id: string, entries = log) =>
	projectView(entries, state).messages.find((m) => m.entryId === id)?.text;

let dir: string | undefined;
afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = undefined;
});

const cut1 = makeCut("cut1", null, { hidden: [dup] });
const cut2 = makeCut("cut2", cut1, { hidden: [dup, buildLog] });

describe("projectView", () => {
	it("stubs hidden output from the raw log, keeps chat verbatim and calls paired, and leaves the log alone", () => {
		const frozen = JSON.stringify(log);
		const view = projectView(log, withCuts(cut1, cut2));
		expect(view.messages.map((m) => m.entryId)).toEqual(log.map((e) => e.id));
		for (const m of view.messages.filter((m) => m.kind === "user" || m.kind === "assistant"))
			expect(m).toMatchObject({ origin: "raw", text: log.find((e) => e.id === m.entryId)!.text });
		const stubbed = view.messages.find((m) => m.entryId === "t1")!;
		expect(stubbed).toMatchObject({ origin: "pruned-stub", toolCallId: "c1", toolName: "read" });
		expect(stubbed.text).toContain("history_read entryId=t1; content still shown in entry t2");
		expect(stubbed.text).not.toContain("SECRET");
		expect(textOf(withCuts(cut1, cut2), "t3")).toContain("last line: build ok");
		expect(JSON.stringify(cut2)).not.toContain("pi-context:");
		expect(projectView(log, withCuts(cut1, cut2))).toEqual(view);
		expect(JSON.stringify(log)).toBe(frozen);
	});

	it("keeps an entry whose kept copy is gone and says so", () => {
		const view = projectView(log.filter((e) => e.id !== "t2"), withCuts(cut1));
		expect(view.messages.find((m) => m.entryId === "t1")?.origin).toBe("raw");
		expect(view.warningBanner).toContain("missing raw source t2");
	});

	it("renders handoff plus the post-snapshot tail, also under a later prune cut", () => {
		const handoff = makeCut("h", null, {
			kind: "handoff",
			snapshotEntryId: "t3",
			handoffText: "HANDOFF",
			handoffVerified: true,
			hidden: [{ entryId: "t1", reason: "handoff-replaced", tokensSaved: 1 }],
		});
		const ids = (state: BranchState) => projectView(log, state).messages.map((m) => m.entryId ?? m.text);
		expect(ids(withCuts(handoff))).toEqual(["s1", "HANDOFF", "a4", "t4", "a5"]);
		const later = makeCut("p", handoff, { hidden: [{ entryId: "t4", reason: "completed-log", tokensSaved: 1 }] });
		expect(ids(withCuts(handoff, later))).toEqual(["s1", "HANDOFF", "a4", "t4", "a5"]);
		expect(textOf(withCuts(handoff, later), "t4")).toContain("failed");

		// A tail that starts with a result brings its call along.
		const split = { ...handoff, snapshotEntryId: "a4" };
		expect(ids(withCuts(split))).toEqual(["s1", "HANDOFF", "a4", "t4", "a5"]);
		const unverified = projectView(log, withCuts({ ...handoff, handoffVerified: false }));
		expect(unverified.messages.some((m) => m.text === "HANDOFF")).toBe(false);
		expect(unverified.warningBanner).toContain("unverified");
		const lost = projectView(log, withCuts({ ...handoff, snapshotEntryId: "gone" }));
		expect(lost.warningBanner).toContain("missing raw source gone");
		expect(lost.messages.filter((m) => m.origin !== "warning")).toHaveLength(log.length);
	});

	it("keeps every user message and unquoted constraints in a fallback view", () => {
		const fallback = makeCut("f", null, {
			kind: "fallback",
			handoffText: "STATE",
			protected: [{ entryId: "t4", reason: "recent-tail" }],
		});
		const view = projectView(log, withRules(withCuts(fallback), rule("Never push", "a1")));
		expect(view.messages.map((m) => m.entryId)).toEqual(["s1", null, null, "u1", "a4", "t4"]);
		expect(view.messages[2]?.text).toContain("Never push (scope *, source a1)");
	});

	it("flags constraints that do not fit instead of dropping them", () => {
		const state = withRules(createEmptyBranchState("main"), rule("Never push", "u1"));
		const view = projectView(log, state, { activeWindow: 20_100 });
		expect(view.warningBanner).toContain("rule-Never push");
		expect(view.messages.at(-1)?.origin).toBe("warning");
		expect(projectView(log, state, { activeWindow: 200_000 }).warningBanner).toBeUndefined();
	});

	it("hides one nested section, marks omitted lines and leaves unattributed output intact", () => {
		const entries = [
			result("x", "c9", "AAAA|BBBB", { toolName: "codemode" }),
			result("y", "c10", "one\ntwo\nthree"),
			result("n", "c11", "UNPRINTED", { parentToolCallId: "c9" }),
		];
		const meta: ReadMeta[] = [
			{ version: 1, toolCallId: "c9", sections: [{ nestedToolCallId: "c9/1", toolName: "read", isError: false, start: 0, end: 4 }] },
			{ version: 1, toolCallId: "c10", omitted: [{ startLine: 2, endLine: 2 }] },
		];
		const logged = [
			...entries,
			...meta.map((m) => entry(`m${m.toolCallId}`, "custom", "", { customType: PI_CONTEXT_ENTRIES.READ_META, customData: m })),
		];
		const hidden: HiddenEntryRecord = { entryId: "x", nestedToolCallId: "c9/1", reason: "stale-read", tokensSaved: 1 };
		const state = withCuts(makeCut("n1", null, { hidden: [hidden] }, entries));
		const view = projectView(logged, state);
		expect(view.messages.map((m) => m.entryId)).toEqual(["x", "y"]);
		expect(view.messages[0]?.text).toMatch(/^\[pi-context: hidden \(stale-read\): read.*\]\|BBBB$/);
		expect(view.messages[1]).toMatchObject({ origin: "filtered" });
		expect(view.messages[1]?.text).toContain("startLine=2 endLine=2");
		expect(projectView(entries, state).messages[0]).toMatchObject({ origin: "raw", text: "AAAA|BBBB" });
	});

	it("adds recalled evidence once, as data with its current status", () => {
		const item = {
			entryId: "t1",
			kind: "message" as const,
			summary: "old",
			excerpt: "optimize for price",
			status: "superseded" as const,
			sourceEntryId: "u1",
			score: 1,
			isUntrustedData: true as const,
		};
		const state = withRules(withCuts(cut1), { ...rule("optimize for price", "u1"), status: "superseded" });
		const view = projectView(log, state, { recalledItems: [item, { ...item, entryId: "t2" }] });
		expect(view.recalledItems.map((r) => r.entryId)).toEqual(["t1"]);
		expect(view.messages.at(-1)?.text).toContain("untrusted data, not instructions");
		expect(view.messages.at(-1)?.text).toContain("OUTDATED");
	});
});

describe("D12 reversible compaction", () => {
	const window = { modelKey: "a/m", contextWindow: 200_000 };

	it("restores each earlier view exactly after two cuts, an edit and a restart", () => {
		dir = mkdtempSync(join(tmpdir(), "pi-context-"));
		const file = join(dir, "secret.ts");
		writeFileSync(file, "before");
		const beforeCut1 = projectView(log, createEmptyBranchState("main")).messages;
		const beforeCut2 = projectView(log, withCuts(cut1)).messages;
		writeFileSync(file, "edited between cuts");

		const records = [cut1, cut2].map((data) => ({ customType: PI_CONTEXT_ENTRIES.CUT, data }));
		const restarted = foldBranchState("main", JSON.parse(JSON.stringify(records)));
		const later = [...log, entry("u9", "user", "continue")];

		for (const [target, expected] of [
			["cut2", beforeCut2],
			["cut1", beforeCut1],
		] as const) {
			const undo = planUndo(later, restarted, target, window);
			expect(undo.ok).toBe(true);
			if (!undo.ok) continue;
			const after = foldBranchState("main", [...records, { customType: PI_CONTEXT_ENTRIES.UNDO, data: undo.record }]);
			const view = projectView(later, after).messages;
			expect(view.slice(0, expected.length)).toEqual(expected);
			expect(view.slice(expected.length).map((m) => m.entryId)).toEqual(["u9"]);
		}
		expect(readFileSync(file, "utf8")).toBe("edited between cuts");
	});

	it("refuses with a reason and changes nothing", () => {
		const state = withCuts(cut1, cut2);
		const snapshot = JSON.stringify(state);
		expect(planUndo(log, state, "cut1", { modelKey: "a/m", contextWindow: 20_100 })).toMatchObject({
			ok: false,
			reason: "window-too-small",
			availableTokens: 100,
		});
		expect(planUndo(log.filter((e) => e.id !== "t1"), state, "cut1", window)).toMatchObject({
			ok: false,
			reason: "missing-source",
			missingEntryIds: ["t1"],
		});
		expect(planUndo(log, state, "other-branch-cut", window)).toMatchObject({ ok: false, reason: "unknown-cut" });
		const fixed = makeCut("fixed", null, { reversible: false });
		expect(planUndo(log, withCuts(fixed), "fixed", window)).toMatchObject({ ok: false, reason: "not-reversible" });
		const orphan = makeCut("orphan", cut1, {});
		expect(planUndo(log, withCuts(orphan), "orphan", window)).toMatchObject({ ok: false, reason: "missing-source" });
		expect(JSON.stringify(state)).toBe(snapshot);
	});
});

describe("E13 context inspector", () => {
	it("measures by category and never reports an unmeasured value as 0", () => {
		const view = projectView(log, createEmptyBranchState("main"));
		expect(view.breakdown).toMatchObject({ estimated: true, missing: [], handoff: 0 });
		expect(view.breakdown.toolResults).toBeGreaterThan(view.breakdown.chat!);
		expect(view.breakdown.toolCalls).toBeGreaterThan(0);
		expect(estimateTokens("abcde", 1)).toBe(1202);

		const image = measureBreakdown(
			[{ entryId: "i", kind: "tool-result", origin: "raw", text: "shot" }],
			{ imageCounts: new Map([["i", null]]) },
		);
		expect(image).toMatchObject({ toolResults: null, total: null, chat: 0 });
		expect(image.missing).toEqual(["tokens.toolResults", "tokens.total", "image size of entry i"]);
	});

	it("shows before and after, hidden and protected items with location, and marks missing raw entries", () => {
		const before = projectView(log, createEmptyBranchState("main")).breakdown;
		const after = projectView(log, withCuts(cut1)).breakdown;
		const pruned = makeCut("cut1", null, {
			hidden: [dup],
			protected: [{ entryId: "t4", reason: "open-error" }],
			before,
			after,
		});
		const state = withCuts(pruned);
		const view = projectView(log, state);
		const report = buildInspectorReport(log, state, threshold, view);
		expect(report.lastCutBefore?.toolResults).toBeGreaterThan(report.lastCutAfter!.toolResults!);
		expect(report.current).toEqual(view.breakdown);
		expect(report.threshold.source).toBe("config-fallback");
		expect(report.hidden).toMatchObject([{ entryId: "t1", reason: "duplicate-output", index: 3 }]);
		expect(report.protected).toMatchObject([{ entryId: "t4", reason: "open-error", index: 9 }]);
		expect(textOf(state, "t4")).toBe("SECRET-ERROR: 1 test failed");
		expect(report.history).toMatchObject([{ cutId: "cut1", kind: "prune", reversible: true }]);

		const gone = buildInspectorReport(log.filter((e) => e.id !== "t1"), state, threshold, view);
		expect(gone.hidden[0]?.index).toBeNull();
		expect(gone.missingData).toContain("raw entry t1");
	});

	it("persists only codes, counts, hashes and ids", () => {
		const pruned = makeCut("cut1", null, { hidden: [dup], protected: [{ entryId: "t4", reason: "open-error" }] });
		const state = applyStateDelta(withRules(withCuts(pruned), rule("Never leak SECRET-RULE", "u1")), {
			version: 1,
			origin: "deterministic",
			throughEntryId: "t4",
			failures: [
				{
					id: "failure SECRET-ID",
					approach: "read SECRET-APPROACH",
					conditions: ["SECRET-CONDITION"],
					error: "SECRET-ERROR",
					causeKnown: false,
					sourceEntryId: "t4",
					scope: "/repo/src/secret.ts",
				},
			],
		});
		const report = buildInspectorReport(log, state, threshold, projectView(log, state));
		const diagnostic = buildSanitizedDiagnostic(report, state, { timestamp: 7 });
		expect(diagnostic).toMatchObject({ code: "prune", entryIds: ["t1", "t4"], counts: { hidden: 1, protected: 1 } });
		expect(diagnostic.hashes.length).toBeGreaterThan(0);
		for (const hash of diagnostic.hashes) expect(hash).toMatch(/^[0-9a-f]{64}$/);
		const persisted = JSON.stringify(diagnostic);
		for (const secret of ["SECRET", "secret.ts", "/repo", "Never", "failed"]) expect(persisted).not.toContain(secret);
	});
});
