// Real Pi 1.10 sessions with a scripted model: hooks, tools, command, restart and the background historian.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPiContextExtension, type PiContextOptions } from "../src/extension.ts";
import type { StreamSimple } from "../src/historian.ts";
import { type ChapterCard, type CutRecord, type NotebookRecord, PI_CONTEXT_ENTRIES } from "../src/types.ts";

let root: string;
let cwd: string;
let agentDir: string;
const open: { dispose(): void }[] = [];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-context-"));
	cwd = join(root, "project");
	agentDir = join(root, "agent");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	for (const name of ["PI_EPHEMERAL_SESSION", "ZEND_HIDDEN_FORK", "T3_PI_CACHE_SESSION_ID"]) vi.stubEnv(name, "");
});

afterEach(() => {
	for (const session of open.splice(0)) session.dispose();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

// -- setup --------------------------------------------------------------------------------------------------------------

type Messages = TranscriptContext["messages"];
type Message = Messages[number];

const CODEX = { provider: "openai-codex", id: "gpt-6.2-sol", contextWindow: 400_000 };
const CLAUDE = { provider: "anthropic", id: "claude-sonnet-5-6", contextWindow: 1_000_000 };
const START = 1_800_000_000_000;

let callNumber = 0;
const call = (name: string, args: Record<string, unknown>) =>
	fauxAssistantMessage(fauxToolCall(name, args as never, { id: `call-${++callNumber}` }), { stopReason: "toolUse" });
const textOf = ({ content }: Message): string =>
	typeof content === "string" ? content : content.map((block) => (block.type === "text" ? block.text : "")).join("");
const conversation = (messages: Messages) => messages.filter(({ role }) => role !== "system");
const systemOf = (messages: Messages) => JSON.stringify(messages.filter(({ role }) => role === "system"));

/** Characters for about this many tokens at the default ratio of 0.28. */
const chars = (tokens: number) => Math.round(tokens / 0.28);
/** Lines of different words, so that no output repeats another one. */
const filler = (label: string, tokens: number): string => {
	let text = "";
	for (let i = 0; text.length < chars(tokens); i++) text += `${label} row ${i} value ${(i * 7919) % 10_007}\n`;
	return text.slice(0, chars(tokens));
};

/** What Anthropic and OpenAI both reject: a result without its call, no leading user message, a trailing answer. */
function expectValidTranscript(messages: Messages): void {
	const chat = conversation(messages);
	expect(messages[0]?.role).toBe("system");
	expect(chat[0]?.role).toBe("user");
	expect(chat.at(-1)?.role).not.toBe("assistant");
	let pending = new Set<string>();
	for (const message of chat) {
		if (message.role === "toolResult") expect(pending.delete(message.toolCallId)).toBe(true);
		else expect([...pending]).toEqual([]);
		if (message.role === "assistant")
			pending = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
	}
	expect([...pending]).toEqual([]);
}

function tools(pi: ExtensionAPI): void {
	const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
	pi.registerTool({
		name: "bash",
		label: "bash",
		description: "fake shell",
		parameters: Type.Object({ command: Type.String() }),
		execute: async (_id, { command }) => reply(command.startsWith("big") ? filler(command, 8_000) : `ran ${command}`),
	});
	pi.registerTool({
		name: "script",
		label: "script",
		description: "reads files through nested calls, like codemode",
		parameters: Type.Object({ paths: Type.Array(Type.String()) }),
		execute: async (_id, { paths }, _signal, _onUpdate, ctx) => {
			const outputs = [];
			for (const path of paths) outputs.push((await ctx.executeTool("read", { path })).result.content);
			return reply(outputs.flat().map((block) => (block.type === "text" ? block.text : "")).join("\n"));
		},
	});
}

interface Boot {
	readonly options?: PiContextOptions;
	readonly model?: typeof CODEX;
	readonly sessionManager?: SessionManager;
	/** Real tokens per four characters. The default matches the ratio of 0.28 that `filler` is built on. */
	readonly usageScale?: number;
	readonly compaction?: boolean;
}

async function boot({ options, model = CODEX, usageScale = 1.12, compaction = false, ...setup }: Boot = {}) {
	const script: AssistantMessage[] = [];
	const sent: Messages[] = [];
	const output: { text: string; level: string }[] = [];
	const errors: unknown[] = [];
	const clock = { now: START };
	const faux = fauxProvider({ provider: model.provider, models: [model] });
	faux.setResponses(Array.from({ length: 400 }, () => (context: TranscriptContext) => {
		sent.push(structuredClone(context.messages));
		return script.shift() ?? fauxAssistantMessage("ok");
	}));
	const streamSimple: typeof faux.provider.streamSimple = (...args) => {
		const outer = createAssistantMessageEventStream();
		void (async () => {
			for await (const event of faux.provider.streamSimple(...args)) {
				if (event.type === "done")
					for (const key of ["input", "cacheRead", "cacheWrite", "totalTokens"] as const)
						event.message.usage[key] = Math.round(event.message.usage[key] * usageScale);
				outer.push(event);
			}
		})();
		return outer;
	};
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
	modelRuntime.registerNativeProvider({ ...faux.provider, streamSimple });
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: compaction } });
	const extension = createPiContextExtension({
		now: () => clock.now,
		output: (text, level) => output.push({ text, level }),
		onError: (error) => errors.push(error),
		streamSimple: () => ({ result: () => new Promise(() => {}) }),
		...options,
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		extensionFactories: [extension, tools],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();
	const sessionManager = setup.sessionManager ?? seeded();
	const { session, extensionsResult } = await createAgentSession({
		cwd,
		agentDir,
		model: faux.getModel(),
		modelRuntime,
		resourceLoader,
		sessionManager,
		settingsManager,
		tools: ["read", "bash", "script", "history_search", "history_read", "notebook"],
	});
	open.push(session);
	expect(extensionsResult.errors).toEqual([]);
	await session.bindExtensions({});
	const custom = <T>(type: string): T[] =>
		sessionManager.getBranch().flatMap((e) => (e.type === "custom" && e.customType === type ? [e.data as T] : []));
	return {
		session,
		sessionManager,
		sent,
		output,
		errors,
		clock,
		cuts: () => custom<CutRecord>(PI_CONTEXT_ENTRIES.CUT),
		chapters: () => custom<ChapterCard>(PI_CONTEXT_ENTRIES.CHAPTER),
		notebooks: () => custom<NotebookRecord>(PI_CONTEXT_ENTRIES.NOTEBOOK),
		async prompt(text: string, ...replies: AssistantMessage[]) {
			script.push(...replies);
			const before = sent.length;
			await session.prompt(text);
			expect(errors).toEqual([]);
			for (const request of sent.slice(before)) expectValidTranscript(request);
			return sent.slice(before);
		},
		async command(text: string): Promise<string> {
			await session.prompt(text);
			return output.at(-1)?.text ?? "";
		},
		lastUsage() {
			const entry = sessionManager.getBranch().findLast((e) => e.type === "message" && e.message.role === "assistant");
			if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("no answer");
			const { input, cacheRead, cacheWrite } = entry.message.usage;
			return input + cacheRead + cacheWrite;
		},
	};
}
type Session = Awaited<ReturnType<typeof boot>>;

let clockTick = 0;
const stamp = () => START - 10_000_000 + ++clockTick;
/** A log as Pi 1.10 writes it: the system message comes first. */
function seeded(sessionDir?: string): SessionManager {
	const log = sessionDir ? SessionManager.create(cwd, sessionDir) : SessionManager.inMemory(cwd);
	log.appendMessage({ role: "system", content: "You are a coding agent.", timestamp: stamp() });
	return log;
}
const addUser = (log: SessionManager, content: string) => log.appendMessage({ role: "user", content, timestamp: stamp() });
const addAnswer = (log: SessionManager, text: string) =>
	log.appendMessage(fauxAssistantMessage(text, { timestamp: stamp() }));
/** A finished call. Returns the entry id of its result. */
function addCall(log: SessionManager, command: string, text: string, isError = false): string {
	const message = { ...call("bash", { command }), timestamp: stamp() };
	const [block] = message.content;
	log.appendMessage(message);
	const toolCallId = block?.type === "toolCall" ? block.id : "";
	const content = [{ type: "text" as const, text }];
	return log.appendMessage({ role: "toolResult", toolCallId, toolName: "bash", content, isError, timestamp: stamp() });
}
/** `count` finished turns of one 4,000-token tool result each. */
function addToolTurns(log: SessionManager, label: string, count: number): string[] {
	return Array.from({ length: count }, (_, i) => {
		addUser(log, `${label} question ${i}`);
		const id = addCall(log, `${label} ${i}`, filler(`${label}-${i}`, 4_000));
		addAnswer(log, `${label} answer ${i}`);
		return id;
	});
}
/** Chat only: nothing here can be pruned. */
function addChat(log: SessionManager, label: string, tokens: number): void {
	for (let left = tokens, i = 0; left > 0; left -= 5_000, i++) {
		addUser(log, `${label} request ${i}`);
		addAnswer(log, filler(`${label}-${i}`, Math.min(5_000, left)));
	}
}
/** What the model saw of one log entry. */
const rawText = (h: Session, id: string): string => {
	const entry = h.sessionManager.getEntry(id);
	return entry?.type === "message" ? textOf(entry.message as Message) : "";
};

// -- tests --------------------------------------------------------------------------------------------------------------

describe("registration", () => {
	it("loads through Pi's loader from the package entry point", async () => {
		const additionalExtensionPaths = [join(import.meta.dirname, "..", "index.ts")];
		const settingsManager = SettingsManager.inMemory();
		const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, additionalExtensionPaths, noExtensions: true });
		await loader.reload();
		const { extensions, errors } = loader.getExtensions();
		expect(errors).toEqual([]);
		expect([...extensions[0]!.commands.keys()]).toEqual(["context"]);
		expect([...extensions[0]!.tools.keys()]).toEqual(["history_search", "history_read", "notebook"]);
	});

	it.each([
		["PI_EPHEMERAL_SESSION", "1"],
		["ZEND_HIDDEN_FORK", "1"],
		["T3_PI_CACHE_SESSION_ID", "abc"],
	])("registers and changes nothing with %s=%s", async (name, value) => {
		vi.stubEnv(name, value);
		const log = seeded();
		addToolTurns(log, "old", 40);
		const h = await boot({ sessionManager: log });
		const runner = h.session.extensionRunner;
		expect(runner.getRegisteredCommands()).toEqual([]);
		expect(h.session.getActiveToolNames().sort()).toEqual(["bash", "read", "script"]);
		await h.prompt("go on");
		expect(JSON.stringify(h.sent[0]).includes("[pruned")).toBe(false);
		expect(log.getBranch().filter(({ type }) => type === "custom")).toEqual([]);
	});

	it.each(["t3-pi-suggestion-1", "T3-PI-compaction-2"])("leaves a session under %s alone", async (folder) => {
		const log = seeded(join(root, folder));
		addToolTurns(log, "old", 40);
		const h = await boot({ sessionManager: log });
		const replies = [call("notebook", { action: "write", content: "x" }), fauxAssistantMessage("done")];
		const requests = await h.prompt("go on", ...replies);
		expect(JSON.stringify(requests[0]).includes("[pruned")).toBe(false);
		expect(textOf(requests[1]!.at(-1)!)).toContain("does not write to temporary sessions");
		expect(log.getBranch().filter(({ type }) => type === "custom")).toEqual([]);
	});
});

