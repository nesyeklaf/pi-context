import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
	BackgroundHistorian,
	buildHandoffCut,
	type HistorianRun,
	quietestReasoning,
	renderHandoffBlock,
	runChapterCall,
	selectHistorianModels,
	selectNextChapterChunk,
	type StreamSimple,
} from "../src/historian.ts";
import { type ContextConfigInput, resolveConfig } from "../src/policy.ts";
import { type ChapterCard, type LogEntry, PI_CONTEXT_SCHEMA_VERSION } from "../src/types.ts";

const cal = { tokensPerChar: 0.25, samples: 1 };
const NO_FILES = { readFiles: [], modifiedFiles: [] };
const NONE: ReadonlySet<string> = new Set();

const model = (provider: string, id: string, extra: Partial<Model<Api>> = {}): Model<Api> =>
	({ provider, id, name: id, api: "test", reasoning: true, contextWindow: 200_000, maxTokens: 64_000, ...extra }) as Model<Api>;
const SONNET = model("anthropic", "claude-sonnet-5-6");
const HAIKU = model("anthropic", "claude-haiku-5-5");
const LUNA = model("openai-codex", "gpt-6-luna");
const SOL = model("openai-codex", "gpt-6.2-sol", { thinkingLevelMap: { off: null, minimal: "low" } });

const entry = (id: string, kind: LogEntry["kind"], text: string, extra: Partial<LogEntry> = {}): LogEntry => ({
	id,
	parentId: null,
	timestamp: 0,
	kind,
	text,
	...extra,
});
/** An assistant entry of about this many tokens at 0.25 tokens per character. */
const filler = (id: string, tokens: number, text = ""): LogEntry => entry(id, "assistant", text + "x".repeat(tokens * 4 - text.length));
const card = (id: string, fromEntryId: string, toEntryId: string, text = id, tokens = 1_000): ChapterCard => ({
	version: PI_CONTEXT_SCHEMA_VERSION,
	timestamp: 0,
	id,
	fromEntryId,
	toEntryId,
	text,
	tokens,
	modelKey: "anthropic/claude-haiku-5-5",
});

const reply = (text: string, extra: Partial<AssistantMessage> = {}): AssistantMessage =>
	({ role: "assistant", content: text ? [{ type: "text", text }] : [], stopReason: "stop", ...extra }) as AssistantMessage;

interface Call {
	readonly model: Model<Api>;
	readonly prompt: string;
	readonly context: Context;
	readonly options: SimpleStreamOptions;
}
function fakeStream(answer: (call: Call) => AssistantMessage | Promise<AssistantMessage>) {
	const calls: Call[] = [];
	const streamSimple: StreamSimple = (target, context, options = {}) => {
		const call = { model: target, prompt: String(context.messages[0]?.content), context, options };
		calls.push(call);
		return { result: async () => answer(call) };
	};
	return { calls, streamSimple };
}

function historianRun(overrides: Partial<HistorianRun>): HistorianRun {
	return {
		entries: [filler("a", 14_000), filler("b", 14_000), filler("c", 14_000), entry("tail", "user", "go on")],
		chapters: [],
		protectedTailIds: new Set(["tail"]),
		config: resolveConfig(),
		cal,
		sessionModel: SONNET,
		availableModels: [HAIKU, SONNET],
		streamSimple: fakeStream(() => reply("card")).streamSimple,
		onChapter: () => {},
		...overrides,
	};
}

afterEach(() => void vi.useRealTimers());

