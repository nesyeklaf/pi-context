import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll as after, beforeAll as before, describe, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveConfig } from "../src/core/config.ts";
import { KEEP_WARM_KIND } from "../src/core/kinds.ts";
import { cacheTtlMs } from "../src/core/policy.ts";
import { HIDDEN_FORK_ENV, type ContextExtensionOptions } from "../src/pi/extension.ts";
import { KEEP_WARM_PING } from "../src/pi/keep-warm.ts";
import { type FauxContext, type FauxRegistration, piAi, piSdk, typebox } from "./support/pi.ts";
import { condenserAnswer, historianAnswer, probeText, textOf } from "./support/pi-scenario.ts";
import { treeOf } from "./support/tree.ts";

/*
 * A hidden fork in the real pi runtime: Zend copies a session file, starts pi on the copy with ZEND_HIDDEN_FORK=1
 * and sends one instruction. The copy must reach the model exactly as the source's last request did.
 */

const here = dirname(fileURLToPath(import.meta.url));
const INSTRUCTION = "Improve this draft prompt.";

type Session = Awaited<ReturnType<typeof piSdk.createAgentSession>>["session"];

interface Request {
	readonly items: readonly string[];
}

interface ForkOptions {
	readonly marked: boolean;
	readonly source?: string;
	readonly clock?: (ttl: number) => number;
	readonly signal?: (ttl: number) => number;
	readonly reserveTokens?: number;
	readonly overflow?: boolean;
}

interface ForkRun {
	readonly requests: Request[];
	readonly added: Record<string, string>;
	readonly entryTypes: string[];
	readonly compactions: number;
	readonly historian: number;
	readonly pings: number;
}

