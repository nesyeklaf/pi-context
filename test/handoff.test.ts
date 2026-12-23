// Epic check D11: background shadow handoff, verification, silent retry and the deterministic fallback.
import { describe, expect, it } from "vitest";
import {
	buildDeterministicFallbackCut,
	buildHandoffPrompt,
	ShadowHandoffCoordinator,
	verifyHandoffDraft,
} from "../src/handoff.ts";
import { decidePolicyAction, DEFAULT_CONFIG, resolveThreshold } from "../src/policy.ts";
import { applyStateDelta, createEmptyBranchState, extractDeterministicDelta } from "../src/state.ts";
import { type BranchState, HANDOFF_SECTIONS, type HandoffGenerator, type HandoffRequest, type LogEntry } from "../src/types.ts";
import { projectView } from "../src/view.ts";

const MODEL = "faux/main";

function log(...parts: (Partial<LogEntry> & Pick<LogEntry, "id" | "kind">)[]): LogEntry[] {
	return parts.map((p, i) => ({ parentId: parts[i - 1]?.id ?? null, timestamp: i, text: "", ...p }));
}

const ENTRIES = log(
	{ id: "u1", kind: "user", text: "Build the parser. Never push to the main branch." },
	{ id: "a1", kind: "assistant", toolCalls: [{ toolCallId: "c1", toolName: "todo", args: { action: "create" } }] },
	{ id: "r1", kind: "tool-result", toolCallId: "c1", toolName: "todo", text: "Created #1: Get the test suite green (pending)" },
	{ id: "a2", kind: "assistant", toolCalls: [{ toolCallId: "c2", toolName: "bash", args: { command: "npm test" } }] },
	{ id: "r2", kind: "tool-result", toolCallId: "c2", toolName: "bash", text: `OLD-LOG ${"x".repeat(4000)}` },
	{ id: "a3", kind: "assistant", text: "Two tests still fail." },
);

const TAIL = log(
	{ id: "u2", kind: "user", text: "TAIL-QUESTION: what about the lexer?" },
	{ id: "a4", kind: "assistant", text: "TAIL-ANSWER: the lexer is next." },
);

function stateOf(entries: readonly LogEntry[]): BranchState {
	let state = createEmptyBranchState("b");
	for (const entry of entries) {
		const delta = extractDeterministicDelta(entry, state);
		if (delta) state = applyStateDelta(state, delta);
	}
	return state;
}

const STATE = stateOf(ENTRIES);
const RULE = STATE.rules[0]!;
const TASK = STATE.tasks[0]!;
const threshold = resolveThreshold(DEFAULT_CONFIG, MODEL, 200_000);

const draft = (constraints = "Never push to the main branch.", openTasks = "Get the test suite green: 2 tests fail.") =>
	[
		"## task",
		"Build the parser.",
		"## constraints",
		constraints,
		"## decisions",
		"Recursive descent, because the grammar is small.",
		"## findings",
		"npm test ran.",
		"## failed-approaches",
		"none",
		"## open-tasks",
		openTasks,
		"## next-step",
		"Fix the two failing tests.",
	].join("\n");

function request(entries: readonly LogEntry[] = ENTRIES, state = STATE): HandoffRequest {
	return { modelKey: MODEL, state, snapshotEntryId: entries.at(-1)!.id, view: projectView(entries, state) };
}

/** Returns the drafts in order and records what each request asked. */
function scripted(...drafts: string[]): { generator: HandoffGenerator; requests: HandoffRequest[] } {
	const requests: HandoffRequest[] = [];
	const generator: HandoffGenerator = async (req) => {
		requests.push(req);
		return drafts[Math.min(requests.length, drafts.length) - 1]!;
	};
	return { generator, requests };
}

const consume = (coordinator: ShadowHandoffCoordinator, entries: readonly LogEntry[], state = STATE) =>
	coordinator.consumeReadyHandoff({ entries, state, modelKey: MODEL, threshold });

