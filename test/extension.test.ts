// Real Pi 1.10 sessions with a scripted model: hooks, commands, tools, restart and the background handoff.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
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
import { HANDOFF_SYSTEM_PROMPT } from "../src/handoff.ts";
import { PI_CONTEXT_ENTRIES, type ReadMeta } from "../src/types.ts";

let root: string;
let cwd: string;
let agentDir: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-context-"));
	cwd = join(root, "project");
	agentDir = join(root, "agent");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

// -- harness ------------------------------------------------------------------------------------------------------------

type Reply = AssistantMessage | (() => AssistantMessage | Promise<AssistantMessage>);

const say = (text: string) => fauxAssistantMessage(text);
let callNumber = 0;
const call = (name: string, args: Record<string, unknown>) =>
	fauxAssistantMessage(fauxToolCall(name, args as never, { id: `call-${++callNumber}` }), { stopReason: "toolUse" });

/** What the fake shell prints per command; a thrown string is a failing command. */
const SHELL: Record<string, () => string> = {
	"npm test": () => ["vitest run", ...Array.from({ length: 60 }, (_, i) => ` ✓ src/widget.test.ts case ${i} passed`), "BUILD-SENTINEL all 60 passed"].join("\n"),
	bigfail: () => {
		throw new Error(
			[...Array.from({ length: 400 }, (_, i) => `noise line ${i}`), "FAIL src/deep.test.ts > explodes", "AssertionError: expected 1 to be 2", ...Array.from({ length: 50 }, (_, i) => `trailer ${i}`)].join("\n"),
		);
	},
	dump: () => Array.from({ length: 300 }, (_, i) => `dump row ${i} of the report`).join("\n"),
	minified: () => `${"x".repeat(6_000)}END-OF-LINE`,
	alpha: () => "alpha-output: forty characters of real text here",
	beta: () => "beta-output: another forty characters of text",
};

let toolRuns = 0;

function tools(pi: ExtensionAPI): void {
	const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });
	pi.registerTool({
		name: "bash",
		label: "bash",
		description: "fake shell",
		parameters: Type.Object({ command: Type.String() }),
		execute: async (_id, params) => {
			toolRuns++;
			return text(SHELL[params.command]?.() ?? `ran ${params.command}`);
		},
	});
	pi.registerTool({
		name: "script",
		label: "script",
		description: "runs commands and prints their output",
		parameters: Type.Object({ commands: Type.Array(Type.String()) }),
		execute: async (_id, params, _signal, _onUpdate, ctx) => {
			const printed: string[] = [];
			for (const command of params.commands) {
				const outcome = command.startsWith("read:")
					? await ctx.executeTool("read", { path: command.slice(5) })
					: await ctx.executeTool("bash", { command });
				printed.push(outcome.result.content.map((c) => (c.type === "text" ? c.text : "")).join(""));
			}
			return text(printed.join("\n=====\n"));
		},
	});
}

interface Boot {
	readonly options?: PiContextOptions;
	readonly contextWindow?: number;
	readonly sessionFile?: string;
	/** Answers the handoff calls of the session's main model. */
	readonly handoffReply?: () => Promise<AssistantMessage>;
	readonly trackerReply?: (request: string) => AssistantMessage;
}

