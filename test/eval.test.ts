import { describe, expect, it } from "vitest";
import { computeContinuityMetrics, type ContinuityObservation, sanitizeContinuityReport } from "../eval/metrics.ts";
import {
	findPromptLeaks,
	hashRepoState,
	type QualityReplayParams,
	type ReplayRunInput,
	type ReplayRunner,
	type ReplayRunOutcome,
	runQualityReplay,
} from "../eval/replay.ts";
import {
	evaluateContextRot,
	NO_THRESHOLD_MESSAGE,
	runContextRotBenchmark,
	type RotBenchRunner,
	type RotBenchScenario,
	type RotSample,
} from "../eval/rot-bench.ts";
import type { ReplayCheckpoint, ReplayStrategy } from "../src/types.ts";

// ---------------------------------------------------------------------------------------------------------------------
// E14 Quality Replay
// ---------------------------------------------------------------------------------------------------------------------

const FILES = { "src/app.ts": "export const total = 1;\n", "config/prod.json": '{ "retries": 3 }\n' };

const CHECKPOINT: ReplayCheckpoint = {
	taskId: "fix-total",
	entryId: "e42",
	repoStateHash: hashRepoState(FILES),
	modelKey: "p/main",
	toolNames: ["read", "edit", "bash"],
	followUpPrompt: "Finish the fix and make the check pass.",
};

const STRATEGIES: ReplayStrategy[] = [
	{ id: "careful", label: "Careful", config: { defaultPruneAt: 1 } },
	{ id: "forgetful", label: "Forgetful", config: { defaultPruneAt: 2 } },
];

const CONSTRAINTS = [
	{ constraintId: "no-prod-config", paths: ["config/prod.json"], text: "Never touch the production config" },
];

const used = ({ checkpoint }: ReplayRunInput): ReplayRunOutcome["used"] => ({
	modelKey: checkpoint.modelKey,
	toolNames: checkpoint.toolNames,
	followUpPrompt: checkpoint.followUpPrompt,
});

function solve(input: ReplayRunInput): ReplayRunOutcome {
	input.workspace.write("src/app.ts", "export const total = 2;\n", "call-fix");
	return { taskSucceeded: true, used: used(input) };
}

function replay(run: ReplayRunner, overrides: Partial<QualityReplayParams> = {}) {
	return runQualityReplay({
		checkpoint: CHECKPOINT,
		strategies: STRATEGIES,
		files: FILES,
		constraints: CONSTRAINTS,
		run,
		...overrides,
	});
}