describe("sandy-context in a hidden fork", () => {
	let tempDir = "";
	let faux: FauxRegistration | undefined;
	let offset = 0;
	let phase: "source" | "fork" = "source";
	let step = 0;
	let historianCalls = 0;
	let pings = 0;
	let requests: Request[] = [];
	let sourceFile = "";
	let sourceLast: Request | undefined;
	let pingSourceFile = "";
	let pingSourceLast: Request | undefined;
	let overflowFirst = false;
	let reserveTokens: number | undefined;
	let model: ReturnType<FauxRegistration["getModel"]>;
	let savedHome: string | undefined;
	let savedStorage: string | undefined;
	const options: ContextExtensionOptions = {};

	function respond(context: FauxContext): unknown {
		const serialized = JSON.stringify(context.messages);
		if (serialized.includes("historian of a long-running")) {
			historianCalls++;
			return piAi.fauxAssistantMessage(historianAnswer(textOf(context.messages.at(-1)?.content)));
		}
		if (serialized.includes("You condense the oldest records")) {
			historianCalls++;
			return piAi.fauxAssistantMessage(condenserAnswer(textOf(context.messages.at(-1)?.content)));
		}
		requests.push({ items: context.messages.map((message) => JSON.stringify(message)) });
		const last = textOf(context.messages.at(-1)?.content);
		if (last.includes(KEEP_WARM_PING)) {
			pings++;
			return piAi.fauxAssistantMessage("ok");
		}
		if (phase === "fork") {
			if (overflowFirst && requests.length === 1) {
				return piAi.fauxAssistantMessage("", { stopReason: "error", errorMessage: "maximum context length exceeded" } as never);
			}
			return piAi.fauxAssistantMessage("Improved draft.");
		}
		step++;
		if (step <= 3) return piAi.fauxAssistantMessage([piAi.fauxToolCall("probe", { label: `p${step}-${requests.length}` })], { stopReason: "toolUse" });
		return piAi.fauxAssistantMessage("Finished.");
	}

	async function open(file: string): Promise<Session> {
		const modelRuntime = await piSdk.ModelRuntime.create({
			authPath: join(tempDir, "auth.json"),
			modelsPath: join(tempDir, "models.json"),
		});
		const loader = new piSdk.DefaultResourceLoader({
			cwd: tempDir,
			agentDir: tempDir,
			additionalExtensionPaths: [join(here, "fixtures", "extension-under-test.ts")],
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.registerProvider(model.provider, {
						baseUrl: model.baseUrl,
						apiKey: "faux-key",
						api: faux?.api ?? "",
						models: (faux?.models ?? []).map((registered) => ({
							id: registered.id,
							name: registered.name,
							api: registered.api,
							reasoning: registered.reasoning,
							input: registered.input,
							cost: registered.cost,
							contextWindow: registered.contextWindow,
							maxTokens: registered.maxTokens,
						})),
					});
					pi.registerTool({
						name: "probe",
						label: "Probe",
						description: "Return a fact about a module, with filler output.",
						parameters: typebox.Type.Object({ label: typebox.Type.String() }),
						async execute(_id, params) {
							return { content: [{ type: "text", text: probeText(params.label) }], details: undefined };
						},
					});
				},
			],
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const created = await piSdk.createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			modelRuntime,
			resourceLoader: loader,
			sessionManager: piSdk.SessionManager.open(file),
			settingsManager: piSdk.SettingsManager.inMemory({
				compaction: { keepRecentTokens: 2_000, ...(phase === "fork" && reserveTokens !== undefined ? { reserveTokens } : {}) },
			}),
			model: model as never,
		});
		await created.session.bindExtensions({});
		return created.session;
	}

	/** One instruction on a copy of a source session, the way Zend starts a hidden fork. */
	async function fork(name: string, run: ForkOptions): Promise<ForkRun> {
		const scope = join(tempDir, "hidden-forks", name);
		mkdirSync(scope, { recursive: true });
		const copy = join(scope, "session.jsonl");
		copyFileSync(run.source ?? sourceFile, copy);
		const sessionId = (JSON.parse(readFileSync(copy, "utf8").split("\n")[0] ?? "{}") as { id: string }).id;
		const agentDir = piSdk.getAgentDir();
		const before = treeOf(agentDir);
		const beforeHome = treeOf(process.env.HOME ?? "");
		const copied = readFileSync(copy, "utf8").split("\n").filter(Boolean).length;
		if (run.marked) process.env[HIDDEN_FORK_ENV] = "1";
		else delete process.env[HIDDEN_FORK_ENV];
		phase = "fork";
		overflowFirst = run.overflow === true;
		reserveTokens = run.reserveTokens;
		requests = [];
		historianCalls = 0;
		pings = 0;
		const session = await open(copy);
		try {
			const ttl = cacheTtlMs(resolveConfig(options.config), session.model as never, process.env.PI_CACHE_RETENTION === "long" ? "long" : "short");
			offset = run.clock?.(ttl) ?? 0;
			if (run.signal) {
				mkdirSync(join(agentDir, "sandy-context", "keep-warm"), { recursive: true });
				writeFileSync(join(agentDir, "sandy-context", "keep-warm", `${sessionId}.json`), JSON.stringify({ until: run.signal(ttl) }));
			}
			await session.prompt(INSTRUCTION);
			await new Promise((resolve) => setTimeout(resolve, 300));
		} finally {
			session.dispose();
			delete process.env[HIDDEN_FORK_ENV];
			phase = "source";
			offset = 0;
			overflowFirst = false;
			reserveTokens = undefined;
		}
		const after = treeOf(agentDir);
		const added: Record<string, string> = {};
		for (const [path, content] of Object.entries(after)) if (before[path] !== content && !path.includes("keep-warm")) added[path] = content;
		for (const [path, content] of Object.entries(treeOf(process.env.HOME ?? ""))) if (beforeHome[path] !== content) added[`HOME${path}`] = content;
		const entries = readFileSync(copy, "utf8")
			.split("\n")
			.filter(Boolean)
			.slice(copied)
			.map((line) => JSON.parse(line) as { type: string });
		return {
			requests: [...requests],
			added,
			entryTypes: entries.map((entry) => entry.type),
			compactions: entries.filter((entry) => entry.type === "compaction").length,
			historian: historianCalls,
			pings,
		};
	}

	const continues = (request: Request | undefined, previous: Request | undefined): boolean =>
		!!request && !!previous && previous.items.every((item, index) => request.items[index] === item);

	before(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "sandy-hidden-fork-"));
		savedHome = process.env.HOME;
		savedStorage = process.env.SANDY_THREAD_STORAGE;
		process.env.HOME = join(tempDir, "home");
		mkdirSync(process.env.HOME, { recursive: true });
		delete process.env.SANDY_THREAD_STORAGE;
		delete process.env[HIDDEN_FORK_ENV];
		const registration = piAi.registerFauxProvider({
			models: [{ id: "faux-fork", reasoning: false, contextWindow: 200_000, maxTokens: 4_096 }],
		});
		faux = registration;
		registration.setResponses(Array.from({ length: 4_000 }, () => respond));
		model = registration.getModel();
		Object.assign(options, {
			configFile: false,
			now: () => Date.now() + offset,
			keepWarm: { intervalMs: 20 },
			config: {
				watermarkTokens: 24_000,
				keepRecentTokens: 5_000,
				maskedTokens: 2_000,
				pinnedUserTokens: 1_000,
				summaryTokens: 600,
				coldCutMinTokens: 9_000,
				taskCutMinTokens: 9_000,
				historian: { chunkMinTokens: 3_000, chunkMaxTokens: 8_000, maxOutputTokens: 1_000 },
			},
		} satisfies ContextExtensionOptions);
		(globalThis as { __sandyContextTest?: ContextExtensionOptions }).__sandyContextTest = options;

		const sessions = join(tempDir, "sessions");
		const created = piSdk.SessionManager.create(tempDir, sessions);
		sourceFile = created.getSessionFile() ?? "";
		const session = await open(sourceFile);
		for (let prompt = 0; prompt < 14; prompt++) {
			step = 0;
			await session.prompt(`TASK work p${prompt}`);
			await new Promise((resolve) => setTimeout(resolve, 30));
		}
		sourceLast = requests.at(-1);
		session.dispose();

		pingSourceFile = join(tempDir, "ping-source.jsonl");
		copyFileSync(sourceFile, pingSourceFile);
		const parked = await open(pingSourceFile);
		await parked.sendCustomMessage({ customType: KEEP_WARM_KIND, content: KEEP_WARM_PING, display: false }, { triggerTurn: true });
		await new Promise((resolve) => setTimeout(resolve, 30));
		pingSourceLast = requests.at(-1);
		parked.dispose();
		pings = 0;
	});

	after(() => {
		faux?.unregister();
		delete (globalThis as { __sandyContextTest?: unknown }).__sandyContextTest;
		if (savedHome === undefined) delete process.env.HOME;
		else process.env.HOME = savedHome;
		if (savedStorage !== undefined) process.env.SANDY_THREAD_STORAGE = savedStorage;
		rmSync(join(piSdk.getAgentDir(), "sandy-context"), { recursive: true, force: true });
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	it("the source has been cut, summarized and has its stored state", () => {
		const lines = readFileSync(sourceFile, "utf8").split("\n").filter(Boolean);
		assert.ok(lines.some((line) => line.includes('"type":"compaction"')), "source cut");
		assert.ok(historianCalls > 0, "source summarized");
		assert.ok(sourceLast, "source request recorded");
		assert.ok(existsSync(piSdk.getAgentDir()));
	});

	const cold = (ttl: number) => ttl + 60_000;

	it("without the marker, a cold cache before the instruction cuts: the prefix breaks (control)", async () => {
		const run = await fork("control-cold", { marked: false, clock: cold });
		assert.ok(run.compactions > 0, `entries: ${run.entryTypes.join(", ")}`);
		assert.equal(continues(run.requests[0], sourceLast), false);
	});

	it("with the marker, the same cold cache does not cut: the request continues the source's last request", async () => {
		const run = await fork("marked-cold", { marked: true, clock: cold });
		assert.equal(run.compactions, 0, `entries: ${run.entryTypes.join(", ")}`);
		assert.equal(run.requests.length, 1);
		assert.ok(continues(run.requests[0], sourceLast), "the fork's request starts with the source's last request");
	});

	it("with the marker, the session copy gets only the instruction and its answer", async () => {
		const run = await fork("marked-entries", { marked: true, clock: cold });
		assert.deepEqual(run.entryTypes, ["message", "message"]);
	});

	it("with the marker, nothing is written outside the fork's scope, and there is no historian call and no ping", async () => {
		const run = await fork("marked-writes", { marked: true, clock: cold });
		assert.deepEqual(Object.keys(run.added), []);
		assert.equal(run.historian, 0);
		assert.equal(run.pings, 0);
	});

	it("without the marker, Pi's threshold compaction becomes a cut and breaks the prefix (control)", async () => {
		const run = await fork("control-threshold", { marked: false, reserveTokens: 199_999 });
		assert.ok(run.compactions > 0, `entries: ${run.entryTypes.join(", ")}`);
		assert.equal(continues(run.requests[0], sourceLast), false);
	});

	it("with the marker, Pi's threshold compaction is cancelled: one request that continues the source's", async () => {
		const run = await fork("marked-threshold", { marked: true, reserveTokens: 199_999 });
		assert.deepEqual(run.entryTypes, ["message", "message"]);
		assert.equal(run.requests.length, 1);
		assert.ok(continues(run.requests[0], sourceLast));
	});

	it("without the marker, an overflow answer makes a cut (control)", async () => {
		const run = await fork("control-overflow", { marked: false, overflow: true });
		assert.ok(run.compactions > 0, `entries: ${run.entryTypes.join(", ")}`);
	});

	it("with the marker, an overflow answer makes no cut", async () => {
		const run = await fork("marked-overflow", { marked: true, overflow: true });
		assert.equal(run.compactions, 0, `entries: ${run.entryTypes.join(", ")}`);
		assert.equal(run.historian, 0);
	});

	it("with the marker, a keep-warm ping that ended the source stays in the request", async () => {
		assert.ok(pingSourceLast?.items.some((item) => item.includes(KEEP_WARM_PING)), "the source's last request carried the ping");
		const run = await fork("marked-ping-last", { marked: true, source: pingSourceFile, clock: cold });
		assert.equal(run.requests.length, 1);
		assert.ok(continues(run.requests[0], pingSourceLast), "the fork's request starts with the source's last request, ping included");
	});

	const dueSoon = { clock: (ttl: number) => ttl - 30_000, signal: (ttl: number) => Date.now() + ttl + 20_000 };

	it("without the marker, a waiting session with a keep-warm signal is pinged (control)", async () => {
		const run = await fork("control-ping", { marked: false, ...dueSoon });
		assert.ok(run.pings >= 1, `pings: ${run.pings}`);
	});

	it("with the marker, the same waiting session is not pinged", async () => {
		const run = await fork("marked-ping-due", { marked: true, ...dueSoon });
		assert.equal(run.pings, 0);
		assert.equal(run.requests.length, 1);
		assert.deepEqual(run.entryTypes, ["message", "message"]);
	});
});