describe("selectHistorianModels", () => {
	const ids = (session: Model<Api>, available: Model<Api>[], modelByProvider: Record<string, string> = {}) =>
		selectHistorianModels({
			sessionModel: session,
			availableModels: available,
			config: resolveConfig({ historian: { modelByProvider } }),
		}).map(({ provider, id }) => provider + "/" + id);

	it("prefers the configured model, then the light one, then the session model", () => {
		const haiku45 = model("anthropic", "claude-haiku-4-5");
		const all = [LUNA, haiku45, HAIKU, SONNET];
		expect(ids(SONNET, all)).toEqual(["anthropic/claude-haiku-5-5", "anthropic/claude-sonnet-5-6"]);
		const configured = ["anthropic/claude-haiku-4-5", "anthropic/claude-haiku-5-5", "anthropic/claude-sonnet-5-6"];
		expect(ids(SONNET, all, { anthropic: "claude-haiku-4-5" })).toEqual(configured);
		expect(ids(SONNET, all, { anthropic: "anthropic/claude-haiku-4-5" })).toEqual(configured);
		expect(ids(SOL, all)).toEqual(["openai-codex/gpt-6-luna", "openai-codex/gpt-6.2-sol"]);
	});

	it("never leaves the session's provider", () => {
		const crossing = { anthropic: "openai-codex/gpt-6-luna", "openai-codex": "claude-haiku-5-5" };
		expect(ids(SONNET, [LUNA, HAIKU], crossing)).toEqual(["anthropic/claude-haiku-5-5", "anthropic/claude-sonnet-5-6"]);
		expect(ids(SOL, [HAIKU], crossing)).toEqual(["openai-codex/gpt-6.2-sol"]);
		// The same model id offered by another provider is not the session's model.
		expect(ids(SONNET, [model("proxy", "claude-haiku-5-5")])).toEqual(["anthropic/claude-sonnet-5-6"]);
	});

	it("lists a model once and uses the session model when the provider has no light one", () => {
		expect(ids(HAIKU, [{ ...HAIKU }, SONNET], { anthropic: "claude-haiku-5-5" })).toEqual(["anthropic/claude-haiku-5-5"]);
		expect(ids(model("local", "llama"), [HAIKU])).toEqual(["local/llama"]);
	});
});

describe("runChapterCall", () => {
	const chunk = { fromEntryId: "a", toEntryId: "b", text: "raw log", tokens: 2 };
	const call = (streamSimple: StreamSimple, target = HAIKU, signal?: AbortSignal) =>
		runChapterCall({ config: resolveConfig(), cal, streamSimple }, target, chunk, signal);

	it("turns caching and thinking off and returns the card", async () => {
		const { calls, streamSimple } = fakeStream(() => reply(" - edited src/a.ts (a) "));
		const { signal } = new AbortController();
		const result = await call(streamSimple, HAIKU, signal);
		expect(result).toMatchObject({ version: 2, fromEntryId: "a", toEntryId: "b", text: "- edited src/a.ts (a)", tokens: 6 });
		expect(result.modelKey).toBe("anthropic/claude-haiku-5-5");
		expect(calls[0]?.options).toMatchObject({ cacheRetention: "none", maxTokens: 1_800, signal });
		expect(calls[0]?.options).not.toHaveProperty("reasoning");
		expect(calls[0]?.prompt).toBe("raw log");
		await call(streamSimple);
		expect(calls[1]?.options.sessionId).not.toBe(calls[0]?.options.sessionId);
	});

	it("uses the lowest level when thinking cannot be turned off", async () => {
		const { calls, streamSimple } = fakeStream(() => reply("card"));
		await call(streamSimple, SOL);
		expect(calls[0]?.options.reasoning).toBe("minimal");
		expect(quietestReasoning({ reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: "low" } })).toBe("low");
		expect(quietestReasoning({ reasoning: true })).toBeUndefined();
		expect(quietestReasoning({ reasoning: false, thinkingLevelMap: { off: null } })).toBeUndefined();
	});

	it.each([
		["truncated", reply("half a card", { stopReason: "length" }), "length"],
		["empty", reply(""), "no usable answer"],
		["blank", reply(" \n "), "no usable answer"],
		["failed", reply("partial", { stopReason: "error", errorMessage: "overloaded" }), "overloaded"],
		["aborted", reply("partial", { stopReason: "aborted" }), "aborted"],
	])("rejects a %s answer", async (_, answer, message) => {
		await expect(call(fakeStream(() => answer).streamSimple)).rejects.toThrow(message);
	});

	it("accepts Pi's registry stream", () => {
		expectTypeOf<ModelRegistry["streamSimple"]>().toExtend<StreamSimple>();
	});
});