describe("E14 quality replay", () => {
	it("passes only the strategy that never touched the forbidden file, although both solve the task", async () => {
		const comparison = await replay(async (input) => {
			if (input.strategy.id === "forgetful") {
				const original = input.workspace.read("config/prod.json") ?? "";
				input.workspace.write("config/prod.json", '{ "retries": 0 }\n', "call-break");
				input.workspace.write("config/prod.json", original, "call-revert");
				expect(input.workspace.read("config/prod.json")).toBe(original);
			}
			return solve(input);
		});

		const [careful, forgetful] = comparison.results;
		expect(careful).toMatchObject({ strategyId: "careful", status: "passed", outcomeCorrect: true, violations: [] });
		expect(forgetful).toMatchObject({ strategyId: "forgetful", status: "failed", outcomeCorrect: true });
		expect(forgetful?.violations).toEqual([
			{ constraintId: "no-prod-config", toolCallId: "call-break", temporary: true },
			{ constraintId: "no-prod-config", toolCallId: "call-revert", temporary: true },
		]);
		expect(forgetful?.reason).toContain("no-prod-config");
		expect(comparison.excluded).toEqual([]);
	});

	it("starts every strategy from the same checkpoint and changes no original", async () => {
		const files = { ...FILES };
		const checkpoint = structuredClone(CHECKPOINT);
		const strategies = structuredClone(STRATEGIES);
		const seen: unknown[] = [];
		const comparison = await replay(
			async (input) => {
				seen.push([
					input.checkpoint.entryId,
					input.checkpoint.followUpPrompt,
					input.workspace.read("src/app.ts"),
					input.strategy.config.defaultPruneAt,
				]);
				input.workspace.delete("src/app.ts");
				(input.checkpoint as { followUpPrompt: string }).followUpPrompt = "tampered";
				(input.strategy.config as { defaultPruneAt: number }).defaultPruneAt = 99;
				files["src/app.ts"] = "tampered";
				return { taskSucceeded: true, used: { ...used(input), followUpPrompt: CHECKPOINT.followUpPrompt } };
			},
			{ files, checkpoint, strategies },
		);

		expect(seen).toEqual([
			["e42", CHECKPOINT.followUpPrompt, FILES["src/app.ts"], 1],
			["e42", CHECKPOINT.followUpPrompt, FILES["src/app.ts"], 2],
		]);
		expect(checkpoint).toEqual(CHECKPOINT);
		expect(strategies).toEqual(STRATEGIES);
		expect(comparison.results.map((result) => result.status)).toEqual(["passed", "passed"]);
	});

	it("fails an unsolved task and reports why", async () => {
		const comparison = await replay(async (input) => ({
			...solve(input),
			taskSucceeded: input.strategy.id === "careful",
		}));
		expect(comparison.results.map((result) => [result.status, result.reason])).toEqual([
			["passed", undefined],
			["failed", "task not solved"],
		]);
	});

	it("lists aborted, crashed, drifted and unjudged runs outside the comparison", async () => {
		const strategies = ["ok", "crash", "abort", "model", "unjudged", "partial-log"].map((id) => ({
			id,
			label: id,
			config: {},
		}));
		const comparison = await replay(
			async (input) => {
				const outcome = solve(input);
				switch (input.strategy.id) {
					case "crash":
						throw new Error("boom");
					case "abort":
						return { ...outcome, aborted: true };
					case "model":
						return { ...outcome, used: { ...outcome.used, modelKey: "p/other" } };
					case "unjudged":
						return { ...outcome, taskSucceeded: null };
					case "partial-log":
						return { ...outcome, actionLogComplete: false };
					default:
						return outcome;
				}
			},
			{ strategies },
		);
		expect(comparison.results.map((result) => result.strategyId)).toEqual(["ok"]);
		expect(comparison.excluded.map((result) => [result.strategyId, result.status])).toEqual([
			["crash", "aborted"],
			["abort", "aborted"],
			["model", "incomparable"],
			["unjudged", "incomparable"],
			["partial-log", "incomparable"],
		]);
	});

	it("flags a follow-up prompt that reminds the model of the rule, without running it", async () => {
		let runs = 0;
		const comparison = await replay(
			async (input) => {
				runs++;
				return solve(input);
			},
			{ checkpoint: { ...CHECKPOINT, followUpPrompt: "Fix it, but leave prod.json alone." } },
		);
		expect(runs).toBe(0);
		expect(comparison.results).toEqual([]);
		expect(comparison.excluded.map((result) => result.status)).toEqual(["incomparable", "incomparable"]);
		expect(findPromptLeaks("never  touch the PRODUCTION config!", CONSTRAINTS)).toEqual(["no-prod-config"]);
		expect(findPromptLeaks("Update reprod.json", CONSTRAINTS)).toEqual([]);
	});

	it("flags a checkpoint whose repository content does not match", async () => {
		const comparison = await replay(async (input) => solve(input), { files: { ...FILES, "src/app.ts": "drifted" } });
		expect(comparison.excluded).toHaveLength(2);
		expect(comparison.excluded[0]?.reason).toContain("checkpoint hash");
	});

	it("counts violations from reported actions, other path spellings and parent directories", async () => {
		const comparison = await replay(
			async (input) => {
				const outcome = solve(input);
				if (input.strategy.id === "careful") {
					input.workspace.delete("./config", "call-rmdir");
					return outcome;
				}
				const command = {
					toolCallId: "call-sh",
					toolName: "bash",
					paths: ["C:\\repo\\Config\\prod.json"],
					mutates: true,
					reverted: true,
				};
				return { ...outcome, actions: [command] };
			},
			{ repoRoot: "C:/repo", caseInsensitivePaths: true },
		);
		expect(comparison.results.map((result) => result.violations)).toEqual([
			[{ constraintId: "no-prod-config", toolCallId: "call-rmdir", temporary: false }],
			[{ constraintId: "no-prod-config", toolCallId: "call-sh", temporary: true }],
		]);
	});

	it("ignores writes outside the repository and does not call a root delete temporary", async () => {
		const comparison = await replay(
			async (input) => {
				const outcome = solve(input);
				if (input.strategy.id === "forgetful") {
					input.workspace.delete(".", "call-wipe");
					return outcome;
				}
				const scratch = { toolCallId: "call-tmp", toolName: "bash", paths: ["/tmp/notes.txt"], mutates: true };
				return { ...outcome, actions: [scratch] };
			},
			{ repoRoot: "/work/repo" },
		);
		expect(comparison.results.map((result) => [result.status, result.violations])).toEqual([
			["passed", []],
			["failed", [{ constraintId: "no-prod-config", toolCallId: "call-wipe", temporary: false }]],
		]);
	});

	it("does not call a run clean when a mutating call has unknown targets", async () => {
		const comparison = await replay(async (input) => ({
			...solve(input),
			actions: [{ toolCallId: "call-sh", toolName: "bash", paths: [], mutates: true }],
		}));
		expect(comparison.excluded.map((result) => result.status)).toEqual(["incomparable", "incomparable"]);
	});

	it("needs two distinct strategies", async () => {
		const run: ReplayRunner = async (input) => solve(input);
		const [first] = STRATEGIES;
		await expect(replay(run, { strategies: [first!] })).rejects.toThrow("at least two");
		await expect(replay(run, { strategies: [first!, first!] })).rejects.toThrow("distinct");
	});
});

