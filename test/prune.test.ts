import { describe, expect, it } from "vitest";
import { buildPruneCut, identifyWorkingSet, planBatchPrune } from "../src/prune.ts";
import { historyRead } from "../src/recall.ts";
import type { BranchState, CutRecord, LogEntry, NestedCallInfo, ThresholdInfo, TokenBreakdown } from "../src/types.ts";

let entries: LogEntry[] = [];
let counter = 0;

function push(entry: Partial<LogEntry> & Pick<LogEntry, "kind">): LogEntry {
	const id = entry.id ?? `e${++counter}`;
	const full: LogEntry = { parentId: entries.at(-1)?.id ?? null, timestamp: entries.length, text: "", ...entry, id };
	entries.push(full);
	return full;
}

const say = (kind: "user" | "assistant", text: string) => push({ kind, text });

/** An assistant turn with one call, and its result. */
function run(toolName: string, args: Record<string, unknown>, text: string, extra: Partial<LogEntry> = {}): LogEntry {
	const toolCallId = `c${++counter}`;
	push({ kind: "assistant", text: `calling ${toolName}`, toolCalls: [{ toolCallId, toolName, args }] });
	return push({ kind: "tool-result", toolCallId, toolName, text, ...extra });
}

const body = (tag: string) => Array.from({ length: 30 }, (_, i) => `${tag} output line number ${i}`).join("\n");

function state(over: Partial<BranchState> = {}): BranchState {
	return { branchId: "b", rules: [], decisions: [], failures: [], tasks: [], cuts: [], activeCutId: null, ...over };
}

const tokens: TokenBreakdown = {
	chat: 1,
	toolCalls: 1,
	toolResults: 1,
	handoff: null,
	total: 3,
	estimated: true,
	missing: ["handoff"],
};
const threshold: ThresholdInfo = {
	pruneAt: 1,
	handoffAt: 2,
	source: "config-fallback",
	modelKey: "p/m",
	reason: "test",
	windowCap: 3,
};

/** The model view as text: raw entries, hidden ones as stubs. */
const view = (hidden: CutRecord["hidden"]) =>
	entries
		.map((e) => {
			const record = hidden.find((h) => h.entryId === e.id);
			return `${e.kind}: ${record ? `[hidden ${record.reason} ${record.entryId}]` : e.text}`;
		})
		.join("\n");

const turns = () => {
	say("assistant", "thinking about the next step");
	say("assistant", "done with that step");
};

function scenario() {
	entries = [];
	counter = 0;
	say("user", "Fix the session cache.  Never push.");
	const statusA = run("bash", { command: "git status" }, body("status"));
	const statusB = run("bash", { command: "git status" }, body("status"));
	const build = run("bash", { command: "npm run build" }, `${body("build")}\nbuilt in 3s`);
	const failing = run("bash", { command: "npm test" }, `${body("test")}\n FAIL cache.test.ts\n1 failed`, { isError: true });
	turns();
	return { statusA, statusB, build, failing };
}

const plan = (over: Partial<Parameters<typeof planBatchPrune>[0]> = {}) =>
	planBatchPrune({ entries, state: state(), boundary: { kind: "step-complete" }, ...over });