describe("selectNextChapterChunk", () => {
	const config = resolveConfig();
	const select = (entries: LogEntry[], extra: Partial<HistorianRun> = {}) =>
		selectNextChapterChunk({ entries, chapters: [], protectedTailIds: NONE, config, cal, ...extra });

	it("waits for half a chunk unless flushed", () => {
		const short = [filler("a", 14_000), filler("b", 14_000)];
		expect(select(short)).toBeUndefined();
		expect(select(short, { flush: true })).toMatchObject({ fromEntryId: "a", toEntryId: "b" });
		expect(select([...short, filler("c", 3_000)])).toMatchObject({ fromEntryId: "a", toEntryId: "c" });
		expect(select([], { flush: true })).toBeUndefined();
	});

	it("caps a chunk at chunkTokens and continues after the last chapter", () => {
		const entries = Array.from({ length: 10 }, (_, i) => filler("e" + i, 14_000));
		const first = select(entries);
		expect(first).toMatchObject({ fromEntryId: "e0", toEntryId: "e3" });
		expect(first?.tokens).toBeLessThanOrEqual(60_000);
		expect(select(entries, { chapters: [card("c1", "e0", "e3")] })).toMatchObject({ fromEntryId: "e4", toEntryId: "e7" });
		expect(select(entries, { chapters: [card("other-branch", "e0", "gone")] })).toMatchObject({ fromEntryId: "e0" });
	});

	it("stops before the tail and before a call whose result is in the tail", () => {
		const entries = [
			filler("a", 14_000),
			entry("call", "assistant", "", { toolCalls: [{ toolCallId: "t", toolName: "bash", args: {} }] }),
			entry("result-1", "tool-result", "one"),
			entry("result-2", "tool-result", "two"),
		];
		expect(select(entries, { flush: true, protectedTailIds: new Set(["result-2"]) })).toMatchObject({ toEntryId: "a" });
	});

	it("shows calls and errors, skips custom entries and shortens large outputs", () => {
		const toolCalls = [{ toolCallId: "t", toolName: "edit", args: { path: "src/a.ts" } }];
		const text = select(
			[
				entry("sys", "system", "SYSTEM"),
				entry("a", "assistant", "", { toolCalls }),
				entry("r", "tool-result", "HEAD" + "y".repeat(500_000) + "TAIL", { toolName: "edit", isError: true }),
				entry("c", "custom", "OLD CARD"),
			],
			{ flush: true },
		)?.text;
		expect(text).toContain('call edit {"path":"src/a.ts"}');
		expect(text).toContain('<entry id="r" kind="tool-result edit ERROR">\nHEAD');
		expect(text).toContain("[492008 characters omitted, see history_read]");
		expect(text).toContain("TAIL");
		expect(text).not.toMatch(/OLD CARD|SYSTEM/);
		expect(text?.length).toBeLessThan(9_000);
	});

	it("always advances, even past an entry larger than the chunk", () => {
		const tiny = resolveConfig({ historian: { chunkTokens: 10 } });
		expect(select([filler("a", 500), filler("b", 500)], { config: tiny })).toMatchObject({ fromEntryId: "a", toEntryId: "a" });
	});
});

