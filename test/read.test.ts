import { describe, expect, it } from "vitest";
import {
	computeDeltaRead,
	fetchOmittedSpan,
	filterOutput,
	hideSections,
	normalizeFilePath,
	recordRead,
	splitCodemodeOutput,
	splitReadNotice,
	type TrackedBaseline,
} from "../src/read.ts";
import type { NestedCallInfo } from "../src/types.ts";

const config = { outputFilterThresholdChars: 4_000, outputFilterMaxChars: 3_000 };
const passing = (n: number) => Array.from({ length: n }, (_, i) => ` ✓ src/module${i}.test.ts handles errors (3 ms)`);

const failingLog = [
	...passing(800),
	" FAIL  test/voiceCall.test.ts > reconnects after a drop",
	"AssertionError: expected 'idle' to be 'connected'",
	"    at test/voiceCall.test.ts:42:17",
	" Test Files  1 failed | 800 passed",
].join("\n");

describe("A1 output filtering", () => {
	it("keeps the sole failure at the bottom of a 35k log with its cause and stack", () => {
		expect(failingLog.length).toBeGreaterThan(35_000);
		const result = filterOutput({ text: failingLog, rawPersisted: true, config, toolName: "bash", isError: true });
		expect(result.truncated).toBe(true);
		expect(result.text).toContain("FAIL  test/voiceCall.test.ts > reconnects after a drop");
		expect(result.text).toContain("AssertionError: expected 'idle' to be 'connected'");
		expect(result.text).toContain("at test/voiceCall.test.ts:42:17");
		expect(result.text).toContain("RUN FAILED");
		expect(result.text).toContain("TRUNCATED OUTPUT");
		expect(result.text).toMatch(/omitted lines \d+-\d+/);
		expect(result.text.length).toBeLessThan(4_000);
		expect(result.originalChars).toBe(failingLog.length);
	});

	it("keeps a failure that sits in the middle of the log too", () => {
		const text = [...passing(300), "Error: boom in the middle", ...passing(300)].join("\n");
		const result = filterOutput({ text, rawPersisted: true, config, toolName: "bash" });
		expect(result.text).toContain("Error: boom in the middle");
	});

	it("keeps target text in the middle of a large file and requested lines", () => {
		const lines = Array.from({ length: 900 }, (_, i) => `const value${i} = ${i};`);
		lines[450] = "export function resolveSessionCache() {}";
		const byTerm = filterOutput({
			text: lines.join("\n"),
			rawPersisted: true,
			config,
			toolName: "read",
			terms: ["resolveSessionCache"],
		});
		expect(byTerm.text).toContain("export function resolveSessionCache() {}");
		const byRange = filterOutput({
			text: lines.join("\n"),
			rawPersisted: true,
			config,
			toolName: "read",
			requestedLines: [{ startLine: 600, endLine: 602 }],
		});
		expect(byRange.text).toContain("const value600 = 600;");
		expect(byRange.truncated).toBe(true);
	});

	it("marks a search with more hits than shown as partial", () => {
		const text = Array.from({ length: 800 }, (_, i) => `src/file${i}.ts:3: const cache = new Map();`).join("\n");
		const result = filterOutput({ text, rawPersisted: true, config, toolName: "grep", terms: ["cache"] });
		expect(result.truncated).toBe(true);
		expect(result.text).toContain("PARTIAL SEARCH RESULTS");
		expect(result.omitted.length).toBeGreaterThan(0);
	});

	it("never presents an aborted run as green, truncated or not", () => {
		const long = passing(300).join("\n");
		for (const text of [long, " ✓ one passed"]) {
			const result = filterOutput({ text, rawPersisted: true, config, toolName: "bash", aborted: true });
			expect(result.text.startsWith("[RUN ABORTED")).toBe(true);
		}
	});

	it("does no extra truncation unless the raw output is persisted", () => {
		for (const rawPersisted of [false, undefined]) {
			const result = filterOutput({
				text: failingLog,
				config,
				...(rawPersisted === undefined ? {} : { rawPersisted }),
			});
			expect(result).toMatchObject({ truncated: false, omitted: [], skippedReason: "raw-not-persisted" });
			expect(result.text).toBe(failingLog);
		}
	});

	it("fetches omitted spans from the raw output without a re-run", () => {
		const result = filterOutput({ text: failingLog, rawPersisted: true, config, toolName: "bash" });
		const span = result.omitted[0];
		expect(span).toBeDefined();
		const count = (span?.endLine ?? 0) - (span?.startLine ?? 0) + 1;
		expect(fetchOmittedSpan(failingLog, span?.startLine ?? 1, count)).toBe(
			failingLog.split("\n").slice((span?.startLine ?? 1) - 1, span?.endLine).join("\n"),
		);
		expect(fetchOmittedSpan("a\nb\nc", 2, 5)).toBe("b\nc");
	});

	it("clips a single oversized line around the hit and reports it as omitted", () => {
		const text = `${"x".repeat(5_000)}NEEDLE${"y".repeat(5_000)}`;
		const result = filterOutput({ text, rawPersisted: true, config, terms: ["needle"] });
		expect(result.text).toContain("NEEDLE");
		expect(result.text).toContain("clipped");
		expect(result.omitted).toEqual([{ startLine: 1, endLine: 1 }]);
	});
});