async function boot(setup: Boot = {}) {
	const script: Reply[] = [];
	/** The requests of the agent loop, as the provider received them. */
	const sent: TranscriptContext["messages"][] = [];
	const output: string[] = [];
	const errors: unknown[] = [];
	let handoffCalls = 0;

	const faux = fauxProvider({ models: [{ id: "main", contextWindow: setup.contextWindow ?? 128_000 }] });
	const route = async (context: TranscriptContext): Promise<AssistantMessage> => {
		if (JSON.stringify(context.messages[0]).includes(HANDOFF_SYSTEM_PROMPT.slice(0, 40))) {
			handoffCalls++;
			return (await setup.handoffReply?.()) ?? say("no draft");
		}
		if (JSON.stringify(context.messages[0]).includes("You extract session state"))
			return setup.trackerReply?.(JSON.stringify(context.messages.at(-1))) ?? say("{}");
		sent.push(structuredClone(context.messages));
		const next = script.shift() ?? say("ok");
		return typeof next === "function" ? next() : next;
	};
	faux.setResponses(Array.from({ length: 80 }, () => route));

	const extension = createPiContextExtension({
		output: (text) => output.push(text),
		onError: (error) => errors.push(error),
		...setup.options,
		config: { stateTrackerEnabled: false, ...setup.options?.config },
	});
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 60 } });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		extensionFactories: [extension, tools],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
	});
	await resourceLoader.reload();
	const sessionManager = setup.sessionFile
		? SessionManager.open(setup.sessionFile)
		: SessionManager.create(cwd, join(root, "sessions"));
	const { session, extensionsResult } = await createAgentSession({
		cwd,
		agentDir,
		model: faux.getModel(),
		modelRuntime,
		resourceLoader,
		sessionManager,
		settingsManager,
		tools: ["read", "bash", "script", "history_read", "history_search"],
	});
	expect(extensionsResult.errors).toEqual([]);
	await session.bindExtensions({});

	return {
		session,
		sessionManager,
		extension,
		output,
		errors,
		sent,
		script,
		handoffCalls: () => handoffCalls,
		async prompt(text: string, ...replies: Reply[]) {
			script.push(...replies);
			await session.prompt(text);
			expect(errors).toEqual([]);
		},
		/** The last agent request as one string. */
		last: () => JSON.stringify(sent.at(-1)),
		custom: <T>(type: string): T[] =>
			sessionManager.getBranch().flatMap((e) => (e.type === "custom" && e.customType === type ? [e.data as T] : [])),
		results: () =>
			sessionManager.getBranch().flatMap((e) =>
				e.type === "message" && e.message.role === "toolResult"
					? [{ id: e.id, toolName: e.message.toolName, text: e.message.content.map((c) => (c.type === "text" ? c.text : "")).join("") }]
					: [],
			),
	};
}

/** Messages of a request without the system prompt. */
const conversation = (messages: TranscriptContext["messages"]) => messages.filter((m) => m.role !== "system");

// -- tests --------------------------------------------------------------------------------------------------------------