describe("pruning", () => {
	it("prunes a resumed session before the first request", async () => {
		const file = seeded(join(root, "sessions"));
		const ids = addToolTurns(file, "old", 40);
		const failed = addCall(file, "npm test", `FAIL ${filler("broken", 1_000)}`, true);
		addToolTurns(file, "new", 12);
		const h = await boot({ sessionManager: SessionManager.open(file.getSessionFile()!) });
		const [first] = await h.prompt("go on");
		const cuts = h.cuts();
		expect(cuts).toMatchObject([{ kind: "prune", trigger: "cold-prune" }]);
		expect(cuts[0]!.tokensBefore).toBeGreaterThan(200_000);
		expect(cuts[0]!.tokensAfter).toBeLessThan(60_000);

		const request = JSON.stringify(first);
		const stub = `[pruned bash old 0: ~4001 tokens; use history_read entryId=${ids[0]} or history_search]`;
		expect(first!.some((message) => textOf(message) === stub)).toBe(true);
		expect(request.includes("old-0 row 0 value")).toBe(false);
		expect(request.includes("old-39 row 0 value")).toBe(false);
		// The recent tail, the unresolved error and all chat stay as they were.
		expect(request.includes("new-11 row 0 value")).toBe(true);
		expect(first!.some((message) => textOf(message) === rawText(h, failed))).toBe(true);
		for (let i = 0; i < 40; i++) {
			expect(first!.some((message) => textOf(message) === `old question ${i}`)).toBe(true);
			expect(first!.some((message) => textOf(message) === `old answer ${i}`)).toBe(true);
		}
		// The log keeps the original.
		expect(rawText(h, ids[0]!)).toBe(filler("old-0", 4_000));
	});

	it("keeps the cached prefix of a pruned session byte-identical", async () => {
		const log = seeded();
		addToolTurns(log, "old", 40);
		const h = await boot({ sessionManager: log, usageScale: 1.6 });
		const [first] = await h.prompt("one", call("bash", { command: "big listing" }), fauxAssistantMessage("fine"));
		const [later] = await h.prompt("two");
		expect(h.cuts()).toHaveLength(1);
		expect(JSON.stringify(later!.slice(0, first!.length)) === JSON.stringify(first)).toBe(true);
	});

	it("skips an unprofitable prune while the cache is warm and takes it once the cache is cold", async () => {
		const h = await boot();
		await h.prompt("start");
		addToolTurns(h.sessionManager, "tool", 8);
		addChat(h.sessionManager, "chat", 165_000);
		h.clock.now += 60_000;
		const [warm] = await h.prompt("warm");
		expect(h.cuts()).toEqual([]);
		expect(JSON.stringify(warm).includes("tool-0 row 0 value")).toBe(true);
		h.clock.now += 300_001;
		const [cold] = await h.prompt("cold");
		expect(h.cuts()).toMatchObject([{ trigger: "cold-prune" }]);
		expect(JSON.stringify(cold).includes("tool-0 row 0 value")).toBe(false);
	});

	it("prunes a warm cache when the savings pay for the rewrite", async () => {
		const h = await boot();
		await h.prompt("start");
		addToolTurns(h.sessionManager, "tool", 40);
		await h.prompt("below 65 percent");
		expect(h.cuts()).toEqual([]);
		addToolTurns(h.sessionManager, "more", 8);
		await h.prompt("above 65 percent");
		const [cut] = h.cuts();
		expect(cut).toMatchObject({ trigger: "warm-prune" });
		expect(cut!.tokensBefore - cut!.tokensAfter).toBeGreaterThanOrEqual(1.25 * cut!.tokensAfter);
	});
});