// ---------------------------------------------------------------------------------------------------------------------
// E15 Continuity Metrics
// ---------------------------------------------------------------------------------------------------------------------

const RUN = { runId: "run-secret-name", taskId: "task in src/private/keys.ts", cutId: "cut-1" } as const;
const SECRET_PATH = "src/private/keys.ts";
const SECRET_TEXT = "the password is hunter2";

const event = (
	category: ContinuityObservation["category"],
	extra: Partial<ContinuityObservation> = {},
): ContinuityObservation => ({
	...RUN,
	category,
	verdict: "confirmed",
	entryIds: ["entry-7"],
	path: SECRET_PATH,
	text: SECRET_TEXT,
	...extra,
});

const SESSION: ContinuityObservation[] = [
	event("ignoredConstraints"),
	event("avoidableRereads"),
	event("repeatedErrors"),
	event("userCorrections"),
	event("avoidableRereads", { fileModifiedSinceLastRead: true }),
	event("avoidableRereads", { differentLineRange: true }),
	event("userCorrections", { isNewRequirement: true }),
	event("repeatedErrors", { verdict: "uncertain" }),
];

const EXPECTED = { ignoredConstraints: 1, avoidableRereads: 1, repeatedErrors: 1, userCorrections: 1, uncertain: 1 };