describe("20 sequential cuts", () => {
	it("summarizes every chunk once and keeps every card, user rule and artifact verbatim", async () => {
		const config = resolveConfig();
		const historian = new BackgroundHistorian();
		const cardText = (n: number, facts: string) => ("CARD-" + n + " " + facts + " ").padEnd(2_800, "c");
		const { calls, streamSimple } = fakeStream(({ prompt }) =>
			reply(cardText(calls.length, [...new Set(prompt.match(/FACT-\d+=\w+/g))].join(" "))),
		);
		const entries: LogEntry[] = [entry("u-first", "user", "FIRST PROMPT: build the parser")];
		const chapters: ChapterCard[] = [];
		const written: string[] = [];
		let previousFirstKeptEntryId: string | undefined;
		let handoffText = "";

		for (let n = 1; n <= 20; n++) {
			entries.push(
				entry("u" + n, "user", "RULE-" + n + ": never touch module " + n * 7),
				filler("w" + n, 14_000, "FACT-" + n + "=port" + n * 11 + " "),
				filler("x" + n, 14_000),
				filler("y" + n, 14_000),
				entry("tail" + n, "assistant", "working"),
			);
			const protectedTailIds = new Set(["tail" + n]);
			const onChapter = (chapter: ChapterCard) => {
				chapters.push(chapter);
				written.push(JSON.stringify(chapter));
				// The extension stores cards in the same log, so later chunks span them.
				entries.push(entry("stored" + n, "custom", chapter.text));
			};
			const started = historian.startIfIdle(historianRun({ entries: [...entries], chapters: [...chapters], protectedTailIds, streamSimple, onChapter }));
			expect(started).toBe(true);
			await historian.inFlight;

			const cut = buildHandoffCut({
				entries,
				chapters,
				protectedTailIds,
				trigger: "swap-handoff",
				tokensBefore: 250_000,
				notebook: "NOTE " + n,
				fileLists: { readFiles: ["src/read.ts"], modifiedFiles: ["src/parser.ts"] },
				config,
				cal,
				...(previousFirstKeptEntryId ? { previousFirstKeptEntryId } : {}),
			});
			expect(cut).toMatchObject({ kind: "handoff", trigger: "swap-handoff", firstKeptEntryId: "tail" + n });
			expect(cut?.chapterIds).toHaveLength(n);
			previousFirstKeptEntryId = cut?.firstKeptEntryId;
			handoffText = cut?.handoffText ?? "";
		}

		expect(calls).toHaveLength(20);
		calls.forEach(({ prompt }, index) => {
			const n = index + 1;
			expect(prompt.match(/FACT-\d+/g)).toEqual(["FACT-" + n]);
			expect(prompt.match(/RULE-\d+/g)).toEqual(["RULE-" + n]);
			expect(prompt).not.toMatch(/CARD-|pi-context handoff/);
		});
		expect(chapters.map((chapter) => JSON.stringify(chapter))).toEqual(written);
		expect(handoffText).toContain("FIRST PROMPT: build the parser");
		for (let n = 1; n <= 20; n++) {
			expect(handoffText).toContain("RULE-" + n + ": never touch module " + n * 7);
			expect(handoffText).toContain(cardText(n, "FACT-" + n + "=port" + n * 11).trim());
		}
		expect(handoffText).toContain("## Notebook\nNOTE 20");
		expect(handoffText).toContain("## Files modified\nsrc/parser.ts");
		expect(handoffText).toContain("## Files read\nsrc/read.ts");
		expect(handoffText).toMatch(/history_search[\s\S]*history_read/);
		expect(handoffText).not.toContain("Archived without a chapter");
	});
});