describe("limits and calibration", () => {
	it.each([
		[CODEX, 272_000],
		[CLAUDE, 400_000],
	])("reports the ceiling of $provider and learns its token ratio", async (model, ceiling) => {
		const h = await boot({ model, usageScale: 1.8 });
		const before = await h.command("/context");
		expect(before).toContain(`${model.provider}/${model.id}`);
		expect(before).toContain(`of ${ceiling} tokens visible (provider ceiling ${ceiling})`);
		expect(before).toContain("0.280 tokens per character, 0 samples");
		addChat(h.sessionManager, "chat", 20_000);
		await h.prompt("one");
		await h.prompt("two");
		const after = await h.command("/context");
		expect(after).toContain("2 samples");
		expect(Number(/Calibration: ([\d.]+)/.exec(after)?.[1])).toBeGreaterThan(0.4);
		// The answer "ok" is the only thing the last request did not contain.
		expect(Number(/~(\d+) of/.exec(after)?.[1]) / h.lastUsage()).toBeCloseTo(1, 1);
	});

	it("stays below the model window when that is smaller than the ceiling", async () => {
		const h = await boot({ model: { ...CLAUDE, contextWindow: 200_000 } });
		expect(await h.command("/context")).toContain("of 180000 tokens visible (provider ceiling 400000)");
	});
});