describe("verifyHandoffDraft", () => {
	it("tracks the fixture's rule and task independently of any draft", () => {
		expect([RULE.text, TASK.title]).toEqual(["Never push to the main branch.", "Get the test suite green"]);
		expect(verifyHandoffDraft(draft(), STATE)).toMatchObject({ ok: true, reasons: [] });
	});

	it("names a missing rule, a contradicted rule and an omitted task", () => {
		expect(verifyHandoffDraft(draft("none"), STATE).missingRuleIds).toEqual([RULE.id]);
		for (const text of [
			"Never push to the main branch. This no longer applies.",
			"You may push to the main branch now.",
		]) {
			expect(verifyHandoffDraft(draft(text), STATE).contradictedRuleIds, text).toEqual([RULE.id]);
		}
		expect(verifyHandoffDraft(draft(undefined, "none"), STATE).missingTaskIds).toEqual([TASK.id]);
	});

	it("rejects every way of calling the open task finished", () => {
		for (const claim of [
			"Get the test suite green: done.",
			"Get the test suite green. The test suite is green now.",
			"[x] Get the test suite green",
			"#1 completed",
		]) {
			const result = verifyHandoffDraft(draft(undefined, claim), STATE);
			expect(result.ok, claim).toBe(false);
			expect(result.falselyClosedTaskIds, claim).toEqual([TASK.id]);
		}
		expect(verifyHandoffDraft(draft(undefined, "Get the test suite green is not done yet."), STATE).ok).toBe(true);
	});

	it("rejects a superseded rule presented as binding and a draft without the required sections", () => {
		const state = applyStateDelta(STATE, {
			version: 1,
			origin: "tracker",
			throughEntryId: "a3",
			rules: [{ ...RULE, status: "superseded", supersededBy: "rule:new" }],
		});
		expect(verifyHandoffDraft(draft(), state).contradictedRuleIds).toEqual([RULE.id]);
		expect(verifyHandoffDraft(draft("none"), state).ok).toBe(true);
		expect(verifyHandoffDraft("Never push to the main branch. Get the test suite green.", STATE).ok).toBe(false);
	});

	it("puts the unclipped view and the retry gaps into the prompt", () => {
		const prompt = buildHandoffPrompt(request().view.messages, STATE, verifyHandoffDraft(draft("none"), STATE));
		expect(prompt).toContain("x".repeat(4000));
		expect(prompt).toContain(`constraint ${RULE.id} is missing`);
	});
});

describe("shadow handoff", () => {
	it("swaps a complete draft in without waiting and keeps newer turns verbatim", async () => {
		const coordinator = new ShadowHandoffCoordinator();
		expect(coordinator.start(request(), scripted(draft()).generator)).toBe(true);
		expect(coordinator.state.status).toBe("running");
		expect(consume(coordinator, ENTRIES)).toBeNull();
		await coordinator.whenIdle();
		expect(coordinator.state).toMatchObject({ status: "ready", draft: { attempt: 1 } });

		const later = [...ENTRIES, ...TAIL.map((e, i) => (i === 0 ? { ...e, parentId: "a3" } : e))];
		const cut = consume(coordinator, later)!;
		expect(cut).toMatchObject({ kind: "handoff", handoffVerified: true, snapshotEntryId: "a3", reversible: true });
		expect(cut.after.total!).toBeLessThan(cut.before.total!);

		const view = projectView(later, { ...STATE, cuts: [cut], activeCutId: cut.id });
		const text = view.messages.map((m) => m.text).join("\n");
		expect(text).not.toContain("OLD-LOG");
		expect(view.messages.find((m) => m.entryId === "u2")).toMatchObject({ origin: "raw", text: TAIL[0]!.text });
		expect(view.messages.find((m) => m.entryId === "a4")).toMatchObject({ origin: "raw", text: TAIL[1]!.text });
		expect(view.warningBanner).toBeUndefined();
		expect(coordinator.state.status).toBe("idle");
	});

	it("retries once, silently, naming the missing rule", async () => {
		const coordinator = new ShadowHandoffCoordinator();
		const { generator, requests } = scripted(draft("none"), draft());
		coordinator.start(request(), generator);
		await coordinator.whenIdle();
		expect(requests).toHaveLength(2);
		expect(requests[0]!.previous).toBeUndefined();
		expect(requests[1]!.previous?.missingRuleIds).toEqual([RULE.id]);
		expect(coordinator.state).toMatchObject({ status: "ready", draft: { attempt: 2 } });
	});

	it("never swaps a draft that claims the open test suite is green", async () => {
		const coordinator = new ShadowHandoffCoordinator();
		const bad = draft(undefined, "Get the test suite green. The test suite is green.");
		const { generator, requests } = scripted(bad);
		coordinator.start(request(), generator);
		await coordinator.whenIdle();
		expect(requests).toHaveLength(2);
		expect(coordinator.state).toMatchObject({
			status: "rejected",
			attempts: 2,
			verification: { falselyClosedTaskIds: [TASK.id] },
		});
		expect(consume(coordinator, ENTRIES)).toBeNull();

		// With headroom left nothing replaces the context, and a later turn may draft again.
		const view = projectView(ENTRIES, STATE);
		const decision = decidePolicyAction({
			visibleTokens: 5_000,
			threshold,
			window: 200_000,
			config: DEFAULT_CONFIG,
			hasDisposable: false,
			shadow: coordinator.state,
		});
		expect(decision.action).toBe("none");
		expect(view.messages.every((m) => m.origin === "raw")).toBe(true);
		expect(coordinator.start(request(), scripted(draft()).generator)).toBe(true);
	});

	it("survives a failing model call", async () => {
		const coordinator = new ShadowHandoffCoordinator();
		coordinator.start(request(), async () => {
			throw new Error("overloaded");
		});
		await coordinator.whenIdle();
		expect(coordinator.state.status).toBe("rejected");
	});

	it("drops a ready draft when a rule it lacks predates the snapshot, or the provider changed", async () => {
		for (const change of ["rule", "provider"] as const) {
			const coordinator = new ShadowHandoffCoordinator();
			coordinator.start(request(), scripted(draft()).generator);
			await coordinator.whenIdle();
			const state =
				change === "rule"
					? applyStateDelta(STATE, {
							version: 1,
							origin: "tracker",
							throughEntryId: "a3",
							rules: [{ ...RULE, id: "rule:late", text: "Always keep the public API stable." }],
						})
					: STATE;
			const modelKey = change === "provider" ? "other/model" : MODEL;
			expect(coordinator.consumeReadyHandoff({ entries: ENTRIES, state, modelKey, threshold }), change).toBeNull();
		}
	});
});