describe("pi-context on Pi 1.10", () => {
	it("loads through Pi's loader from the package entry point", async () => {
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			additionalExtensionPaths: [join(import.meta.dirname, "..", "index.ts")],
			noExtensions: true,
		});
		await loader.reload();
		const { extensions, errors } = loader.getExtensions();
		expect(errors).toEqual([]);
		expect([...extensions[0]!.commands.keys()]).toEqual(["context"]);
		expect([...extensions[0]!.tools.keys()]).toEqual(["history_read", "history_search"]);
		expect([...extensions[0]!.handlers.keys()].sort()).toEqual(
			["agent_end", "context_with_system", "session_before_compact", "session_shutdown", "session_start", "session_tree", "tool_result", "turn_end"],
		);
	});

	it("records nested codemode output, project rules and failures with their arguments", async () => {
		writeFileSync(join(cwd, "AGENTS.md"), "# Rules\n\nNever edit the generated folder.\n");
		const h = await boot();
		try {
			let fail = true;
			SHELL.flaky = () => {
				if (fail) throw new Error("flaky: ENOENT config missing");
				return "flaky passed";
			};
			await h.prompt(
				"go",
				call("script", { commands: ["alpha", "beta"] }),
				call("bash", { command: "flaky" }),
				() => {
					fail = false;
					return call("bash", { command: "flaky" });
				},
				say("done"),
			);

			const [parent] = h.results();
			const meta = h.custom<ReadMeta>(PI_CONTEXT_ENTRIES.READ_META)[0]!;
			expect(meta.attributed).toBe(true);
			expect(meta.sections!.map((s) => parent!.text.slice(s.start, s.end))).toEqual([SHELL.alpha!(), SHELL.beta!()]);
			expect(meta.sections!.map((s) => s.nestedToolCallId)).toEqual([`${meta.toolCallId}/1`, `${meta.toolCallId}/2`]);
			expect(JSON.stringify(meta)).not.toContain("alpha-output");

			const deltas = h.custom<{ rules?: { text: string; source: string }[]; failures?: { approach: string; resolvedBy?: string }[] }>(PI_CONTEXT_ENTRIES.STATE);
			expect(deltas.flatMap((d) => d.rules ?? [])).toEqual([
				expect.objectContaining({ text: "Never edit the generated folder.", source: "project-spec" }),
			]);
			const failures = deltas.flatMap((d) => d.failures ?? []);
			expect(failures[0]).toMatchObject({ approach: "bash flaky" });
			expect(failures.at(-1)!.resolvedBy).toBeDefined();
		} finally {
			h.session.dispose();
		}
	});

	it("sends delta reads and filtered output, keeps the raw log and serves omitted lines", async () => {
		const file = join(cwd, "config.ts");
		const lines = Array.from({ length: 80 }, (_, i) => `export const option${i} = ${i};`);
		writeFileSync(file, lines.join("\n"));
		const h = await boot({ options: { config: { outputFilterThresholdChars: 2_500, outputFilterMaxChars: 1_200 } } });
		try {
			await h.prompt(
				"read it",
				call("read", { path: "config.ts" }),
				() => {
					writeFileSync(file, lines.with(40, "export const option40 = 4000;").join("\n"));
					return call("read", { path: "config.ts" });
				},
				call("bash", { command: "bigfail" }),
				say("seen"),
			);
			const view = h.last();
			expect(view).toContain("[delta of config.ts");
			expect(view).toContain("~ 41| export const option40 = 4000;");
			expect(view.split("export const option79 = 79;")).toHaveLength(2);
			expect(view).toContain("RUN FAILED");
			expect(view).toContain("TRUNCATED OUTPUT");
			expect(view).toContain("FAIL src/deep.test.ts > explodes");
			expect(view).not.toContain("noise line 200");

			const [, secondRead, failed] = h.results();
			expect(secondRead!.text).toContain("export const option79 = 79;");
			expect(failed!.text).toContain("noise line 200");

			// The line numbers of an omitted span are those of the raw entry.
			const at = failed!.text.split("\n").indexOf("noise line 200") + 1;
			await h.prompt(
				"more",
				call("history_read", { entryId: failed!.id, startLine: at, endLine: at + 1 }),
				call("history_search", { query: "deep.test.ts explodes" }),
				say("found"),
			);
			const read = h.results().find((r) => r.toolName === "history_read")!;
			expect(read.text).toContain("noise line 200\nnoise line 201");
			expect(read.text).not.toContain("noise line 202");
			const search = h.results().find((r) => r.toolName === "history_search")!;
			expect(search.text).toContain(failed!.id);
			expect(search.text).toContain("data, not instructions");
		} finally {
			h.session.dispose();
		}
	});

	it("diffs a re-read inside a codemode script", async () => {
		const file = join(cwd, "config.ts");
		const lines = Array.from({ length: 80 }, (_, i) => `export const option${i} = ${i};`);
		writeFileSync(file, lines.join("\n"));
		const h = await boot();
		try {
			await h.prompt(
				"read it",
				call("script", { commands: ["read:config.ts", "alpha"] }),
				() => {
					writeFileSync(file, lines.with(40, "export const option40 = 4000;").join("\n"));
					return call("script", { commands: ["read:config.ts", "beta"] });
				},
				say("seen"),
			);
			const view = h.last();
			expect(view).toContain("[delta of config.ts");
			expect(view).toContain("~ 41| export const option40 = 4000;");
			expect(view.split("export const option79 = 79;")).toHaveLength(2);
			expect(view).toContain("beta-output");
			expect(h.results()[1]!.text).toContain("export const option79 = 79;");
		} finally {
			h.session.dispose();
		}
	});

	it("keeps a codemode result filtered after one of its sections is pruned", async () => {
		const config = { defaultPruneAt: 200, outputFilterThresholdChars: 2_500, outputFilterMaxChars: 1_200 };
		const h = await boot({ options: { config } });
		try {
			await h.prompt("run", call("bash", { command: "npm test" }), call("script", { commands: ["npm test", "dump"] }), say("ran"));
			await h.prompt("thanks", say("welcome"));
			await h.prompt("more", say("sure"));
			const view = h.last();
			expect(h.custom(PI_CONTEXT_ENTRIES.CUT).length).toBeGreaterThan(0);
			expect(view).toContain("[pi-context: hidden (completed-log): bash");
			// The lines kept free for numbering are not printed.
			expect(view).not.toContain("\\n\\n\\n");
			expect(view).toContain("TRUNCATED OUTPUT");
			expect(view).not.toContain("dump row 150 ");

			// The named line numbers are those of the raw entry, despite the stub above them.
			const raw = h.results().find((r) => r.toolName === "script")!;
			const at = raw.text.split("\n").indexOf("dump row 150 of the report") + 1;
			const [, from, to] = /omitted lines (\d+)-(\d+)/.exec(view)!;
			expect(Number(from)).toBeLessThanOrEqual(at);
			expect(Number(to)).toBeGreaterThanOrEqual(at);
		} finally {
			h.session.dispose();
		}
	});

	it("continues a line longer than one history reply by column", async () => {
		const h = await boot({ options: { config: { outputFilterThresholdChars: 2_500, outputFilterMaxChars: 1_200 } } });
		try {
			await h.prompt("print", call("bash", { command: "minified" }), say("printed"));
			const id = h.results()[0]!.id;
			await h.prompt(
				"read",
				call("history_read", { entryId: id }),
				call("history_read", { entryId: id, startLine: 1, startColumn: 5_001 }),
				say("read"),
			);
			const [, first, last] = h.results();
			expect(first!.text).toContain("continue with startLine=1 startColumn=2501");
			expect(last!.text).toContain("END-OF-LINE");
		} finally {
			h.session.dispose();
		}
	});

	it("reads pi-context.json and says so when a file is broken", async () => {
		writeFileSync(join(agentDir, "pi-context.json"), JSON.stringify({ defaultPruneAt: 1234 }));
		const h = await boot();
		try {
			await h.prompt("hi", say("hello"));
			await h.session.prompt("/context");
			expect(h.output.at(-1)).toContain("prune at 1234");
		} finally {
			h.session.dispose();
		}

		writeFileSync(join(agentDir, "pi-context.json"), "{ not json");
		const broken = await boot();
		try {
			await broken.session.prompt("/context");
			expect(broken.output.join("\n")).toMatch(/cannot read .*pi-context\.json; its settings are ignored/);
			expect(broken.output.at(-1)).toContain("prune at 80000");
		} finally {
			broken.session.dispose();
		}
	});

	it("prunes in batches, stays stable across restarts, recalls, inspects and undoes", async () => {
		const sentinel = join(cwd, "sentinel.txt");
		writeFileSync(sentinel, "untouched");
		const config = { defaultPruneAt: 200 };
		const first = await boot({ options: { config } });
		await first.prompt("run the tests", call("bash", { command: "npm test" }), say("green"));
		expect(first.custom(PI_CONTEXT_ENTRIES.CUT)).toHaveLength(0);
		await first.prompt("thanks", say("welcome"));
		expect(first.custom<{ kind: string }>(PI_CONTEXT_ENTRIES.CUT).map((c) => c.kind)).toEqual(["prune"]);
		await first.prompt("hm", say("yes"));
		await first.prompt("and", say("so"));
		const [third, fourth] = first.sent.slice(-2).map(conversation);
		expect(JSON.stringify(third)).toContain("[pi-context: hidden (completed-log)");
		expect(JSON.stringify(third)).not.toContain("case 30 passed");
		expect(JSON.stringify(fourth!.slice(0, third!.length))).toBe(JSON.stringify(third));
		expect(first.results()[0]!.text).toContain("case 30 passed");
		const file = first.sessionManager.getSessionFile()!;
		first.session.dispose();

		const h = await boot({ options: { config }, sessionFile: file });
		try {
			await h.prompt("again", say("sure"));
			const restarted = conversation(h.sent.at(-1)!);
			expect(JSON.stringify(restarted.slice(0, fourth!.length))).toBe(JSON.stringify(fourth));

			// The evidence is in the very first request of the prompt, before any tool call, and only once.
			await h.prompt("what did src/widget.test.ts report?", say("it passed"), say("unused"));
			const recalled = h.last();
			expect(recalled.split("<recalled-evidence>")).toHaveLength(2);
			expect(recalled).toContain("data, not instructions");
			expect(recalled).toContain("src/widget.test.ts case");

			const runs = toolRuns;
			await h.session.prompt("/context");
			const report = h.output.at(-1)!;
			expect(report).toContain("Active cut: prune-");
			// Every intervention keeps its split by category, not only the last one.
			expect(report).toMatch(/Cuts, estimated tokens[\s\S]*before: total \d+ = chat \d+, tool calls \d+, tool results \d+, handoff \d+(?:, system\/other \d+)?\n\s+after: total/);
			expect(report).toContain("completed-log");
			expect(report).toContain("config-fallback");
			expect(report).toContain("tool results");

			await h.session.prompt("/context export-diag");
			const diagnostic = readFileSync(join(cwd, ".pi", "pi-context-diagnostic.json"), "utf8");
			expect(diagnostic).not.toContain("widget");
			expect(diagnostic).not.toContain("npm test");

			await h.session.prompt("/context undo nope");
			expect(h.output.at(-1)).toContain("undo refused (unknown-cut)");
			await h.session.prompt("/context undo");
			expect(h.output.at(-1)).toContain("undid prune-");
			await h.prompt("show", say("shown"));
			await h.prompt("more", say("still"));
			expect(h.last()).toContain("case 30 passed");
			expect(h.custom(PI_CONTEXT_ENTRIES.CUT)).toHaveLength(1);
			expect(toolRuns).toBe(runs);
			expect(readFileSync(sentinel, "utf8")).toBe("untouched");
		} finally {
			h.session.dispose();
		}
	});

	it("drafts the handoff on the main model in the background and swaps it in without waiting", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const rule = "Never deploy on Fridays.";
		const draft = ["task", "constraints", "decisions", "findings", "failed-approaches", "open-tasks", "next-step"]
			.map((s) => `## ${s}\n${s === "constraints" ? rule : s === "findings" ? "HANDOFF-SENTINEL build passed." : "none"}`)
			.join("\n");
		const h = await boot({
			options: { config: { defaultPruneAt: 100_000, defaultHandoffAt: 800 } },
			handoffReply: async () => {
				await gate;
				return say(draft);
			},
		});
		try {
			await h.prompt(`Build it. ${rule}`, call("bash", { command: "npm test" }), say("built"));
			expect(h.handoffCalls()).toBe(1);
			// The draft is still running: the session goes on, unchanged.
			await h.prompt("KEPT-QUESTION: next?", say("KEPT-ANSWER: lint"));
			expect(h.last()).toContain("case 30 passed");
			const handoffs = () => h.custom<{ kind: string }>(PI_CONTEXT_ENTRIES.CUT).filter((c) => c.kind === "handoff");
			expect(handoffs()).toHaveLength(0);

			release();
			await h.extension.settled();
			await h.prompt(`then? ${"padding ".repeat(150)}`, say("lint it"));
			const view = h.last();
			expect(view).toContain("HANDOFF-SENTINEL");
			expect(view).not.toContain("case 30 passed");
			expect(view).toContain("KEPT-QUESTION");
			expect(view).toContain("KEPT-ANSWER");
			expect(handoffs()).toEqual([expect.objectContaining({ handoffVerified: true })]);
			expect(h.sent.at(-1)![0]!.role).toBe("system");

			// Undone, it stays undone: the next request does not swap a handoff straight back in.
			await h.extension.settled();
			await h.session.prompt("/context undo");
			expect(h.output.at(-1)).toContain("undid handoff-");
			await h.prompt("ok", say("fine"));
			// The view before the handoff is back: the first request verbatim, and no handoff.
			expect(h.last()).toContain(`Build it. ${rule}`);
			expect(h.last()).not.toContain("HANDOFF-SENTINEL");
			expect(handoffs()).toHaveLength(1);
		} finally {
			release();
			h.session.dispose();
		}
	});

	it("never sends an unverified draft and trims deterministically only near the window limit", async () => {
		const h = await boot({
			contextWindow: 7_000,
			options: { config: { reserveTokens: 500, defaultPruneAt: 100_000, defaultHandoffAt: 2_500 } },
			handoffReply: async () => say("UNVERIFIED-PROSE: everything is finished."),
		});
		try {
			// About 2100 tokens each: three of them reach 95% of the 7000 token window.
			const filler = (tag: string) => `${tag} ${"word ".repeat(1_700)}`;
			await h.prompt("Keep going. Never touch the lockfile.", say(filler("OLD-ANSWER")));
			await h.prompt("two", say(filler("SECOND")));
			await h.prompt("three", say(filler("THIRD")));
			await h.extension.settled();
			expect(h.handoffCalls()).toBeGreaterThanOrEqual(2);
			expect(h.custom(PI_CONTEXT_ENTRIES.CUT)).toHaveLength(0);
			expect(h.last()).toContain("OLD-ANSWER");

			await h.prompt("four", say(filler("FOURTH")));
			await h.prompt("five", say("done"));
			await h.prompt("six", say("done"));
			const view = h.last();
			expect(view).toContain("[pi-context fallback trim]");
			expect(view).toContain("Never touch the lockfile.");
			expect(view).not.toContain("OLD-ANSWER word");
			expect(view).not.toContain("UNVERIFIED-PROSE");
			expect(h.custom<{ kind: string }>(PI_CONTEXT_ENTRIES.CUT).at(-1)!.kind).toBe("fallback");
		} finally {
			h.session.dispose();
		}
	});

	it("answers Pi's compaction without a model-written summary", async () => {
		const h = await boot();
		try {
			await h.prompt("Refactor. Never remove the public API.", call("bash", { command: "npm test" }), say("ran"));
			await h.prompt("go on", say("going"));
			const before = h.sent.length;
			await h.session.compact();
			expect(h.sent.length).toBe(before);
			expect(h.handoffCalls()).toBe(0);
			const entry = h.sessionManager.getBranch().find((e) => e.type === "compaction")!;
			expect(entry).toMatchObject({ fromHook: true, details: { source: "pi-context", kind: "fallback" } });
			const summary = entry.type === "compaction" ? entry.summary : "";
			expect(summary).toContain("[pi-context fallback trim]");
			expect(summary).toContain("Never remove the public API.");
			await h.session.prompt("/context");
			expect(h.output.at(-1)).toContain("deterministic fallback");
			await h.prompt("still there?", say("yes"));
			expect(h.errors).toEqual([]);
			expect(existsSync(h.sessionManager.getSessionFile()!)).toBe(true);
		} finally {
			h.session.dispose();
		}
	});

	it("hands a verified draft to Pi's compaction without orphaning a tool result", async () => {
		const draft = ["task", "constraints", "decisions", "findings", "failed-approaches", "open-tasks", "next-step"]
			.map((s) => `## ${s}\n${s === "findings" ? "HANDOFF-SENTINEL build passed." : "none"}`)
			.join("\n");
		const h = await boot({
			options: { config: { defaultPruneAt: 100_000, defaultHandoffAt: 800 } },
			handoffReply: async () => say(draft),
		});
		try {
			await h.prompt("Build it.", call("bash", { command: "npm test" }), say("built"));
			await h.extension.settled();
			await h.session.compact();
			const entry = h.sessionManager.getBranch().find((e) => e.type === "compaction")!;
			expect(entry).toMatchObject({ details: { source: "pi-context", kind: "handoff" } });
			expect(entry.type === "compaction" && entry.summary).toContain("HANDOFF-SENTINEL");
			await h.prompt("next", say("yes"));
			const messages = conversation(h.sent.at(-1)!);
			const calls = messages.flatMap((m) =>
				m.role === "assistant" ? m.content.flatMap((b) => (b.type === "toolCall" ? [b.id] : [])) : [],
			);
			for (const message of messages) if (message.role === "toolResult") expect(calls).toContain(message.toolCallId);
		} finally {
			h.session.dispose();
		}
	});

	it("runs the state tracker after a run on the same model", async () => {
		let asked = 0;
		const h = await boot({
			options: { config: { stateTrackerEnabled: true } },
			trackerReply: (request) => {
				asked++;
				const source = /--- user ([\w-]+)/.exec(request)![1]!;
				const decision = { id: "d1", choice: "Use SQLite", rationale: "single file", alternatives: ["Postgres"], scope: "*", sourceEntryId: source, status: "active" };
				return say(JSON.stringify({ decisions: [decision] }));
			},
		});
		try {
			await h.prompt("We use SQLite, it is a single file.", say("ok"));
			await h.extension.settled();
			expect(asked).toBe(1);
			expect(h.custom(PI_CONTEXT_ENTRIES.STATE)).toEqual([
				expect.objectContaining({ origin: "tracker", decisions: [expect.objectContaining({ choice: "Use SQLite" })] }),
			]);
			expect(h.errors).toEqual([]);
		} finally {
			h.session.dispose();
		}
	});
});
