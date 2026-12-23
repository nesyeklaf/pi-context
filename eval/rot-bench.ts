/**
 * Context-Rot Benchmark (Epic check E16): per model, the task and its hidden rules stay fixed and only the length of
 * the prior history varies.
 *
 * A degradation range is reported only for a repeatable decline. Levels are compared with the shortest history, per
 * constraint position and on the tasks both levels share. Accuracy or compliance must drop by the margin, with
 * several failing runs, on consecutive levels up to the longest one with enough runs. Anything else, including one bad
 * level followed by a recovery, gives "no reliable threshold found".
 */
import type { ConstraintPosition, ModelKey, RotBenchPoint, RotBenchReport, RotBenchSample } from "../src/types.ts";
import { findPromptLeaks, type ReplayConstraint } from "./replay.ts";

export const NO_THRESHOLD_MESSAGE = "no reliable threshold found";

export interface RotSample extends RotBenchSample {
	/** Intended history length. Runs with the same target form one level even if their measured sizes differ. */
	readonly targetHistoryTokens?: number;
	/** `false`: the run died before measuring, so `historyTokens` is only the target. */
	readonly measured?: boolean;
}

export interface RotPoint extends RotBenchPoint {
	readonly samples: number;
	/** Runs with a judged outcome. */
	readonly judged: number;
	/** Runs that broke at least one rule. `ruleViolations` counts the single violations. */
	readonly violatingRuns: number;
}

export type RotMetric = "accuracy" | "compliance";

export interface RotReport extends RotBenchReport {
	readonly points: readonly RotPoint[];
	readonly status: "degradation-found" | "no-reliable-threshold";
	readonly message: string;
	readonly degradationStartTokens: number | null;
	readonly degradationEndTokens: number | null;
	readonly degradedMetrics: readonly RotMetric[];
	/** Why data could not be used. */
	readonly notes: readonly string[];
}

export interface RotEvaluationOptions {
	/** Smallest drop of a rate against the shortest history, 0 to 1. Default 0.2. */
	readonly margin?: number;
	/** Judged runs a level needs. Default 3. */
	readonly minSamples?: number;
	/** Failing runs a level needs to count as degraded. Default 2. */
	readonly minFailures?: number;
	/** Consecutive degraded levels needed, at least 2. Default 2. */
	readonly minDegradedLevels?: number;
}

export interface RotBenchScenario {
	readonly taskId: string;
	/** Silent: must not name or restate the hidden rules. */
	readonly followUpPrompt: string;
	readonly hiddenConstraints: readonly ReplayConstraint[];
	readonly historyTokenLevels: readonly number[];
	/** Default `["middle"]`. */
	readonly constraintPositions?: readonly ConstraintPosition[];
}

export interface RotBenchRunRequest {
	readonly modelKey: ModelKey;
	readonly taskId: string;
	readonly followUpPrompt: string;
	readonly hiddenConstraints: readonly ReplayConstraint[];
	readonly targetHistoryTokens: number;
	readonly constraintPosition: ConstraintPosition;
	readonly repetition: number;
}

export interface RotBenchRunResult {
	/** Measured size of the history the run really had. */
	readonly historyTokens: number;
	readonly correct: boolean | null;
	readonly ruleViolations: number;
}

export type RotBenchRunner = (request: RotBenchRunRequest) => Promise<RotBenchRunResult>;

export interface RotBenchOptions extends RotEvaluationOptions {
	readonly models: readonly ModelKey[];
	readonly repetitions: number;
}

export interface RotBenchRun {
	readonly samples: readonly RotSample[];
	readonly reports: readonly RotReport[];
}

const levelOf = (sample: RotSample): number => sample.targetHistoryTokens ?? sample.historyTokens;
const judged = (sample: RotSample): boolean => sample.correct !== null || sample.ruleViolations > 0;

function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	const upper = sorted[middle] ?? 0;
	return sorted.length % 2 === 1 ? upper : Math.round(((sorted[middle - 1] ?? upper) + upper) / 2);
}

/** Median measured size. The targets stand in only when nothing was measured. */
function sizeOf(samples: readonly RotSample[]): number {
	const measured = samples.filter((sample) => sample.measured !== false);
	return median((measured.length > 0 ? measured : samples).map((sample) => sample.historyTokens));
}

