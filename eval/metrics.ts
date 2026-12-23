/**
 * Continuity metrics (Epic check E15): four rework counters per run, task and intervention.
 *
 * An `uncertain` event is counted on its own, never as an error and never as a pass. A category nobody checked is
 * listed in `missing`, so a zero count is never read as "error-free".
 */
import { createHash } from "node:crypto";
import type {
	ContinuityCategory,
	ContinuityEvent,
	ContinuityMetricCounts,
	ContinuityReport,
	ContinuityVerdict,
	HashDigest,
} from "../src/types.ts";

export const CONTINUITY_CATEGORIES: readonly ContinuityCategory[] = [
	"ignoredConstraints",
	"avoidableRereads",
	"repeatedErrors",
	"userCorrections",
];

type ExclusionReason = NonNullable<ContinuityEvent["exclusionReason"]>;

/** Which category each exclusion belongs to. A reason on another category is ignored. */
const EXCLUSIONS: Readonly<Record<ExclusionReason, ContinuityCategory>> = {
	"post-edit-reread": "avoidableRereads",
	"different-range": "avoidableRereads",
	"new-requirement": "userCorrections",
};

/** One observed candidate for rework. */
export interface ContinuityObservation {
	readonly category: ContinuityCategory;
	/** Absent means nobody judged it, which counts as `uncertain`. */
	readonly verdict?: ContinuityVerdict;
	readonly exclusionReason?: ExclusionReason;
	readonly runId: string;
	readonly taskId: string;
	/** The intervention before the event. */
	readonly cutId?: string | null;
	readonly entryIds?: readonly string[];
	readonly fileModifiedSinceLastRead?: boolean;
	readonly differentLineRange?: boolean;
	readonly isNewRequirement?: boolean;
	/** Only its hash reaches the report. */
	readonly path?: string;
	/** Evidence for whoever judged the event. Never copied into the report. */
	readonly text?: string;
}

/** Declares which categories were actually checked for a task in a run. */
export interface ContinuityCoverage {
	readonly runId: string;
	readonly taskId: string;
	readonly checked: readonly ContinuityCategory[];
}

export interface ContinuityOptions {
	/** Runs listed here appear in the report even without events. A category with an event counts as checked. */
	readonly coverage?: readonly ContinuityCoverage[];
}

export interface ContinuityMetricsEvent extends ContinuityEvent {
	readonly pathHash?: HashDigest;
}

export interface MissingObservation {
	readonly runId: string;
	readonly taskId: string;
	readonly category: ContinuityCategory;
}

export interface ContinuityMetricsReport extends ContinuityReport {
	readonly events: readonly ContinuityMetricsEvent[];
	readonly missing: readonly MissingObservation[];
}

export interface SanitizedContinuityEvent {
	readonly category: ContinuityCategory;
	readonly verdict: ContinuityVerdict;
	readonly exclusionReason?: ExclusionReason;
	readonly runHash: HashDigest;
	readonly taskHash: HashDigest;
	readonly cutHash: HashDigest | null;
	readonly entryHashes: readonly HashDigest[];
	readonly pathHash?: HashDigest;
}

/** Safe to persist: enum values, counts and hashes. Group keys are hashes of the run, task and cut ids. */
export interface SanitizedContinuityReport {
	readonly total: ContinuityMetricCounts;
	readonly perRun: Readonly<Record<string, ContinuityMetricCounts>>;
	readonly perTask: Readonly<Record<string, ContinuityMetricCounts>>;
	readonly perIntervention: Readonly<Record<string, ContinuityMetricCounts>>;
	readonly events: readonly SanitizedContinuityEvent[];
	readonly missing: readonly {
		readonly runHash: HashDigest;
		readonly taskHash: HashDigest;
		readonly category: ContinuityCategory;
	}[];
}

export function hashValue(value: string): HashDigest {
	return createHash("sha256").update(value).digest("hex") as HashDigest;
}

function toEvent(observation: ContinuityObservation): ContinuityMetricsEvent {
	const { category } = observation;
	const candidates: (ExclusionReason | undefined)[] = [
		observation.fileModifiedSinceLastRead ? "post-edit-reread" : undefined,
		observation.differentLineRange ? "different-range" : undefined,
		observation.isNewRequirement ? "new-requirement" : undefined,
		observation.exclusionReason,
	];
	const exclusionReason = candidates.find((reason) => reason !== undefined && EXCLUSIONS[reason] === category);
	const judged = observation.verdict;
	const verdict: ContinuityVerdict = exclusionReason
		? "excluded"
		: judged === "confirmed" || judged === "excluded"
			? judged
			: "uncertain";
	return {
		category,
		verdict,
		...(exclusionReason ? { exclusionReason } : {}),
		runId: observation.runId,
		taskId: observation.taskId,
		cutId: observation.cutId ?? null,
		entryIds: [...(observation.entryIds ?? [])],
		...(observation.path === undefined ? {} : { pathHash: hashValue(observation.path) }),
	};
}