describe("renderHandoffBlock", () => {
	const config = resolveConfig();
	const users = (tokens: number, count: number) =>
		Array.from({ length: count }, (_, i) => entry("u" + i, "user", ("USER-" + i + ".").padEnd(tokens * 4, "z")));
	const render = (entries: LogEntry[], chapters: ChapterCard[] = [], extra: ContextConfigInput = {}) =>
		renderHandoffBlock({
			entries: [...entries, entry("tail", "assistant", "")],
			cut: { firstKeptEntryId: "tail", chapterIds: chapters.map(({ id }) => id) },
			chapters,
			fileLists: NO_FILES,
			config: { ...config, ...resolveConfig(extra) },
			cal,
		});

	it("keeps the first and the newest user messages within the budget and names the others", () => {
		const text = render(users(3_000, 10));
		const shown = [...text.matchAll(/USER-(\d)\./g)].map((match) => Number(match[1]));
		expect(shown).toEqual([0, 6, 7, 8, 9]);
		expect(text).toContain("## User messages not shown, by entryId\nu1\nu2\nu3\nu4\nu5");
		expect(text.length / 4).toBeLessThan(config.pinnedUserTokens + 500);
	});

	it("shortens only an oversized first prompt and marks the omission", () => {
		const entries = [entry("u0", "user", "START" + "z".repeat(200_000) + "END"), entry("u1", "user", "newest rule")];
		const text = render(entries);
		expect(text).toMatch(/START[\s\S]*characters omitted, see history_read[\s\S]*END/);
		expect(text).toContain("newest rule");
	});

	it("keeps the newest cards within the budget and names the ranges of the others", () => {
		const chapters = Array.from({ length: 20 }, (_, i) => card("CARD-" + i + ".", "from" + i, "to" + i));
		const text = render(users(1, 1), chapters);
		expect([...text.matchAll(/CARD-(\d+)\./g)].map((match) => Number(match[1]))).toEqual(
			Array.from({ length: 16 }, (_, i) => i + 4),
		);
		expect(text).toContain("## Chapters not shown, by entryId\nfrom0 to to0\nfrom1 to to1\nfrom2 to to2\nfrom3 to to3");
	});

	it("omits empty sections and gives the same text for the same input", () => {
		const entries = users(5, 2);
		expect(render(entries)).toBe(render(entries));
		expect(render(entries)).not.toMatch(/## (Notebook|Files|Chapter)/);
	});
});

describe("buildHandoffCut", () => {
	const config = resolveConfig();
	const entries = [
		entry("u0", "user", "FIRST"),
		filler("a", 14_000),
		filler("b", 14_000),
		entry("call", "assistant", "", { toolCalls: [{ toolCallId: "t", toolName: "bash", args: {} }] }),
		entry("result", "tool-result", "ok"),
		entry("last", "user", "continue"),
	];
	const build = (extra: Partial<Parameters<typeof buildHandoffCut>[0]>) =>
		buildHandoffCut({
			entries,
			chapters: [],
			protectedTailIds: new Set(["last"]),
			trigger: "fallback-cut",
			tokensBefore: 260_000,
			fileLists: NO_FILES,
			config,
			cal,
			...extra,
		});

	it("falls back without chapters or a model call and names the uncovered range", () => {
		const cut = build({ notebook: "remember X", overheadTokens: 5_000 });
		expect(cut).toMatchObject({ trigger: "fallback-cut", firstKeptEntryId: "last", snapshotEntryId: "last", chapterIds: [] });
		expect(cut?.handoffText).toContain("FIRST");
		expect(cut?.handoffText).toContain("remember X");
		expect(cut?.handoffText).toContain("## Archived without a chapter, by entryId\nu0 to result");
		expect(cut?.tokensAfter).toBeGreaterThan(5_000);
		expect(cut?.tokensAfter).toBeLessThan(5_500);
	});

	it("swaps only what chapters cover and leaves the rest verbatim", () => {
		const chapters = [card("c1", "u0", "a")];
		const cut = build({ trigger: "swap-handoff", chapters });
		expect(cut).toMatchObject({ firstKeptEntryId: "b", chapterIds: ["c1"] });
		expect(cut?.handoffText).not.toContain("Archived without a chapter");
		expect(build({ trigger: "swap-handoff" })).toBeUndefined();
		expect(build({ trigger: "swap-handoff", chapters, previousFirstKeptEntryId: "b" })).toBeUndefined();
	});

	it("never separates a tool result from its call", () => {
		expect(build({ protectedTailIds: new Set(["result", "last"]) })?.firstKeptEntryId).toBe("call");
		expect(build({ trigger: "swap-handoff", chapters: [card("c1", "u0", "call")] })?.firstKeptEntryId).toBe("call");
	});

	it("ignores chapters of another branch and refuses to archive without a tail", () => {
		expect(build({ chapters: [card("c1", "u0", "gone")] })?.chapterIds).toEqual([]);
		expect(build({ protectedTailIds: NONE })).toBeUndefined();
	});
});

describe("BackgroundHistorian", () => {
	it("runs one call at a time without blocking the caller", async () => {
		let finish = (_: AssistantMessage) => {};
		const { calls, streamSimple } = fakeStream(() => new Promise((resolve) => (finish = resolve)));
		const onChapter = vi.fn();
		const historian = new BackgroundHistorian();
		expect(historian.startIfIdle(historianRun({ streamSimple, onChapter }))).toBe(true);
		expect(historian.startIfIdle(historianRun({ streamSimple, onChapter }))).toBe(false);
		expect(onChapter).not.toHaveBeenCalled();
		await vi.waitFor(() => expect(calls).toHaveLength(1));
		const running = historian.inFlight;
		await Promise.resolve();
		finish(reply("card"));
		await running;
		expect(onChapter).toHaveBeenCalledOnce();
		expect(historian.inFlight).toBeUndefined();
	});

	it("does nothing when disabled or without enough history", () => {
		const { calls, streamSimple } = fakeStream(() => reply("card"));
		const historian = new BackgroundHistorian();
		const disabled = resolveConfig({ historian: { enabled: false } });
		expect(historian.startIfIdle(historianRun({ streamSimple, config: disabled }))).toBe(false);
		expect(historian.startIfIdle(historianRun({ streamSimple, entries: [filler("a", 100)] }))).toBe(false);
		expect(calls).toHaveLength(0);
	});

	it("abort() cancels the call, starts no further model and delivers nothing", async () => {
		const { calls, streamSimple } = fakeStream(
			({ options }) =>
				new Promise((_, reject) => options.signal?.addEventListener("abort", () => reject(new Error("cancelled")))),
		);
		const [onChapter, onError] = [vi.fn(), vi.fn()];
		const historian = new BackgroundHistorian();
		historian.startIfIdle(historianRun({ streamSimple, onChapter, onError }));
		const running = historian.inFlight;
		historian.abort();
		await running;
		expect(calls).toHaveLength(1);
		expect(calls[0]?.options.signal?.aborted).toBe(true);
		expect(onChapter).not.toHaveBeenCalled();
		expect(onError).not.toHaveBeenCalled();
		expect(historian.inFlight).toBeUndefined();
	});

	it("drops a late answer of an aborted run and keeps a newer run in flight", async () => {
		const finishers: ((answer: AssistantMessage) => void)[] = [];
		const { streamSimple } = fakeStream(() => new Promise((resolve) => finishers.push(resolve)));
		const onChapter = vi.fn();
		const historian = new BackgroundHistorian();
		historian.startIfIdle(historianRun({ streamSimple, onChapter }));
		const stale = historian.inFlight;
		historian.abort();
		historian.startIfIdle(historianRun({ streamSimple, onChapter }));
		const current = historian.inFlight;
		finishers[0]?.(reply("stale"));
		await stale;
		expect(historian.inFlight).toBe(current);
		finishers[1]?.(reply("current"));
		await current;
		expect(onChapter.mock.calls.map(([chapter]) => chapter.text)).toEqual(["current"]);
	});

	it("tries the next model of the same provider, then waits before it bills again", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { calls, streamSimple } = fakeStream(() => reply("", { stopReason: "length" }));
		const [onChapter, onError] = [vi.fn(), vi.fn()];
		const historian = new BackgroundHistorian();
		const run = historianRun({ streamSimple, onChapter, onError, availableModels: [LUNA, HAIKU] });
		historian.startIfIdle(run);
		await historian.inFlight;
		expect(calls.map((call) => call.model.id)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-6"]);
		expect(onError).toHaveBeenCalledOnce();
		expect(onChapter).not.toHaveBeenCalled();
		expect(historian.startIfIdle(run)).toBe(false);
		vi.setSystemTime(Date.now() + 121_000);
		expect(historian.startIfIdle(run)).toBe(true);
		await historian.inFlight;
	});

	it("reports a failing onChapter without calling another model", async () => {
		const { calls, streamSimple } = fakeStream(() => reply("card"));
		const onError = vi.fn();
		const historian = new BackgroundHistorian();
		historian.startIfIdle(historianRun({ streamSimple, onError, onChapter: () => { throw new Error("stale context"); } }));
		await historian.inFlight;
		expect(calls).toHaveLength(1);
		expect(onError).toHaveBeenCalledOnce();
	});
});