describe("tool output", () => {
	it("filters large output at once and keeps the original readable", async () => {
		const h = await boot();
		const [, second] = await h.prompt("list", call("bash", { command: "big listing" }), fauxAssistantMessage("done"));
		const shown = textOf(second!.at(-1)!);
		expect(shown.length).toBeLessThan(8_500);
		const [, id, startLine, endLine] = /history_read entryId=(\S+) startLine=(\d+) endLine=(\d+)/.exec(shown)!;
		const args = { entryId: id, startLine: Number(startLine), endLine: Number(endLine), maxChars: 15_000 };
		const [, reread] = await h.prompt("read it", call("history_read", args), fauxAssistantMessage("done"));
		const original = filler("big listing", 8_000).split("\n");
		expect(textOf(reread!.at(-1)!)).toContain(original.slice(args.startLine - 1, args.startLine + 200).join("\n"));
	});

	it("shows a repeated read as a delta, also after a nested read", async () => {
		const [direct, nested] = [filler("direct", 2_000), filler("nested", 2_000)];
		writeFileSync(join(cwd, "direct.txt"), direct);
		writeFileSync(join(cwd, "nested.txt"), nested);
		const h = await boot();
		await h.prompt("read", call("read", { path: "direct.txt" }), call("script", { paths: ["nested.txt"] }));
		writeFileSync(join(cwd, "direct.txt"), direct.replace("row 3 ", "row three "));
		const reads = [call("read", { path: "direct.txt" }), call("read", { path: "nested.txt" }), fauxAssistantMessage("done")];
		const [, changed, same] = await h.prompt("again", ...reads);
		expect(textOf(changed!.at(-1)!)).toMatch(/^\[delta: direct\.txt[^\n]*\n-4\| direct row 3 [^\n]*\n\+4\| direct row three [^\n]*$/);
		expect(textOf(same!.at(-1)!)).toMatch(/^\[unchanged: nested\.txt/);
	});

	it("gives a full read again once the earlier one was pruned", async () => {
		const text = filler("file", 2_000);
		writeFileSync(join(cwd, "a.txt"), text);
		const h = await boot();
		await h.prompt("read", call("read", { path: "a.txt" }), fauxAssistantMessage("done"));
		addToolTurns(h.sessionManager, "tool", 30);
		h.clock.now += 300_001;
		const [, second] = await h.prompt("again", call("read", { path: "a.txt" }), fauxAssistantMessage("done"));
		expect(h.cuts()).toHaveLength(1);
		expect(textOf(second!.at(-1)!)).toBe(text);
	});
});

describe("history tools and notebook", () => {
	it("finds pruned text without finding earlier searches", async () => {
		const log = seeded();
		addUser(log, "deploy it");
		const secret = addCall(log, "deploy", `port is ZEBRA-4711\n${filler("deploy", 3_000)}`);
		addToolTurns(log, "old", 30);
		const h = await boot({ sessionManager: log });
		const search = () => call("history_search", { query: "ZEBRA-4711" });
		const requests = await h.prompt("which port", search(), search(), call("history_read", { entryId: secret, endLine: 1 }));
		expect(JSON.stringify(requests[0]).includes("ZEBRA-4711")).toBe(false);
		for (const request of requests.slice(1, 3)) {
			expect(textOf(request.at(-1)!)).toContain("1 of 1 matches");
			expect(textOf(request.at(-1)!)).toContain(`entryId=${secret}`);
		}
		expect(textOf(requests[3]!.at(-1)!)).toContain("\nport is ZEBRA-4711\n");
	});

	it("stores the notebook without touching the system prompt", async () => {
		const h = await boot();
		const [before, after] = await h.prompt("note", call("notebook", { action: "write", content: "Goal: ship" }));
		const [, appended] = await h.prompt("more", call("notebook", { action: "append", content: "Rule: no any" }));
		const [, read] = await h.prompt("read", call("notebook", { action: "read" }));
		for (const request of [after, appended, read]) expect(systemOf(request!)).toBe(systemOf(before!));
		expect(textOf(read!.at(-1)!)).toBe("Goal: ship\nRule: no any");
		expect(h.notebooks().map(({ content }) => content)).toEqual(["Goal: ship", "Goal: ship\nRule: no any"]);
		const [, tooLong] = await h.prompt("long", call("notebook", { action: "write", content: "x".repeat(5_000) }));
		expect(tooLong!.at(-1)).toMatchObject({ role: "toolResult", isError: true });
		expect(h.notebooks()).toHaveLength(2);
	});
});

describe("historian", () => {
	/** Historian answers that the test releases one by one. */
	function controlled() {
		const calls: { args: Parameters<StreamSimple>; finish: (text: string) => void }[] = [];
		const streamSimple: StreamSimple = (...args) => ({
			result: () =>
				new Promise((resolve) => {
					calls.push({ args, finish: (text) => resolve(fauxAssistantMessage(text)) });
				}),
		});
		return { calls, streamSimple };
	}

	it.each([
		[CODEX, 272_000],
		[CLAUDE, 400_000],
	])("prepares chapters at 80 percent of the $provider ceiling and swaps at 90", async (model, max) => {
		const { calls, streamSimple } = controlled();
		const h = await boot({ model, options: { streamSimple } });
		await h.prompt("FIRST PROMPT: never use any", call("notebook", { action: "write", content: "Goal: ship v2" }));
		addCall(h.sessionManager, "setup", "short output");
		addChat(h.sessionManager, "chat", 0.77 * max);
		await h.prompt("below the start");
		expect(calls).toHaveLength(0);

		addChat(h.sessionManager, "chat2", 0.05 * max);
		await h.prompt("at 80 percent");
		expect(calls).toHaveLength(1);
		expect(h.cuts()).toEqual([]);
		const [target, context, options] = calls[0]!.args;
		expect(target.provider).toBe(model.provider);
		expect(options).toMatchObject({ cacheRetention: "none", maxTokens: 1_800 });
		expect(JSON.stringify(context).includes("chat-0 row 0 value")).toBe(true);

		// Each finished chapter starts the next one, until the archive is covered.
		for (let i = 0; i < calls.length; i++) {
			calls[i]!.finish(`CHAPTER ${i} facts`);
			await vi.waitFor(() => expect(h.chapters()).toHaveLength(i + 1));
		}
		const chapters = h.chapters();
		expect(chapters.length).toBeGreaterThanOrEqual(3);
		expect(calls.every(({ args }) => !JSON.stringify(args[1]).includes("CHAPTER 0"))).toBe(true);
		await h.prompt("still below 90 percent");
		expect(h.cuts()).toEqual([]);

		addChat(h.sessionManager, "chat3", 0.09 * max);
		const [swapped] = await h.prompt("above 90 percent");
		expect(h.cuts()).toMatchObject([{ kind: "handoff", trigger: "swap-handoff", chapterIds: chapters.map(({ id }) => id) }]);
		const [handoff, ...tail] = conversation(swapped!);
		expect(handoff?.role).toBe("user");
		for (const part of ["FIRST PROMPT: never use any", "Goal: ship v2", "CHAPTER 0 facts", "CHAPTER 1 facts"])
			expect(textOf(handoff!)).toContain(part);
		expect(textOf(tail.at(-1)!)).toBe("above 90 percent");
		expect(JSON.stringify(swapped).includes("chat-0 row 0 value")).toBe(false);
		expect(h.lastUsage()).toBeLessThan(0.5 * max);

		// The handoff is part of the cached prefix, so later requests and chapters must not change it.
		await h.prompt("note", call("notebook", { action: "write", content: "Goal: changed" }));
		const [later] = await h.prompt("next");
		expect(JSON.stringify(later!.slice(0, swapped!.length)) === JSON.stringify(swapped)).toBe(true);
		expect(h.chapters().slice(0, chapters.length)).toEqual(chapters);
	});

	it("cuts at 95 percent without waiting for a historian that hangs", async () => {
		const { calls, streamSimple } = controlled();
		const h = await boot({ options: { streamSimple } });
		await h.prompt("FIRST PROMPT");
		addChat(h.sessionManager, "chat", 0.92 * 272_000);
		await h.prompt("above 90 percent, no chapter yet");
		expect(calls).toHaveLength(1);
		expect(h.cuts()).toEqual([]);
		addChat(h.sessionManager, "chat2", 0.07 * 272_000);
		const [request] = await h.prompt("above 95 percent");
		expect(h.cuts()).toMatchObject([{ kind: "handoff", trigger: "fallback-cut", chapterIds: [] }]);
		expect(textOf(conversation(request!)[0]!)).toContain("Archived without a chapter");
		expect(h.lastUsage()).toBeLessThan(100_000);
		expect(calls).toHaveLength(1);
	});

	it("uses the model registry by default and reports a failed run", async () => {
		const streamSimple = undefined as unknown as StreamSimple;
		const h = await boot({ options: { streamSimple } });
		await h.prompt("start");
		addChat(h.sessionManager, "chat", 0.82 * 272_000);
		await h.prompt("at 80 percent");
		await vi.waitFor(() => expect(h.chapters().length).toBeGreaterThanOrEqual(3));
		expect(h.chapters()[0]).toMatchObject({ text: "ok", modelKey: "openai-codex/gpt-6.2-sol" });

		const failing = await boot({ options: { streamSimple: () => ({ result: () => Promise.reject(new Error("quota")) }) } });
		addChat(failing.sessionManager, "chat", 0.82 * 272_000);
		await failing.session.prompt("at 80 percent");
		await vi.waitFor(() => expect(failing.output).toMatchObject([{ level: "warning", text: expect.stringContaining("quota") }]));
		expect(failing.errors).toHaveLength(1);
	});

	it("aborts the running call when the session ends", async () => {
		const { calls, streamSimple } = controlled();
		const h = await boot({ options: { streamSimple } });
		addChat(h.sessionManager, "chat", 0.82 * 272_000);
		await h.prompt("at 80 percent");
		const signal = calls[0]!.args[2]?.signal;
		expect(signal?.aborted).toBe(false);
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		expect(signal?.aborted).toBe(true);
		calls[0]!.finish("late");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(h.chapters()).toEqual([]);
	});

	it.each([
		[{ ...CODEX, contextWindow: 272_000 }, 252_000, 1.12],
		[CLAUDE, 400_000, 1.9],
	])("keeps a long $provider session below its limit without a Pi compaction", async (model, max, usageScale) => {
		const streamSimple: StreamSimple = () => ({ result: async () => fauxAssistantMessage("- chapter") });
		const h = await boot({ model, usageScale, compaction: true, options: { streamSimple } });
		for (let turn = 0; turn < 60; turn++) {
			addChat(h.sessionManager, `chat${turn}`, 10_000);
			addToolTurns(h.sessionManager, `tool${turn}`, 1);
			h.clock.now += 1_000;
			await h.prompt(`turn ${turn}`, call("bash", { command: `big ${turn}` }), fauxAssistantMessage("fine"));
			expect(h.lastUsage()).toBeLessThan(max);
		}
		expect(h.cuts().some(({ trigger }) => trigger === "swap-handoff")).toBe(true);
		expect(h.cuts().some(({ trigger }) => trigger === "fallback-cut")).toBe(false);
		expect(h.sessionManager.getBranch().some(({ type }) => type === "compaction")).toBe(false);
	}, 60_000);
});

describe("/context", () => {
	it("lists what is hidden and restores the view before a cut", async () => {
		const log = seeded();
		const ids = addToolTurns(log, "old", 40);
		const h = await boot({ sessionManager: log });
		await h.prompt("go on");
		const [cut] = h.cuts();
		const report = await h.command("/context");
		expect(report).toContain(`${cut!.id} cold-prune: ${cut!.tokensBefore} to ${cut!.tokensAfter} tokens`);
		expect(report).toContain(ids[0]);
		expect(report).toMatch(/system \d+, user \d+, assistant \d+, toolResults \d+, other 0/);

		expect(await h.command("/context undo nonsense")).toContain("no active cut nonsense");
		expect(await h.command("/context undo")).toContain(`undid cold-prune ${cut!.id}`);
		h.clock.now += 300_001;
		const [restored] = await h.prompt("again");
		expect(JSON.stringify(restored).includes("[pruned")).toBe(false);
		for (const id of ids) expect(restored!.some((message) => textOf(message) === rawText(h, id))).toBe(true);
		expect(h.cuts()).toHaveLength(1);
		expect(await h.command("/context")).toContain("tokens, undone");
		expect(await h.command("/context undo")).toContain("no active cut");

		// The hold ends once the session has outgrown the undone cut by a tenth.
		addToolTurns(log, "new", 6);
		h.clock.now += 300_001;
		await h.prompt("much later");
		expect(h.cuts()).toHaveLength(2);
	});

	it("undoes a handoff back to the earlier prune", async () => {
		const h = await boot();
		await h.prompt("FIRST PROMPT");
		const old = addToolTurns(h.sessionManager, "old", 60);
		h.clock.now += 300_001;
		await h.prompt("cold");
		addChat(h.sessionManager, "chat", 0.9 * 272_000);
		await h.prompt("above 95 percent");
		expect(h.cuts().map(({ trigger }) => trigger)).toEqual(["cold-prune", "fallback-cut"]);
		await h.command(`/context undo ${h.cuts()[1]!.id}`);
		const report = await h.command("/context");
		expect(report).toContain("other 0");
		// The report lists the newest 50 hidden entries, so the oldest ones can be missing.
		expect(report).toContain(old[20]);
	});
});

describe("configuration", () => {
	const file = () => join(agentDir, "pi-context.json");

	it("merges the file below the options", async () => {
		writeFileSync(file(), JSON.stringify({ maxContextByProvider: { "openai-codex": 100_000 }, notebookMaxBytes: 10 }));
		const h = await boot({ options: { config: { notebookMaxBytes: 20 } } });
		const report = await h.command("/context");
		expect(report).toContain("of 100000 tokens visible");
		expect(report).toContain("0 of 20 bytes");
		expect(h.output).toHaveLength(1);
	});

	it("warns about malformed JSON and keeps the defaults", async () => {
		writeFileSync(file(), "{ nope");
		const h = await boot();
		expect(h.output).toMatchObject([{ level: "warning", text: expect.stringContaining("pi-context.json is ignored") }]);
		expect(h.errors).toHaveLength(1);
		expect(await h.command("/context")).toContain("of 272000 tokens visible");
	});
});

describe("other session entries", () => {
	it("keeps working after a Pi compaction", async () => {
		const log = seeded();
		addToolTurns(log, "gone", 5);
		const kept = addUser(log, "kept question");
		addAnswer(log, "kept answer");
		log.appendCompaction("PI SUMMARY of gone", kept, 1_000);
		addToolTurns(log, "old", 40);
		const h = await boot({ sessionManager: log });
		const [request] = await h.prompt("go on");
		const [summary, first] = conversation(request!);
		expect(textOf(summary!)).toContain("PI SUMMARY of gone");
		expect(textOf(first!)).toBe("kept question");
		expect(JSON.stringify(request).includes("gone question")).toBe(false);
		expect(h.cuts()).toMatchObject([{ trigger: "cold-prune" }]);
		// Entries behind the compaction are not stubbed again, but stay searchable.
		const cut = h.cuts()[0]!;
		expect(cut.kind === "prune" && cut.pruned.length).toBeLessThanOrEqual(40);
		const [, found] = await h.prompt("find", call("history_search", { query: "gone question 3" }));
		expect(textOf(found!.at(-1)!)).toContain("> gone question 3");
	});

	it("keeps images in a filtered result and drops them from a stub", async () => {
		const log = seeded();
		const image = { type: "image" as const, data: "aGk=", mimeType: "image/png" };
		const add = (command: string, text: string) => {
			const message = { ...call("bash", { command }), timestamp: stamp() };
			const toolCallId = message.content[0]?.type === "toolCall" ? message.content[0].id : "";
			log.appendMessage(message);
			const content = [{ type: "text" as const, text }, image];
			log.appendMessage({ role: "toolResult", toolCallId, toolName: "bash", content, isError: false, timestamp: stamp() });
		};
		addUser(log, "look");
		add("shot old", "old picture");
		addToolTurns(log, "old", 40);
		add("shot new", filler("new picture", 8_000));
		const h = await boot({ sessionManager: log });
		const [request] = await h.prompt("go on");
		const results = request!.filter(({ role }) => role === "toolResult");
		expect(results[0]!.content).toEqual([{ type: "text", text: expect.stringContaining("[pruned bash shot old") }]);
		expect(results.at(-1)!.content).toEqual([{ type: "text", text: expect.stringContaining("[omitted lines") }, image]);
	});
});