describe("C8 smart pruning, working set and verbatim chat", () => {
	it("collapses duplicates and the finished build, keeps the open failure", () => {
		const { statusA, statusB, build, failing } = scenario();
		const result = plan();
		expect(result?.boundary).toBe("todo-done");
		expect(result?.hidden.map((h) => [h.entryId, h.reason, h.keptEntryId])).toEqual([
			[build.id, "completed-log", undefined],
			[statusB.id, "duplicate-output", statusA.id],
		]);
		expect(result?.protected).toContainEqual({ entryId: failing.id, reason: "open-error" });
		expect(result?.hidden.every((h) => h.tokensSaved > 0)).toBe(true);
	});

	it("keeps chat verbatim and in order, the raw log untouched, and stubs point back to it", () => {
		const { build } = scenario();
		const raw = structuredClone(entries);
		const hidden = plan()?.hidden ?? [];
		const pruned = view(hidden);
		const chat = (text: string) => text.split("\n").filter((l) => /^(user|assistant):/.test(l));
		expect(chat(pruned)).toEqual(chat(view([])));
		expect(entries).toEqual(raw);
		expect(pruned).not.toContain("build output line number 3");
		const original = historyRead(entries, state(), { entryId: build.id });
		expect(original.found && original.text).toContain("build output line number 3");
	});

	it("never calls something disposable for its age or size", () => {
		entries = [];
		say("user", "look around");
		const huge = run("read", { path: "src/a.ts" }, body("a").repeat(50));
		const diff = run("bash", { command: "git diff" }, body("diff").repeat(50));
		const piped = run("bash", { command: "npm test | tail -5" }, `${body("t")}\n39 failed`);
		for (let i = 0; i < 10; i++) turns();
		expect(plan()).toBeNull();
		const { protected: kept } = identifyWorkingSet(entries, state());
		expect(kept).toContainEqual({ entryId: huge.id, reason: "ambiguous" });
		expect(kept).toContainEqual({ entryId: diff.id, reason: "ambiguous" });
		expect(kept).toContainEqual({ entryId: piped.id, reason: "open-error" });
	});

	it("hides a pre-edit read only once a newer read covers it", () => {
		entries = [];
		say("user", "refactor");
		const before = run("read", { path: "apps/server/voiceCall.ts" }, body("v1"));
		const other = run("read", { path: "apps/web/voiceCall.ts" }, body("web"));
		run("edit", { path: "apps/server/voiceCall.ts" }, "edited");
		turns();
		expect(plan()).toBeNull();
		const after = run("read", { path: "apps/server/voiceCall.ts" }, body("v2"));
		turns();
		expect(plan()?.hidden).toMatchObject([{ entryId: before.id, reason: "stale-read", keptEntryId: after.id }]);
		expect(plan({ requiredEntryIds: new Set([before.id]) })).toBeNull();
		const working = identifyWorkingSet(entries, state());
		expect(working.normalizedPaths.some((p) => p.endsWith("apps/server/voicecall.ts") || p.endsWith("apps/server/voiceCall.ts"))).toBe(true);
		expect(working.protected).toContainEqual({ entryId: after.id, reason: "working-set" });
		expect(working.protected).toContainEqual({ entryId: other.id, reason: "ambiguous" });
	});

	it("treats a failure as finished once the same command passes", () => {
		entries = [];
		say("user", "go");
		const failed = run("bash", { command: "npm test" }, `${body("x")}\n1 failed`, { isError: true });
		run("bash", { command: "npm test" }, `${body("y")}\nall passed`);
		turns();
		expect(plan()?.hidden.map((h) => h.entryId)).toContain(failed.id);
		expect(identifyWorkingSet(entries, state()).openErrorEntryIds).toEqual([]);
	});

	it("protects sources of active constraints and open tasks", () => {
		const { build } = scenario();
		const rules = [
			{ id: "r", text: "x", scope: "*", source: "project-spec" as const, sourceEntryId: build.id, status: "active" as const },
		];
		expect(plan({ state: state({ rules }) })?.hidden.map((h) => h.entryId)).not.toContain(build.id);
		const tasks = [{ id: "t", title: "x", status: "open" as const, scope: "*", sourceEntryId: build.id }];
		expect(plan({ state: state({ tasks }) })?.hidden.map((h) => h.entryId)).not.toContain(build.id);
	});

	it("hides one codemode section and leaves the failing test visible", () => {
		entries = [];
		say("user", "go");
		const read = run("read", { path: "src/cache.ts" }, body("cache"));
		const failure = "FAIL test/cache.test.ts > expires\nAssertionError: expected 1 to be 0";
		const nested = (n: number, toolName: string, args: Record<string, unknown>, output: string): NestedCallInfo => ({
			toolCallId: `cm/${n}`,
			parentToolCallId: "cm",
			toolName,
			args,
			output,
			status: "ok",
		});
		const script = run("codemode", { code: "..." }, `${failure}\n---\n${body("cache")}`, {
			nestedCalls: [
				nested(1, "read", { path: "src/cache.ts" }, body("cache")),
				nested(2, "bash", { command: "npm test" }, failure),
			],
			nestedComplete: true,
		});
		turns();
		expect(plan()?.hidden).toMatchObject([
			{ entryId: script.id, nestedToolCallId: "cm/1", reason: "duplicate-output", keptEntryId: read.id },
		]);
	});
});

describe("C9 batching and semantic boundaries", () => {
	it("waits for a boundary while there is headroom", () => {
		scenario();
		expect(plan({ boundary: { kind: "mid-step" } })).toBeNull();
		for (const kind of ["step-complete", "todo-complete", "turn-end"] as const) {
			expect(plan({ boundary: { kind } })?.hidden).toHaveLength(2);
		}
		expect(plan({ boundary: { kind: "mid-step" }, tightWindow: true })?.boundary).toBe("tight-headroom");
	});

	it("never cuts while a call has no result, even when tight", () => {
		scenario();
		push({ kind: "assistant", text: "running", toolCalls: [{ toolCallId: "open", toolName: "bash", args: {} }] });
		expect(plan({ tightWindow: true })).toBeNull();
		push({ kind: "tool-result", toolCallId: "open", toolName: "bash", text: "ok" });
		expect(plan({ tightWindow: true })?.hidden).toHaveLength(2);
	});

	it("leaves recent turns alone and is a no-op when nothing is disposable", () => {
		entries = [];
		say("user", "go");
		run("bash", { command: "npm run build" }, body("build"));
		expect(plan()).toBeNull();
		entries = [];
		say("user", "hi");
		turns();
		expect(plan()).toBeNull();
	});

	it("changes the prefix once per batch and stays pruned after a restart", () => {
		scenario();
		const first = plan();
		if (!first) throw new Error("expected a batch");
		const cut = buildPruneCut({
			plan: first,
			state: state(),
			id: "cut1",
			timestamp: 1,
			snapshotEntryId: entries.at(-1)?.id ?? "",
			before: tokens,
			after: tokens,
			threshold,
		});
		expect(JSON.stringify(cut)).not.toContain("output line number");

		const afterBatch = view(cut.hidden);
		const restarted = state({ cuts: [JSON.parse(JSON.stringify(cut)) as CutRecord], activeCutId: "cut1" });
		expect(plan({ state: restarted })).toBeNull();
		say("assistant", "one more turn");
		expect(plan({ state: restarted })).toBeNull();
		expect(view(cut.hidden).startsWith(afterBatch)).toBe(true);

		const later = run("bash", { command: "git status" }, body("status"));
		turns();
		const second = plan({ state: restarted });
		expect(second?.hidden.map((h) => h.entryId)).toEqual([later.id]);
		if (!second) return;
		const next = buildPruneCut({ ...cut, plan: second, state: restarted, id: "cut2" });
		expect(next.previousCutId).toBe("cut1");
		expect(next.hidden).toHaveLength(3);
		expect(view(next.hidden).startsWith(afterBatch)).toBe(true);
	});
});
