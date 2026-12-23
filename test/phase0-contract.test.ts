import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	estimateTokens,
	type ExtensionAPI,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	VERSION,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import piContextExtension from "../index.ts";
import {
	CHARS_PER_TOKEN,
	ESTIMATED_IMAGE_CHARS,
	PI_CONTEXT_COMMAND,
	PI_CONTEXT_ENTRIES,
	PI_CONTEXT_SCHEMA_VERSION,
	PI_CONTEXT_TOOLS,
} from "../src/types.ts";

let tempDir: string | undefined;

afterEach(() => {
	vi.unstubAllEnvs();
	if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

describe("src/types.ts constants", () => {
	it("names the persisted entries, tools and command", () => {
		expect(PI_CONTEXT_ENTRIES).toEqual({
			CUT: "pi-context:cut",
			CHAPTER: "pi-context:chapter",
			NOTEBOOK: "pi-context:notebook",
			UNDO: "pi-context:undo",
		});
		expect(Object.values(PI_CONTEXT_TOOLS)).toEqual(["history_search", "history_read", "notebook"]);
		expect(PI_CONTEXT_COMMAND).toBe("context");
		expect(PI_CONTEXT_SCHEMA_VERSION).toBe(2);
	});

	it("estimates tokens like Pi 1.10", () => {
		expect(estimateTokens({ role: "user", content: "x".repeat(9), timestamp: 0 })).toBe(Math.ceil(9 / CHARS_PER_TOKEN));
		expect(
			estimateTokens({ role: "user", content: [{ type: "image", data: "", mimeType: "image/png" }], timestamp: 0 }),
		).toBe(ESTIMATED_IMAGE_CHARS / CHARS_PER_TOKEN);
	});
});

describe("Pi 1.10 contract", () => {
	it("reports nested calls and lets context_with_system replace the model view only", async () => {
		expect(VERSION).toBe("1.10.0");
		tempDir = mkdtempSync(join(tmpdir(), "pi-context-"));
		vi.stubEnv("PI_CODING_AGENT_DIR", tempDir);

		const nestedResults: { toolCallId: string; parentToolCallId: string | undefined; content: unknown }[] = [];
		const views: object[][] = [];
		const probe = (pi: ExtensionAPI): void => {
			pi.registerTool({
				name: "inner",
				label: "inner",
				description: "inner",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "UNPRINTED-INNER-OUTPUT" }], details: {} }),
			});
			pi.registerTool({
				name: "outer",
				label: "outer",
				description: "outer",
				parameters: Type.Object({}),
				execute: async (_id, _params, _signal, _onUpdate, ctx) => {
					await ctx.executeTool("inner", {});
					return { content: [{ type: "text", text: "OUTER-OUTPUT" }], details: {} };
				},
			});
			pi.on("tool_result", (event) => {
				if (event.toolName === "inner") {
					const { toolCallId, parentToolCallId, content } = event;
					nestedResults.push({ toolCallId, parentToolCallId, content });
				}
			});
			pi.on("context_with_system", (event) => {
				views.push(event.messages);
				return {
					messages: event.messages.map((message) =>
						message.role === "toolResult"
							? { ...message, content: [{ type: "text" as const, text: "PRUNED-STUB" }] }
							: message,
					),
				};
			});
		};

		const sent: TranscriptContext[] = [];
		const faux = fauxProvider();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("outer", {}, { id: "call-outer" }), { stopReason: "toolUse" }),
			(context) => {
				sent.push(context);
				return fauxAssistantMessage("done");
			},
		]);
		const modelRuntime = await ModelRuntime.create({ authPath: join(tempDir, "auth.json"), modelsPath: null });
		modelRuntime.registerNativeProvider(faux.provider);
		const settingsManager = SettingsManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir: tempDir,
			settingsManager,
			extensionFactories: [piContextExtension, probe],
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await resourceLoader.reload();
		const sessionManager = SessionManager.inMemory(tempDir);
		const { session, extensionsResult } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			model: faux.getModel(),
			modelRuntime,
			resourceLoader,
			sessionManager,
			settingsManager,
			tools: ["outer", "inner"],
		});
		try {
			expect(extensionsResult.errors).toEqual([]);
			await session.bindExtensions({});
			await session.prompt("go");
		} finally {
			session.dispose();
		}

		expect(nestedResults).toEqual([
			{
				toolCallId: "call-outer/1",
				parentToolCallId: "call-outer",
				content: [{ type: "text", text: "UNPRINTED-INNER-OUTPUT" }],
			},
		]);

		// The raw log keeps the original result and records the nested call without its output.
		const logged = sessionManager
			.getBranch()
			.flatMap((entry) => (entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []));
		expect(logged).toHaveLength(1);
		expect(logged[0]?.content).toEqual([{ type: "text", text: "OUTER-OUTPUT" }]);
		expect(logged[0]?.nestedCalls).toMatchObject({ complete: true, calls: [{ name: "inner", status: "ok" }] });
		expect(JSON.stringify(logged)).not.toContain("UNPRINTED-INNER-OUTPUT");

		// The hook sees system messages and no session entry ids, and its result is what the provider receives.
		const last = views.at(-1) ?? [];
		expect(last.some((message) => "role" in message && message.role === "system")).toBe(true);
		expect(last.every((message) => !("id" in message))).toBe(true);
		const payload = JSON.stringify(sent[0]);
		expect(payload).toContain("PRUNED-STUB");
		expect(payload).not.toContain("OUTER-OUTPUT");
		expect(payload).not.toContain("UNPRINTED-INNER-OUTPUT");
	});
});
