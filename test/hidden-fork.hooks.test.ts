import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CUT_REQUEST_CHANNEL, KEEP_WARM_KIND } from "../src/core/kinds.ts";
import { createContextExtension, HIDDEN_FORK_ENV } from "../src/pi/extension.ts";
import { KEEP_WARM_PING } from "../src/pi/keep-warm.ts";
import { piSdk } from "./support/pi.ts";
import { treeOf } from "./support/tree.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

interface Recorded {
	readonly handlers: Map<string, Handler[]>;
	readonly calls: { appendEntry: number; sendMessage: number; compact: number; summarize: number };
	readonly emit: (channel: string, data: unknown) => void;
	readonly fire: (name: string, event: unknown) => Promise<unknown[]>;
	readonly ctx: unknown;
}

function load(sessionFile: string, hiddenFork: boolean, branch: unknown[] = []): Recorded {
	const handlers = new Map<string, Handler[]>();
	const channels = new Map<string, ((data: unknown) => void)[]>();
	const calls = { appendEntry: 0, sendMessage: 0, compact: 0, summarize: 0 };
	const pi = {
		on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
		events: {
			on: (channel: string, handler: (data: unknown) => void) =>
				channels.set(channel, [...(channels.get(channel) ?? []), handler]),
			emit: () => {},
		},
		appendEntry: () => calls.appendEntry++,
		sendMessage: () => calls.sendMessage++,
		registerTool: () => {},
		registerCommand: () => {},
	};
	const ctx = {
		hasUI: false,
		model: { provider: "faux", id: "m", contextWindow: 200_000 },
		isIdle: () => true,
		hasPendingMessages: () => false,
		getContextUsage: () => ({ tokens: 150_000 }),
		compact: () => calls.compact++,
		sessionManager: { getBranch: () => branch, getSessionId: () => "source-session", getSessionFile: () => sessionFile },
	};
	if (hiddenFork) process.env[HIDDEN_FORK_ENV] = "1";
	else delete process.env[HIDDEN_FORK_ENV];
	createContextExtension({
		configFile: false,
		keepWarm: { intervalMs: 10 },
		summarize: async () => {
			calls.summarize++;
			throw new Error("no model call expected");
		},
	})(pi as unknown as ExtensionAPI);
	return {
		handlers,
		calls,
		ctx,
		emit: (channel, data) => channels.get(channel)?.forEach((handler) => handler(data)),
		fire: async (name, event) => Promise.all((handlers.get(name) ?? []).map(async (handler) => handler(event, ctx))),
	};
}

const payload = { model: "m", system: "head", messages: [{ role: "user", content: "hello" }] };
const answer = { role: "assistant", stopReason: "stop", usage: { input: 10, cacheRead: 40_000, cacheWrite: 0, output: 5 } };

async function cycle(hooks: Recorded): Promise<void> {
	await hooks.fire("session_start", { reason: "startup" });
	await hooks.fire("agent_start", {});
	await hooks.fire("before_provider_request", { payload });
	await hooks.fire("tool_result", { toolName: "read", input: {}, content: [{ type: "text", text: "x" }] });
	await hooks.fire("message_end", { message: answer });
	await hooks.fire("turn_end", { outcome: "completed", entries: [], context: { llmMessages: [] } });
	hooks.emit(CUT_REQUEST_CHANNEL, { reason: "task done" });
	await hooks.fire("input", { text: "next", streamingBehavior: undefined });
	await new Promise((resolve) => setTimeout(resolve, 60));
	await hooks.fire("session_shutdown", {});
}

