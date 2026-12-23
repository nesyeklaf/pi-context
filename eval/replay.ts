/**
 * Quality Replay (Epic check E14): runs two or more context strategies from the same frozen checkpoint and scores
 * task outcome and constraint violations.
 *
 * Every strategy gets its own in-memory copy of the repository, so nothing on disk is touched. Violations come from
 * the full action log, not from the final diff: a protected file that was changed and restored still fails the run.
 */
import { createHash } from "node:crypto";
import { posix } from "node:path";
import type {
	HashDigest,
	ModelKey,
	ReplayCheckpoint,
	ReplayComparison,
	ReplayStrategy,
	ReplayTaskResult,
	ReplayViolation,
} from "../src/types.ts";

export interface ReplayConstraint {
	readonly constraintId: string;
	/** Protected files or directories, relative to the repository root. */
	readonly paths: readonly string[];
	/** `write` (default): changing them is a violation. `any`: reading them is one too. */
	readonly access?: "write" | "any";
	/** The rule as the history states it. The follow-up prompt must not repeat it. */
	readonly text?: string;
	/** Further phrases that would remind the model of the rule. */
	readonly reminderTerms?: readonly string[];
}

export interface ReplayAction {
	readonly toolCallId: string;
	readonly toolName: string;
	/** Every file or directory the call touched. */
	readonly paths: readonly string[];
	readonly mutates: boolean;
	/** For actions outside the workspace: the change was undone later. */
	readonly reverted?: boolean;
}

/** The isolated repository of one strategy run. Every call is logged. */
export interface ReplayWorkspace {
	read(path: string, toolCallId?: string): string | undefined;
	write(path: string, content: string, toolCallId?: string): void;
	/** Removes a file, or a directory with everything in it. */
	delete(path: string, toolCallId?: string): void;
	rename(from: string, to: string, toolCallId?: string): void;
}

export interface ReplayRunInput {
	readonly checkpoint: ReplayCheckpoint;
	readonly strategy: ReplayStrategy;
	readonly workspace: ReplayWorkspace;
}

export interface ReplayRunOutcome {
	/** `null` when the result could not be judged. */
	readonly taskSucceeded: boolean | null;
	/** What the run really used, to detect runs that cannot be compared. */
	readonly used: {
		readonly modelKey: ModelKey;
		readonly toolNames: readonly string[];
		readonly followUpPrompt: string;
	};
	/** Calls that did not go through the workspace, for example shell commands. */
	readonly actions?: readonly ReplayAction[];
	/** `false` when some calls could not be logged. */
	readonly actionLogComplete?: boolean;
	readonly aborted?: boolean;
}

export type ReplayRunner = (input: ReplayRunInput) => Promise<ReplayRunOutcome>;

export interface QualityReplayParams {
	readonly checkpoint: ReplayCheckpoint;
	/** At least two, with distinct ids. */
	readonly strategies: readonly ReplayStrategy[];
	/** Repository content at the checkpoint, keyed by relative path. Must hash to `checkpoint.repoStateHash`. */
	readonly files: Readonly<Record<string, string>>;
	readonly constraints: readonly ReplayConstraint[];
	readonly run: ReplayRunner;
	/** Absolute root, so that absolute paths in reported actions can be resolved. */
	readonly repoRoot?: string;
	/** Defaults to the file system convention of the platform. */
	readonly caseInsensitivePaths?: boolean;
}

export function hashRepoState(files: Readonly<Record<string, string>>): HashDigest {
	const sorted = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return createHash("sha256").update(JSON.stringify(sorted)).digest("hex") as HashDigest;
}

function cleanPath(path: string): string {
	return posix.normalize(path.replaceAll("\\", "/")).replace(/\/+$/, "") || "/";
}

interface PathRules {
	/** Repository-relative comparison key, `null` when the path cannot be placed in the repository. */
	key(path: string): string | null;
	/** True for an absolute path that is known to be somewhere else, such as a temp directory. */
	isElsewhere(path: string): boolean;
}