describe("deterministic fallback", () => {
	it("runs only at physical capacity and carries tracked state, user messages and the tail, no model prose", () => {
		const window = 1_100;
		const tight = resolveThreshold({ ...DEFAULT_CONFIG, reserveTokens: 100 }, MODEL, window);
		const entries = [...ENTRIES, ...TAIL.map((e, i) => (i === 0 ? { ...e, parentId: "a3" } : e))];
		const visible = projectView(entries, STATE).breakdown.total!;
		const decide = (visibleTokens: number) =>
			decidePolicyAction({
				visibleTokens,
				threshold: tight,
				window,
				config: DEFAULT_CONFIG,
				hasDisposable: false,
				shadow: { status: "rejected", snapshotEntryId: "a3", attempts: 2 },
			}).action;
		expect(decide(Math.floor(window * 0.95) - 1)).not.toBe("fallback-trim");
		expect(visible).toBeGreaterThan(window * 0.95);
		expect(decide(visible)).toBe("fallback-trim");

		const cut = buildDeterministicFallbackCut(entries, STATE, tight, { id: "fallback-1", now: 1 });
		expect(cut).toMatchObject({ kind: "fallback", fallbackUsed: true, reversible: true });
		expect(cut.handoffVerified).toBeUndefined();
		expect(cut.handoffText).toContain(RULE.text);
		expect(cut.handoffText).toContain(TASK.title);
		expect(cut.hidden.some((h) => h.entryId === "r2" && h.reason === "fallback-trim")).toBe(true);

		const view = projectView(entries, { ...STATE, cuts: [cut], activeCutId: cut.id });
		const text = view.messages.map((m) => m.text).join("\n");
		expect(text).not.toContain("OLD-LOG");
		expect(text).toContain(ENTRIES[0]!.text);
		expect(text).toContain("TAIL-ANSWER");
		expect(view.breakdown.total!).toBeLessThan(window * 0.95);
	});
});

describe("open failures in handoff verification", () => {
	const failure = (approach: string, resolvedBy?: string) =>
		applyStateDelta(createEmptyBranchState("b"), {
			version: 1,
			origin: "deterministic",
			throughEntryId: "e1",
			failures: [{ id: "f1", approach, conditions: [], error: "39 failed", causeKnown: false, sourceEntryId: "e1", scope: "*", ...(resolvedBy ? { resolvedBy } : {}) }],
		});
	const draft = (finding: string) =>
		HANDOFF_SECTIONS.map((s) => `## ${s}\n${s === "findings" ? finding : "none"}`).join("\n");

	it("rejects a green claim while a test run is still failing", () => {
		for (const claim of ["The Windows test suite is green.", "All tests pass.", "Everything passes.", "Alle Tests sind grün."])
			expect(verifyHandoffDraft(draft(claim), failure("bash npm test")).falselyGreenFailureIds, claim).toEqual(["f1"]);
	});

	it("accepts open wording, single tests, resolved runs and failures that are no test run", () => {
		for (const claim of ["Make all tests pass.", "Once the build passes, ship.", "The new parser test passes.", "Not all tests pass."])
			expect(verifyHandoffDraft(draft(claim), failure("bash npm test")).ok, claim).toBe(true);
		expect(verifyHandoffDraft(draft("All tests pass."), failure("bash npm test", "e2")).ok).toBe(true);
		expect(verifyHandoffDraft(draft("All tests pass."), failure("read src/widget.test.ts")).ok).toBe(true);
	});
});