function count(events: readonly ContinuityEvent[]): ContinuityMetricCounts {
	const counts = { ignoredConstraints: 0, avoidableRereads: 0, repeatedErrors: 0, userCorrections: 0, uncertain: 0 };
	for (const event of events) {
		if (event.verdict === "confirmed") counts[event.category] += 1;
		else if (event.verdict === "uncertain") counts.uncertain += 1;
	}
	return counts;
}

function countBy(
	events: readonly ContinuityEvent[],
	keys: readonly string[],
	keyOf: (event: ContinuityEvent) => string | null,
): Record<string, ContinuityMetricCounts> {
	const groups = new Map<string, ContinuityEvent[]>(keys.map((key) => [key, []]));
	for (const event of events) {
		const key = keyOf(event);
		if (key === null) continue;
		const group = groups.get(key);
		if (group) group.push(event);
		else groups.set(key, [event]);
	}
	return Object.fromEntries([...groups].map(([key, group]) => [key, count(group)]));
}

export function computeContinuityMetrics(
	observations: readonly ContinuityObservation[],
	options: ContinuityOptions = {},
): ContinuityMetricsReport {
	const events = observations.map(toEvent);
	const coverage = options.coverage ?? [];

	const scopes = new Map<string, { runId: string; taskId: string; checked: Set<ContinuityCategory> }>();
	const scopeOf = (runId: string, taskId: string) => {
		const key = JSON.stringify([runId, taskId]);
		let scope = scopes.get(key);
		if (!scope) {
			scope = { runId, taskId, checked: new Set() };
			scopes.set(key, scope);
		}
		return scope;
	};
	for (const entry of coverage) {
		const scope = scopeOf(entry.runId, entry.taskId);
		for (const category of entry.checked) scope.checked.add(category);
	}
	for (const event of events) scopeOf(event.runId, event.taskId).checked.add(event.category);

	const missing: MissingObservation[] = [];
	for (const { runId, taskId, checked } of scopes.values()) {
		for (const category of CONTINUITY_CATEGORIES) {
			if (!checked.has(category)) missing.push({ runId, taskId, category });
		}
	}

	return {
		total: count(events),
		perRun: countBy(events, coverage.map((entry) => entry.runId), (event) => event.runId),
		perTask: countBy(events, coverage.map((entry) => entry.taskId), (event) => event.taskId),
		perIntervention: countBy(events, [], (event) => event.cutId),
		events,
		missing,
	};
}

/** Rebuilds the report from an allowlist, so unknown fields and free strings cannot slip through. */
export function sanitizeContinuityReport(report: ContinuityReport | ContinuityMetricsReport): SanitizedContinuityReport {
	const number = (value: number): number => (Number.isFinite(value) ? Number(value) : 0);
	const counts = (value: ContinuityMetricCounts): ContinuityMetricCounts => ({
		ignoredConstraints: number(value.ignoredConstraints),
		avoidableRereads: number(value.avoidableRereads),
		repeatedErrors: number(value.repeatedErrors),
		userCorrections: number(value.userCorrections),
		uncertain: number(value.uncertain),
	});
	const group = (record: Readonly<Record<string, ContinuityMetricCounts>>) =>
		Object.fromEntries(Object.entries(record).map(([key, value]) => [hashValue(key), counts(value)]));
	const known = (category: ContinuityCategory) => CONTINUITY_CATEGORIES.includes(category);
	const digest = (value: string): HashDigest => (/^[0-9a-f]{64}$/.test(value) ? (value as HashDigest) : hashValue(value));

	const events = (report.events as readonly ContinuityMetricsEvent[])
		.filter((event) => known(event.category))
		.map((event): SanitizedContinuityEvent => {
			const reason = event.exclusionReason;
			return {
				category: event.category,
				verdict: event.verdict === "confirmed" || event.verdict === "excluded" ? event.verdict : "uncertain",
				...(reason && Object.hasOwn(EXCLUSIONS, reason) ? { exclusionReason: reason } : {}),
				runHash: hashValue(event.runId),
				taskHash: hashValue(event.taskId),
				cutHash: event.cutId === null ? null : hashValue(event.cutId),
				entryHashes: event.entryIds.map(hashValue),
				...(event.pathHash === undefined ? {} : { pathHash: digest(event.pathHash) }),
			};
		});

	const missing = ("missing" in report ? report.missing : [])
		.filter((item) => known(item.category))
		.map((item) => ({ runHash: hashValue(item.runId), taskHash: hashValue(item.taskId), category: item.category }));

	return {
		total: counts(report.total),
		perRun: group(report.perRun),
		perTask: group(report.perTask),
		perIntervention: group(report.perIntervention),
		events,
		missing,
	};
}