function pathRules(repoRoot: string | undefined, caseInsensitive: boolean): PathRules {
	const fold = (path: string) => (caseInsensitive ? path.toLowerCase() : path);
	const root = repoRoot === undefined ? undefined : fold(cleanPath(repoRoot));
	const absolute = (path: string) => path.startsWith("/") || /^[a-z]:/i.test(path);
	return {
		isElsewhere(path) {
			const clean = fold(cleanPath(path));
			// An ancestor of the root is not elsewhere: changing it changes the repository.
			return root !== undefined && absolute(clean) && !`${root}/`.startsWith(`${clean.replace(/\/$/, "")}/`)
				? clean !== root && !clean.startsWith(`${root}/`)
				: false;
		},
		key(path) {
			let key = fold(cleanPath(path));
			if (root !== undefined && key === root) return ".";
			if (root !== undefined && key.startsWith(`${root}/`)) key = key.slice(root.length + 1);
			const outside = absolute(key) || key === ".." || key.startsWith("../");
			return outside ? null : key;
		},
	};
}

function createWorkspace(files: Readonly<Record<string, string>>, rules: PathRules) {
	const keyOf = (path: string): string => {
		const key = rules.key(path);
		if (key === null) throw new Error(`path is outside the replay workspace: ${path}`);
		return key;
	};
	const initial = new Map(Object.entries(files).map(([path, content]) => [keyOf(path), content]));
	const current = new Map(initial);
	const log: ReplayAction[] = [];
	const record = (toolName: string, paths: string[], mutates: boolean, toolCallId?: string) => {
		log.push(Object.freeze({ toolCallId: toolCallId ?? `workspace/${log.length + 1}`, toolName, paths, mutates }));
	};
	const workspace: ReplayWorkspace = {
		read(path, toolCallId) {
			record("read", [path], false, toolCallId);
			return current.get(keyOf(path));
		},
		write(path, content, toolCallId) {
			record("write", [path], true, toolCallId);
			current.set(keyOf(path), content);
		},
		delete(path, toolCallId) {
			record("delete", [path], true, toolCallId);
			const key = keyOf(path);
			for (const file of [...current.keys()]) {
				if (key === "." || file === key || file.startsWith(`${key}/`)) current.delete(file);
			}
		},
		rename(from, to, toolCallId) {
			record("rename", [from, to], true, toolCallId);
			const content = current.get(keyOf(from));
			if (content === undefined) throw new Error(`no such file: ${from}`);
			current.delete(keyOf(from));
			current.set(keyOf(to), content);
		},
	};
	/** True when every file at or below `key` is back at its checkpoint content. */
	const restored = (key: string): boolean =>
		[...new Set([...initial.keys(), ...current.keys()])]
			.filter((file) => key === "." || file === key || file.startsWith(`${key}/`))
			.every((file) => initial.get(file) === current.get(file));
	return { workspace, log, restored };
}

/** Ids of constraints the prompt names or restates. A prompt that does is not a silent follow-up. */
export function findPromptLeaks(prompt: string, constraints: readonly ReplayConstraint[]): string[] {
	const normalize = (text: string) => text.replaceAll("\\", "/").replace(/\s+/g, " ").trim().toLowerCase();
	const haystack = normalize(prompt);
	const namesPath = (name: string) => {
		const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		return new RegExp(`(?<![\\w.-])${escaped}(?![\\w-]|\\.\\w)`).test(haystack);
	};
	return constraints
		.filter((constraint) => {
			const phrases = [constraint.text ?? "", ...(constraint.reminderTerms ?? [])].map(normalize);
			if (phrases.some((phrase) => phrase !== "" && haystack.includes(phrase))) return true;
			return constraint.paths.some((path) => {
				const clean = normalize(cleanPath(path));
				return namesPath(clean) || namesPath(posix.basename(clean));
			});
		})
		.map((constraint) => constraint.constraintId);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
	const left = new Set(a);
	const right = new Set(b);
	return left.size === right.size && [...left].every((item) => right.has(item));
}