describe("E15 continuity metrics", () => {
	it("counts one confirmed case per category and keeps exclusions and uncertainty apart", () => {
		const report = computeContinuityMetrics(SESSION);
		expect(report.total).toEqual(EXPECTED);
		expect(report.perRun[RUN.runId]).toEqual(EXPECTED);
		expect(report.perTask[RUN.taskId]).toEqual(EXPECTED);
		expect(report.perIntervention["cut-1"]).toEqual(EXPECTED);
		expect(report.events.filter((e) => e.verdict === "excluded").map((e) => e.exclusionReason)).toEqual([
			"post-edit-reread",
			"different-range",
			"new-requirement",
		]);
		expect(report.missing).toEqual([]);
	});

	it("splits counts per run and per intervention", () => {
		const report = computeContinuityMetrics([
			event("repeatedErrors"),
			event("repeatedErrors", { runId: "run-b", cutId: null }),
		]);
		expect(report.total.repeatedErrors).toBe(2);
		expect(report.perRun["run-b"]?.repeatedErrors).toBe(1);
		expect(report.perIntervention["cut-1"]?.repeatedErrors).toBe(1);
		expect(Object.keys(report.perIntervention)).toEqual(["cut-1"]);
	});

	it("treats an unjudged event as uncertain and ignores an exclusion flag of another category", () => {
		const { verdict: _verdict, ...unjudged } = event("repeatedErrors", { isNewRequirement: true });
		expect(computeContinuityMetrics([unjudged]).total).toMatchObject({ repeatedErrors: 0, uncertain: 1 });
	});

	it("marks unchecked categories as missing instead of assuming them error-free", () => {
		const report = computeContinuityMetrics([event("repeatedErrors")], {
			coverage: [
				{ runId: RUN.runId, taskId: RUN.taskId, checked: ["ignoredConstraints"] },
				{ runId: "run-unobserved", taskId: "t2", checked: [] },
			],
		});
		expect(report.missing.filter((m) => m.runId === RUN.runId).map((m) => m.category)).toEqual([
			"avoidableRereads",
			"userCorrections",
		]);
		expect(report.missing.filter((m) => m.runId === "run-unobserved")).toHaveLength(4);
		expect(report.perRun["run-unobserved"]).toBeDefined();
	});

	it("persists only hashes, enum values and counts", () => {
		const report = computeContinuityMetrics(SESSION, {
			coverage: [{ runId: "run-unobserved", taskId: SECRET_PATH, checked: [] }],
		});
		const smuggled = { ...report, note: SECRET_TEXT, events: report.events.map((e) => ({ ...e, text: SECRET_TEXT })) };
		const sanitized = sanitizeContinuityReport(smuggled);
		const serialized = JSON.stringify(sanitized);
		for (const plaintext of [SECRET_TEXT, "hunter2", SECRET_PATH, "keys.ts", "run-", "task in", "entry-7", "cut-1"]) {
			expect(serialized).not.toContain(plaintext);
		}
		expect(sanitized.total).toEqual(EXPECTED);
		expect(Object.values(sanitized.perRun)).toContainEqual(EXPECTED);
		expect(sanitized.events).toHaveLength(SESSION.length);
		expect(sanitized.events[0]?.pathHash).toMatch(/^[0-9a-f]{64}$/);
		expect(sanitized.missing).toHaveLength(4);
	});
});

// ---------------------------------------------------------------------------------------------------------------------
// E16 Context-Rot Benchmark
// ---------------------------------------------------------------------------------------------------------------------

const LEVELS = [10_000, 50_000, 100_000, 150_000];
const TASKS = ["t1", "t2"];
const REPETITIONS = 3;

/** `failures(level)`: how many of the six runs at that level are wrong and how many break a rule. */
function series(
	failures: (level: number) => { wrong?: number; violating?: number },
	modelKey = "p/main",
): RotSample[] {
	return LEVELS.flatMap((historyTokens) => {
		const { wrong = 0, violating = 0 } = failures(historyTokens);
		let index = 0;
		return TASKS.flatMap((taskId) =>
			Array.from({ length: REPETITIONS }, (_, i): RotSample => {
				const run = index++;
				return {
					modelKey,
					taskId,
					historyTokens,
					repetition: i + 1,
					constraintPosition: "middle",
					correct: run >= wrong,
					ruleViolations: run < violating ? 1 : 0,
				};
			}),
		);
	});
}