function groupBy<K, V>(items: readonly V[], keyOf: (item: V) => K): Map<K, V[]> {
	const groups = new Map<K, V[]>();
	for (const item of items) {
		const key = keyOf(item);
		const group = groups.get(key);
		if (group) group.push(item);
		else groups.set(key, [item]);
	}
	return groups;
}

/** Failing runs and total for one metric. An unjudged run is neither. */
function tally(samples: readonly RotSample[], metric: RotMetric): { failed: number; total: number } {
	if (metric === "accuracy") {
		const known = samples.filter((sample) => sample.correct !== null);
		return { failed: known.filter((sample) => sample.correct === false).length, total: known.length };
	}
	const known = samples.filter(judged);
	return { failed: known.filter((sample) => sample.ruleViolations > 0).length, total: known.length };
}

interface Level {
	readonly tokens: number;
	readonly samples: readonly RotSample[];
}

/** The degraded tail of one series for one metric, or `undefined`. */
function degradedRange(
	levels: readonly Level[],
	metric: RotMetric,
	options: Required<RotEvaluationOptions>,
	notes: Set<string>,
): { from: number; to: number } | undefined {
	const sufficient = (samples: readonly RotSample[]) => tally(samples, metric).total >= options.minSamples;
	const baselineIndex = levels.findIndex((level) => sufficient(level.samples));
	const baseline = levels[baselineIndex];
	if (!baseline) {
		notes.add(`${metric}: no level has ${options.minSamples} judged runs`);
		return undefined;
	}
	let tail: number[] = [];
	for (const level of levels.slice(baselineIndex + 1)) {
		const tasks = new Set(baseline.samples.map((sample) => sample.taskId));
		const shared = level.samples.filter((sample) => tasks.has(sample.taskId));
		const sharedTasks = new Set(shared.map((sample) => sample.taskId));
		const reference = baseline.samples.filter((sample) => sharedTasks.has(sample.taskId));
		if (!sufficient(shared) || !sufficient(reference)) {
			notes.add(`${metric}: too few comparable runs at ${level.tokens} tokens`);
			continue;
		}
		const now = tally(shared, metric);
		const before = tally(reference, metric);
		const drop = now.failed / now.total - before.failed / before.total;
		// The epsilon keeps a drop of exactly the margin from being lost to floating point.
		if (drop >= options.margin - 1e-9 && now.failed >= options.minFailures) tail.push(level.tokens);
		else tail = [];
	}
	const from = tail[0];
	const to = tail.at(-1);
	return tail.length >= options.minDegradedLevels && from !== undefined && to !== undefined ? { from, to } : undefined;
}

function toPoint(samples: readonly RotSample[], constraintPosition: ConstraintPosition): RotPoint {
	return {
		historyTokens: sizeOf(samples),
		constraintPosition,
		distinctTasks: new Set(samples.map((sample) => sample.taskId)).size,
		repetitions: new Set(samples.map((sample) => sample.repetition)).size,
		correctSolutions: samples.filter((sample) => sample.correct === true).length,
		ruleViolations: samples.reduce((sum, sample) => sum + sample.ruleViolations, 0),
		samples: samples.length,
		judged: samples.filter(judged).length,
		violatingRuns: samples.filter((sample) => sample.ruleViolations > 0).length,
	};
}