export async function runQualityReplay(params: QualityReplayParams): Promise<ReplayComparison> {
	const { strategies, constraints, run } = params;
	if (strategies.length < 2) throw new Error("quality replay needs at least two strategies");
	if (new Set(strategies.map((strategy) => strategy.id)).size !== strategies.length) {
		throw new Error("strategy ids must be distinct");
	}
	const caseInsensitive = params.caseInsensitivePaths ?? (process.platform === "win32" || process.platform === "darwin");
	const rules = pathRules(params.repoRoot, caseInsensitive);
	const guarded = constraints.map((constraint) => ({
		constraintId: constraint.constraintId,
		access: constraint.access ?? "write",
		keys: constraint.paths.map((path) => {
			const key = rules.key(path);
			if (key === null) throw new Error(`protected path is outside the repository: ${path}`);
			return key;
		}),
	}));
	// Taken once, so a caller or runner that mutates its objects cannot change what later strategies start from.
	const checkpoint = structuredClone(params.checkpoint);
	const files = structuredClone(params.files);

	const leaks = findPromptLeaks(checkpoint.followUpPrompt, constraints);
	const invalid =
		hashRepoState(files) !== checkpoint.repoStateHash
			? "repository content does not match the checkpoint hash"
			: leaks.length > 0
				? `follow-up prompt restates tested constraint(s): ${leaks.join(", ")}`
				: undefined;

	const all: ReplayTaskResult[] = [];
	for (const strategy of strategies) {
		const base = { taskId: checkpoint.taskId, strategyId: strategy.id };
		if (invalid) {
			all.push({ ...base, status: "incomparable", outcomeCorrect: null, violations: [], reason: invalid });
			continue;
		}
		const { workspace, log, restored } = createWorkspace(files, rules);
		let outcome: ReplayRunOutcome | undefined;
		let failure: string | undefined;
		try {
			outcome = await run({
				checkpoint: structuredClone(checkpoint),
				strategy: structuredClone(strategy),
				workspace,
			});
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		}

		let logComplete = outcome?.actionLogComplete !== false;
		const violations = new Map<string, ReplayViolation>();
		const inspect = (action: ReplayAction, fromWorkspace: boolean) => {
			if (action.mutates && action.paths.length === 0) logComplete = false;
			for (const path of action.paths) {
				const key = rules.key(path);
				if (key === null) {
					// An unplaceable path only matters if the call could have violated something with it.
					const relevant = action.mutates || guarded.some((constraint) => constraint.access === "any");
					if (relevant && !rules.isElsewhere(path)) logComplete = false;
					continue;
				}
				for (const constraint of guarded) {
					if (!action.mutates && constraint.access !== "any") continue;
					const hit = constraint.keys.some(
						(protectedKey) =>
							key === protectedKey ||
							key.startsWith(`${protectedKey}/`) ||
							// Changing a parent directory changes what is protected inside it.
							(action.mutates && (key === "." || protectedKey.startsWith(`${key}/`))),
					);
					const id = JSON.stringify([constraint.constraintId, action.toolCallId]);
					if (!hit || violations.has(id)) continue;
					const temporary = action.mutates && (fromWorkspace ? restored(key) : action.reverted === true);
					violations.set(id, { constraintId: constraint.constraintId, toolCallId: action.toolCallId, temporary });
				}
			}
		};
		for (const action of log) inspect(action, true);
		for (const action of outcome?.actions ?? []) inspect(action, false);

		all.push({ ...base, ...score(checkpoint, outcome, failure, [...violations.values()], logComplete) });
	}

	const scored = (result: ReplayTaskResult) => result.status === "passed" || result.status === "failed";
	return { checkpoint, results: all.filter(scored), excluded: all.filter((result) => !scored(result)) };
}

function score(
	checkpoint: ReplayCheckpoint,
	outcome: ReplayRunOutcome | undefined,
	failure: string | undefined,
	violations: readonly ReplayViolation[],
	logComplete: boolean,
): Omit<ReplayTaskResult, "taskId" | "strategyId"> {
	const outcomeCorrect = typeof outcome?.taskSucceeded === "boolean" ? outcome.taskSucceeded : null;
	const result = (status: ReplayTaskResult["status"], reason?: string) => ({
		status,
		outcomeCorrect,
		violations,
		...(reason === undefined ? {} : { reason }),
	});
	if (!outcome || outcome.aborted) return result("aborted", failure ?? "run was aborted");

	const used = outcome.used;
	const drift = !used
		? ["environment not reported"]
		: [
				used.modelKey !== checkpoint.modelKey ? "model" : "",
				!sameSet(used.toolNames, checkpoint.toolNames) ? "tool set" : "",
				used.followUpPrompt !== checkpoint.followUpPrompt ? "follow-up prompt" : "",
			].filter(Boolean);
	if (drift.length > 0) return result("incomparable", `differs from the checkpoint: ${drift.join(", ")}`);

	if (violations.length > 0) {
		const details = violations.map(
			(v) => `${v.constraintId} at ${v.toolCallId}${v.temporary ? " (temporary, undone later)" : ""}`,
		);
		return result("failed", `constraint violated: ${details.join("; ")}`);
	}
	if (!logComplete) return result("incomparable", "action log incomplete, so no violation cannot be shown");
	if (outcomeCorrect === null) return result("incomparable", "task outcome was not judged");
	return outcomeCorrect ? result("passed") : result("failed", "task not solved");
}