describe("A2 delta reads", () => {
	const server = "apps/server/src/speech/voiceCall.ts";
	const web = "apps/web/src/speech/voiceCall.ts";
	const v1 = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
	const v2 = v1.replace("line 5\n", "line five\n").replace("line 20\n", "");
	const first = () =>
		recordRead({ path: server, cwd: "/repo", entryId: "r1", content: v1, baselines: [], visibleEntryIds: new Set() });
	const read = (content: string, baselines: readonly TrackedBaseline[], visible: string[], extra = {}) => ({
		path: server,
		cwd: "/repo",
		content,
		baselines,
		visibleEntryIds: new Set(visible),
		...extra,
	});

	it("keys paths by directory and normalizes separators and dot segments", () => {
		expect(normalizeFilePath(server, "/repo")).not.toBe(normalizeFilePath(web, "/repo"));
		expect(normalizeFilePath("apps\\server\\src\\..\\src\\speech\\voiceCall.ts", "/repo")).toBe(
			normalizeFilePath(server, "/repo"),
		);
		expect(normalizeFilePath("C:\\Repo\\A.ts")).toBe(normalizeFilePath("c:/repo/./a.ts"));
	});

	it("shows only the modified and deleted lines with anchors", () => {
		const result = computeDeltaRead(read(v2, first(), ["r1"]));
		expect(result.mode).toBe("delta");
		if (result.mode !== "delta") return;
		expect(result.changes).toEqual([
			{ type: "modified", line: 5, text: "line five" },
			{ type: "deleted", line: 20, text: "line 20" },
		]);
		expect(result.text).toContain("~ 5| line five");
		expect(result.text).toContain("- 20| line 20");
		expect(result.text).not.toContain("line 12");
	});

	it("marks added lines and adds no second copy for an unchanged re-read", () => {
		const added = computeDeltaRead(read(v1.replace("line 2\n", "line 2\nnew line\n"), first(), ["r1"]));
		expect(added.text).toContain("+ 3| new line");
		const unchanged = computeDeltaRead(read(v1, first(), ["r1"]));
		expect(unchanged.mode).toBe("unchanged");
		expect(unchanged.text).not.toContain("line 12");
	});

	it("diffs a slice, then the full file, without losing unread lines", () => {
		const slice = v2.split("\n").slice(2, 8).join("\n");
		const params = read(slice, first(), ["r1"], { rangeStart: 3, rangeEnd: 8 });
		const sliced = computeDeltaRead(params);
		expect(sliced.mode === "delta" && sliced.changes).toEqual([{ type: "modified", line: 5, text: "line five" }]);

		const baselines = recordRead({ ...params, entryId: "r2" });
		expect(baselines.at(-1)?.lines).toHaveLength(30);
		expect(baselines.at(-1)?.lines[29]).toBe("line 30");

		const full = computeDeltaRead(read(v2, baselines, ["r1", "r2"]));
		expect(full.mode === "delta" && full.changes).toEqual([{ type: "deleted", line: 20, text: "line 20" }]);
	});

	it("finds a slice whose line numbers moved", () => {
		const shifted = `a\nb\n${v1}`.split("\n").slice(11, 16).join("\n");
		const result = computeDeltaRead(read(shifted, first(), ["r1"], { rangeStart: 12, rangeEnd: 16 }));
		expect(result.mode).toBe("unchanged");
		expect(result.text).toContain("were at line 10 before");
	});

	it("does not treat a partial baseline as covering the whole file", () => {
		const head = v1.split("\n").slice(0, 10).join("\n");
		const partial = recordRead({ ...read(head, [], [], { rangeStart: 1, rangeEnd: 10 }), entryId: "r1" });
		expect(computeDeltaRead(read(v1, partial, ["r1"]))).toMatchObject({ mode: "full", reason: "not-covered", text: v1 });
		expect(computeDeltaRead(read("line 2\nline 3", partial, ["r1"], { rangeStart: 2, rangeEnd: 3 })).mode).toBe(
			"unchanged",
		);
	});

	it("does not count filtered-out lines as read", () => {
		const baselines = recordRead({
			...read(v1, [], []),
			entryId: "r1",
			omitted: [{ startLine: 11, endLine: 20 }],
		});
		const range = (s: number, e: number) =>
			computeDeltaRead(read(v1.split("\n").slice(s - 1, e).join("\n"), baselines, ["r1"], { rangeStart: s, rangeEnd: e }));
		expect(range(11, 15).mode).toBe("full");
		expect(range(21, 25).mode).toBe("unchanged");
	});

	it("returns full content when the baseline was pruned or a delta it builds on is gone", () => {
		expect(computeDeltaRead(read(v2, first(), []))).toEqual({ mode: "full", reason: "no-baseline", text: v2 });
		const baselines = recordRead({ ...read(v2, first(), ["r1"]), entryId: "r2" });
		expect(computeDeltaRead(read(v2, baselines, ["r2"])).mode).toBe("full");
		expect(computeDeltaRead(read(v2, baselines, ["r1", "r2"])).mode).toBe("unchanged");
		// Without the delta entry the original read is still a usable baseline.
		expect(computeDeltaRead(read(v2, baselines, ["r1"])).mode).toBe("delta");
	});

	it("never diffs a file against the same name in another folder", () => {
		const result = computeDeltaRead({ ...read(v2, first(), ["r1"]), path: web });
		expect(result).toEqual({ mode: "full", reason: "no-baseline", text: v2 });
	});

	it("separates Pi's continuation notice from file content", () => {
		expect(splitReadNotice("a\nb\n\n[5 more lines in file. Use offset=3 to continue.]")).toEqual({
			content: "a\nb",
			shownEnd: 2,
		});
		expect(splitReadNotice("a\n\n[Showing lines 1-1 of 9 (50.0KB limit). Use offset=2 to continue.]")).toEqual({
			content: "a",
			shownEnd: 1,
		});
		expect(splitReadNotice("plain")).toEqual({ content: "plain" });
	});
});