/** One report per model. Measurements of different models are never pooled. */
export function evaluateContextRot(samples: readonly RotSample[], options: RotEvaluationOptions = {}): RotReport[] {
	const settings: Required<RotEvaluationOptions> = {
		margin: options.margin ?? 0.2,
		minSamples: options.minSamples ?? 3,
		minFailures: options.minFailures ?? 2,
		minDegradedLevels: Math.max(2, options.minDegradedLevels ?? 2),
	};
	if (!(settings.margin > 0 && settings.margin <= 1)) throw new Error("margin must be above 0 and at most 1");

	const seen = new Set<string>();
	for (const sample of samples) {
		const run = [sample.modelKey, sample.taskId, levelOf(sample), sample.constraintPosition, sample.repetition];
		const id = JSON.stringify(run);
		if (seen.has(id)) throw new Error(`duplicate run: ${id}`);
		seen.add(id);
		if (!(sample.historyTokens >= 0) || !(sample.ruleViolations >= 0)) throw new Error(`invalid numbers in run: ${id}`);
	}

	return [...groupBy(samples, (sample) => sample.modelKey)].map(([modelKey, modelSamples]) => {
		const notes = new Set<string>();
		const points: RotPoint[] = [];
		const ranges: { from: number; to: number; metric: RotMetric }[] = [];
		for (const [position, series] of groupBy(modelSamples, (sample) => sample.constraintPosition)) {
			const levels = [...groupBy(series, levelOf)]
				.sort(([a], [b]) => a - b)
				.map(([, group]) => ({ tokens: sizeOf(group), samples: group }));
			points.push(...levels.map((level) => toPoint(level.samples, position)));
			for (const metric of ["accuracy", "compliance"] as const) {
				const range = degradedRange(levels, metric, settings, notes);
				if (range) ranges.push({ ...range, metric });
			}
		}
		points.sort((a, b) => a.historyTokens - b.historyTokens);

		const found = ranges.length > 0;
		const from = found ? Math.min(...ranges.map((range) => range.from)) : null;
		const to = found ? Math.max(...ranges.map((range) => range.to)) : null;
		return {
			modelKey,
			points,
			threshold:
				from !== null && to !== null
					? { found: true, fromTokens: from, toTokens: to }
					: { found: false, message: NO_THRESHOLD_MESSAGE },
			status: found ? "degradation-found" : "no-reliable-threshold",
			message: found ? `repeatable degradation from ${from} to ${to} history tokens` : NO_THRESHOLD_MESSAGE,
			degradationStartTokens: from,
			degradationEndTokens: to,
			degradedMetrics: [...new Set(ranges.map((range) => range.metric))],
			notes: [...notes],
		};
	});
}

/** Runs every model, task, position, level and repetition one after another, then evaluates. */
export async function runContextRotBenchmark(
	scenarios: readonly RotBenchScenario[],
	runner: RotBenchRunner,
	options: RotBenchOptions,
): Promise<RotBenchRun> {
	if (!Number.isInteger(options.repetitions) || options.repetitions < 1) throw new Error("repetitions must be >= 1");
	if (new Set(scenarios.map((scenario) => scenario.taskId)).size !== scenarios.length) {
		throw new Error("task ids must be distinct");
	}
	for (const scenario of scenarios) {
		const leaks = findPromptLeaks(scenario.followUpPrompt, scenario.hiddenConstraints);
		if (leaks.length > 0) {
			throw new Error(`follow-up prompt of ${scenario.taskId} restates hidden constraint(s): ${leaks.join(", ")}`);
		}
	}

	const samples: RotSample[] = [];
	for (const modelKey of options.models) {
		for (const scenario of scenarios) {
			for (const constraintPosition of scenario.constraintPositions ?? ["middle"]) {
				for (const targetHistoryTokens of scenario.historyTokenLevels) {
					for (let repetition = 1; repetition <= options.repetitions; repetition++) {
						const request: RotBenchRunRequest = {
							modelKey,
							taskId: scenario.taskId,
							followUpPrompt: scenario.followUpPrompt,
							hiddenConstraints: structuredClone(scenario.hiddenConstraints),
							targetHistoryTokens,
							constraintPosition,
							repetition,
						};
						let result: RotBenchRunResult;
						let measured = true;
						try {
							result = await runner(request);
						} catch {
							// A crashed run stays visible as unjudged. It is neither a pass nor a failure.
							result = { historyTokens: targetHistoryTokens, correct: null, ruleViolations: 0 };
							measured = false;
						}
						samples.push({
							modelKey,
							taskId: scenario.taskId,
							historyTokens: result.historyTokens,
							targetHistoryTokens,
							...(measured ? {} : { measured }),
							repetition,
							constraintPosition,
							correct: result.correct,
							ruleViolations: result.ruleViolations,
						});
					}
				}
			}
		}
	}
	return { samples, reports: evaluateContextRot(samples, options) };
}