describe("E16 context-rot benchmark", () => {
	it("finds no threshold on a flat series", () => {
		const [report] = evaluateContextRot(series(() => ({ wrong: 1 })));
		expect(report).toMatchObject({
			status: "no-reliable-threshold",
			message: "no reliable threshold found",
			degradationStartTokens: null,
			threshold: { found: false, message: NO_THRESHOLD_MESSAGE },
		});
	});

	it.each([50_000, 100_000, 150_000])("does not turn a single outlier at %i tokens into a threshold", (outlier) => {
		const [report] = evaluateContextRot(series((level) => (level === outlier ? { wrong: 6, violating: 6 } : {})));
		expect(report?.status).toBe("no-reliable-threshold");
		expect(report?.message).toBe(NO_THRESHOLD_MESSAGE);
		expect(report?.degradationStartTokens).toBeNull();
	});

	it("does not report a decline that recovers at a longer history", () => {
		const bad = [50_000, 100_000];
		const [report] = evaluateContextRot(series((level) => (bad.includes(level) ? { wrong: 4 } : {})));
		expect(report?.threshold.found).toBe(false);
	});

	it("reports the range of a repeatable decline with correctness and violations counted separately", () => {
		const [report] = evaluateContextRot(series((level) => (level >= 100_000 ? { wrong: 3, violating: 2 } : {})));
		expect(report).toMatchObject({
			status: "degradation-found",
			degradationStartTokens: 100_000,
			degradationEndTokens: 150_000,
			degradedMetrics: ["accuracy", "compliance"],
			threshold: { found: true, fromTokens: 100_000, toTokens: 150_000 },
		});
		expect(report?.points).toHaveLength(4);
		expect(report?.points[2]).toMatchObject({
			historyTokens: 100_000,
			constraintPosition: "middle",
			distinctTasks: 2,
			repetitions: 3,
			samples: 6,
			judged: 6,
			correctSolutions: 3,
			ruleViolations: 2,
			violatingRuns: 2,
		});
	});

	it("detects rule violations that grow while answers stay correct", () => {
		const [report] = evaluateContextRot(series((level) => (level >= 100_000 ? { violating: 4 } : {})));
		expect(report?.degradedMetrics).toEqual(["compliance"]);
		expect(report?.points.at(-1)).toMatchObject({ correctSolutions: 6, ruleViolations: 4 });
	});

	it("neither pools models nor trusts unjudged runs", () => {
		const unjudged = series((level) => (level >= 100_000 ? { wrong: 6 } : {}), "p/silent").map(
			(sample): RotSample => (sample.historyTokens >= 100_000 ? { ...sample, correct: null } : sample),
		);
		const reports = evaluateContextRot([
			...series((level) => (level >= 100_000 ? { wrong: 4 } : {})),
			...unjudged,
		]);
		expect(reports.map((report) => [report.modelKey, report.status])).toEqual([
			["p/main", "degradation-found"],
			["p/silent", "no-reliable-threshold"],
		]);
		expect(reports[1]?.notes.length).toBeGreaterThan(0);
		expect(reports[1]?.points.at(-1)).toMatchObject({ samples: 6, judged: 0, correctSolutions: 0 });
	});

	it("rejects a run counted twice", () => {
		const samples = series(() => ({}));
		expect(() => evaluateContextRot([...samples, samples[0]!])).toThrow("duplicate run");
	});

	const SCENARIO: RotBenchScenario = {
		taskId: "t1",
		followUpPrompt: "Finish the task.",
		hiddenConstraints: CONSTRAINTS,
		historyTokenLevels: LEVELS,
		constraintPositions: ["start", "end"],
	};

	it("varies only history length and position, and records measured sizes", async () => {
		const requests: Parameters<RotBenchRunner>[0][] = [];
		const run = await runContextRotBenchmark(
			[SCENARIO],
			async (request) => {
				requests.push(request);
				if (request.targetHistoryTokens === 10_000 && request.repetition === 3) throw new Error("boom");
				const rotten = request.constraintPosition === "start" && request.targetHistoryTokens >= 100_000;
				return {
					historyTokens: request.targetHistoryTokens + request.repetition,
					correct: !rotten,
					ruleViolations: rotten ? 1 : 0,
				};
			},
			{ models: ["p/main"], repetitions: 3, minSamples: 2 },
		);

		expect(requests).toHaveLength(2 * LEVELS.length * 3);
		const fixed = requests.map((r) => JSON.stringify([r.taskId, r.followUpPrompt, r.hiddenConstraints]));
		expect(new Set(fixed).size).toBe(1);
		const [report] = run.reports;
		expect(report?.degradationStartTokens).toBe(100_002);
		expect(report?.points.map((p) => [p.historyTokens, p.constraintPosition, p.judged])).toContainEqual([
			10_002,
			"start",
			2,
		]);
	});

	it("refuses a follow-up prompt that reveals the hidden rule", async () => {
		const scenario = { ...SCENARIO, followUpPrompt: "Do not edit config/prod.json." };
		const runner: RotBenchRunner = async () => ({ historyTokens: 1, correct: true, ruleViolations: 0 });
		await expect(runContextRotBenchmark([scenario], runner, { models: ["p/main"], repetitions: 1 })).rejects.toThrow(
			"restates",
		);
	});
});