describe("hidden fork: hooks of a throwaway session copy", () => {
	const dirs: string[] = [];
	afterEach(() => {
		delete process.env[HIDDEN_FORK_ENV];
		rmSync(join(piSdk.getAgentDir(), "sandy-context"), { recursive: true, force: true });
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	const temp = () => {
		const dir = mkdtempSync(join(tmpdir(), "sandy-hidden-fork-"));
		dirs.push(dir);
		return dir;
	};

	it("writes nothing and calls no model in a full hook cycle", async () => {
		const agentDir = piSdk.getAgentDir();
		const before = treeOf(agentDir);
		const hooks = load(join(temp(), "session.jsonl"), true);
		await cycle(hooks);
		assert.deepEqual(treeOf(agentDir), before, "agent directory changed");
		assert.deepEqual(hooks.calls, { appendEntry: 0, sendMessage: 0, compact: 0, summarize: 0 });
	});

	it("the same cycle without the marker writes the ledger and the shape snapshot", async () => {
		const agentDir = piSdk.getAgentDir();
		const before = treeOf(agentDir);
		const hooks = load(join(temp(), "session.jsonl"), false);
		await cycle(hooks);
		const added = Object.keys(treeOf(agentDir)).filter((path) => !(path in before));
		assert.ok(added.some((path) => path.endsWith("ledger.jsonl")), added.join(", "));
		assert.ok(added.some((path) => path.includes("shapes")), added.join(", "));
		assert.ok(hooks.calls.appendEntry > 0, "the finished-task request is kept in the log");
	});

	it("hands Pi the same messages as the source, whatever state the source stored", async () => {
		const sourceFile = join(temp(), "source.jsonl");
		const source = load(sourceFile, false);
		await cycle(source);
		const stored = treeOf(piSdk.getAgentDir());
		const messages = [
			{ role: "user", content: "a" },
			{ role: "custom", customType: KEEP_WARM_KIND, content: KEEP_WARM_PING },
			{ role: "assistant", content: "ok" },
			{ role: "user", content: "b" },
		];
		const [fromSource] = await source.fire("context", { messages });
		const fork = load(join(temp(), "hidden-forks", "copy.jsonl"), true);
		await fork.fire("session_start", { reason: "startup" });
		const [fromFork] = await fork.fire("context", { messages });
		assert.deepEqual(fromFork, fromSource);
		assert.deepEqual((fromFork as { messages: unknown[] }).messages, [messages[0], messages[3]]);
		assert.deepEqual(treeOf(piSdk.getAgentDir()), stored, "the stored state is only read");
	});

	it("cancels every compaction Pi starts on its own, and plans cuts without the marker", async () => {
		const fork = load(join(temp(), "session.jsonl"), true);
		const normal = load(join(temp(), "session.jsonl"), false);
		for (const reason of ["threshold", "overflow", "manual"]) {
			const event = { reason, branchEntries: [], preparation: { tokensBefore: 1 }, willRetry: false };
			assert.deepEqual(await fork.fire("session_before_compact", event), [{ cancel: true }], reason);
			assert.deepEqual(await normal.fire("session_before_compact", event), [undefined], reason);
		}
	});

	const entry = (type: string, timestamp: number, extra: Record<string, unknown>) => ({
		type,
		id: String(timestamp),
		timestamp: new Date(timestamp).toISOString(),
		...extra,
	});
	const user = (timestamp: number) => ({ role: "user", content: "u", timestamp });
	const ping = (timestamp: number) => ({ role: "custom", customType: KEEP_WARM_KIND, content: KEEP_WARM_PING, timestamp });
	const reply = (timestamp: number) => ({ role: "assistant", content: "ok", timestamp });
	const pingEntry = (timestamp: number) => entry("custom_message", timestamp, { customType: KEEP_WARM_KIND, content: KEEP_WARM_PING });
	const replyEntry = (timestamp: number) => entry("message", timestamp, { message: reply(timestamp) });
	const userEntry = (timestamp: number) => entry("message", timestamp, { message: user(timestamp) });

	it("keeps the ping that ended the source in the fork's request, and drops the ones the source dropped", async () => {
		const branch = [userEntry(1), pingEntry(2), replyEntry(3), userEntry(4), pingEntry(5), replyEntry(6)];
		const instruction = user(7);
		const messages = [user(1), ping(2), reply(3), user(4), ping(5), reply(6), instruction];
		const fork = load(join(temp(), "session.jsonl"), true, branch);
		await fork.fire("session_start", { reason: "startup" });
		const [result] = await fork.fire("context", { messages });
		assert.deepEqual((result as { messages: unknown[] }).messages, [user(1), user(4), ping(5), reply(6), instruction]);
		const normal = load(join(temp(), "session.jsonl"), false, branch);
		await normal.fire("session_start", { reason: "startup" });
		const [stripped] = await normal.fire("context", { messages });
		assert.deepEqual((stripped as { messages: unknown[] }).messages, [user(1), user(4), instruction]);
	});

	it("keeps no ping in the fork when the source went on after it", async () => {
		const branch = [userEntry(1), pingEntry(2), replyEntry(3), userEntry(4), replyEntry(5)];
		const messages = [user(1), ping(2), reply(3), user(4), reply(5), user(6)];
		const fork = load(join(temp(), "session.jsonl"), true, branch);
		await fork.fire("session_start", { reason: "startup" });
		const [result] = await fork.fire("context", { messages });
		assert.deepEqual((result as { messages: unknown[] }).messages, [user(1), user(4), reply(5), user(6)]);
	});
});