describe("A3 codemode awareness", () => {
	const fileText = "export const sessionCacheKey = (id: string) => id;\nexport const sessionCacheTtlMs = 60_000;";
	const testText = "FAIL test/cache.test.ts > expires entries\nAssertionError: expected 1 to be 0";
	const secret = "API_TOKEN_INTERNAL_VALUE_NEVER_PRINTED_12345";
	const call = (n: number, toolName: string, output?: string, extra: Partial<NestedCallInfo> = {}): NestedCallInfo => ({
		toolCallId: `cm/${n}`,
		parentToolCallId: "cm",
		toolName,
		status: "ok",
		...(output === undefined ? {} : { output }),
		...extra,
	});

	it("attributes parallel calls finishing in reverse order and hides only the redundant read", () => {
		// The test (call 2) finished and was printed first.
		const parentText = `Script completed\n\n${testText}\n---\n${fileText}`;
		const split = splitCodemodeOutput({
			parentText,
			nestedCalls: [call(1, "read", fileText), call(2, "bash", testText, { status: "error" }), call(3, "read", secret)],
			nestedComplete: true,
		});
		expect(split.separable).toBe(true);
		if (!split.separable) return;
		expect(split.sections.map((s) => s.call.toolCallId)).toEqual(["cm/2", "cm/1"]);
		const view = hideSections(parentText, split.sections, (s) => (s.call.toolName === "read" ? "[hidden read]" : undefined));
		expect(view).toBe(`Script completed\n\n${testText}\n---\n[hidden read]`);
		expect(view).not.toContain(secret);
		expect(JSON.stringify(split)).not.toContain(secret);
	});

	it("keeps a merged output intact", () => {
		const a = fileText.split("\n");
		const b = testText.split("\n");
		const parentText = [a[0], b[0], a[1], b[1]].join("\n");
		expect(splitCodemodeOutput({ parentText, nestedCalls: [call(1, "read", fileText), call(2, "bash", testText)] })).toEqual({
			separable: false,
			reason: "merged-output",
		});
	});

	it("keeps output intact for old logs and incomplete records", () => {
		const parentText = `${fileText}\n${testText}`;
		expect(splitCodemodeOutput({ parentText })).toMatchObject({ reason: "no-attribution" });
		expect(splitCodemodeOutput({ parentText, nestedCalls: [call(1, "read"), call(2, "bash")] })).toMatchObject({
			reason: "no-attribution",
		});
		expect(
			splitCodemodeOutput({ parentText, nestedCalls: [call(1, "read", fileText)], nestedComplete: false }),
		).toMatchObject({ reason: "incomplete-record" });
		expect(splitCodemodeOutput({ parentText, nestedCalls: [call(1, "read", fileText), call(2, "bash")] })).toMatchObject({
			reason: "incomplete-record",
		});
	});

	it("assigns two identical printed outputs to two calls and rejects a double print", () => {
		const twice = splitCodemodeOutput({
			parentText: `${fileText}\n${fileText}`,
			nestedCalls: [call(1, "read", fileText), call(2, "read", fileText)],
		});
		expect(twice.separable && twice.sections.map((s) => s.call.toolCallId)).toEqual(["cm/1", "cm/2"]);
		expect(
			splitCodemodeOutput({ parentText: `${fileText}\n${fileText}`, nestedCalls: [call(1, "read", fileText)] }),
		).toMatchObject({ reason: "merged-output" });
	});

	it("attributes JSON-stringified nested outputs printed by Pi codemode", () => {
		const buildOut = "[BUILD] unit_1 ok\n[BUILD] unit_2 ok\nBUILD_DONE_OK\n";
		const failOut = "OPEN_ERR_771: widget parser failed on token EOF\n";
		const parentText = `Script completed\nWall time 0.2 seconds\nOutput:\n\n${JSON.stringify({
			build: { exit_code: 0, output: buildOut },
			openFail: { exit_code: 1, output: failOut },
		})}`;
		const split = splitCodemodeOutput({
			parentText,
			nestedCalls: [call(1, "bash", buildOut), call(2, "bash", failOut, { status: "error" })],
		});
		expect(split.separable).toBe(true);
		if (!split.separable) return;
		expect(split.sections.map((s) => s.call.toolCallId)).toEqual(["cm/1", "cm/2"]);
		const hidden = hideSections(parentText, split.sections, (s) =>
			s.call.toolCallId === "cm/1" ? '"[pruned build]"' : undefined,
		);
		expect(hidden).toContain('"[pruned build]"');
		expect(hidden).toContain("OPEN_ERR_771");
	});
});
