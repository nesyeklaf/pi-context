/** Pi 1.10 wiring: maps the branch to log entries, applies the policy before each request and renders the view. */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ContextWithSystemEvent, ExtensionContext, ExtensionFactory, SessionEntry } from "@earendil-works/pi-coding-agent";
import { convertToLlm, getAgentDir, sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { BackgroundHistorian, buildHandoffCut, type ChunkInput, type StreamSimple } from "./historian.ts";
import * as policy from "./policy.ts";
import { buildPruneCut, entryTokens, findTailStart, planToolPrune, projectEntries } from "./prune.ts";
import { collectFileActivity, extractNestedCalls } from "./read.ts";
import { applyNotebookAction, foldNotebook, formatSearchResult, historyRead, historySearch } from "./tools.ts";
import type { ChapterCard, ContextConfig, CutRecord, HandoffCut, LogEntry, NotebookRecord } from "./types.ts";
import type { TokenCalibration, ToolCallRef, UndoRecord } from "./types.ts";
import { PI_CONTEXT_COMMAND, PI_CONTEXT_ENTRIES, PI_CONTEXT_SCHEMA_VERSION, PI_CONTEXT_TOOLS } from "./types.ts";

export interface PiContextOptions {
	/** Wins over `<agent dir>/pi-context.json`. */
	readonly config?: policy.ContextConfigInput;
	/** Replaces the model registry for historian calls. */
	readonly streamSimple?: StreamSimple;
	readonly now?: () => number;
	/** Where `/context` and warnings go. Defaults to the UI, or the console without one. */
	readonly output?: (text: string, level: "info" | "warning") => void;
	/** Also gets the errors behind warnings. A failed hook leaves Pi's own context in place. */
	readonly onError?: (error: unknown) => void;
}

type AgentMessage = ContextWithSystemEvent["messages"][number];
type Model = NonNullable<ExtensionContext["model"]>;
type View = ReturnType<typeof project>;

const isTemporary = (ctx: ExtensionContext): boolean =>
	/[\\/]t3-pi-(?:suggestion|compaction)-/i.test(ctx.sessionManager.getSessionFile() ?? "");
const modelKeyOf = (model: Model): string => `${model.provider}/${model.id}`;
const textContent = (text: string) => [{ type: "text" as const, text }];

/** `calls` collects the tool calls seen so far: a result does not record its own arguments. */
function toLogEntry(entry: SessionEntry, message: AgentMessage | undefined, calls: Map<string, ToolCallRef>): LogEntry {
	const base = { id: entry.id, parentId: entry.parentId, timestamp: Date.parse(entry.timestamp) || 0 };
	const llm = message && convertToLlm([message])[0];
	// Metadata can sit between a tool call and its result, so it must not count as part of the conversation.
	if (!message || !llm) return { ...base, kind: "custom", text: "" };
	const blocks = typeof llm.content === "string" ? textContent(llm.content) : llm.content;
	const text = blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	const shared = { ...base, text, imageCount: blocks.filter(({ type }) => type === "image").length };
	if (llm.role === "assistant") {
		const toolCalls = llm.content.flatMap((block) =>
			block.type === "toolCall" ? [{ toolCallId: block.id, toolName: block.name, args: block.arguments }] : []);
		for (const call of toolCalls) calls.set(call.toolCallId, call);
		return { ...shared, kind: "assistant", toolCalls };
	}
	if (llm.role === "toolResult") {
		const { toolCallId, toolName, isError } = llm;
		const call = { toolCallId, toolName, args: calls.get(toolCallId)?.args ?? {} };
		return { ...shared, ...call, kind: "tool-result", isError, nestedCalls: extractNestedCalls(llm) };
	}
	if (message.role === "system" || message.role === "user") return { ...shared, kind: message.role };
	// A Pi compaction summary repeats entries that are still in the log. Search and historian use those instead.
	return { ...shared, kind: message.role === "compactionSummary" ? "custom" : "other" };
}

/** Without `sent` the entries hold the raw log, otherwise what Pi would send for them. */
export function readBranch(ctx: Pick<ExtensionContext, "sessionManager">, sent?: ReadonlyMap<string, AgentMessage>) {
	const branch = ctx.sessionManager.getBranch();
	const calls = new Map<string, ToolCallRef>();
	const records = <T extends { readonly version: number }>(type: keyof typeof PI_CONTEXT_ENTRIES): T[] =>
		branch
			.flatMap((e) => (e.type === "custom" && e.customType === PI_CONTEXT_ENTRIES[type] ? [e.data as T] : []))
			.filter((data) => data?.version === PI_CONTEXT_SCHEMA_VERSION);
	return {
		entries: branch.map((e) => toLogEntry(e, sent?.get(e.id) ?? sessionEntryToContextMessages(e).at(-1), calls)),
		cuts: records<CutRecord>("CUT"),
		undone: new Set(records<UndoRecord>("UNDO").map(({ undoneCutId }) => undoneCutId)),
		chapters: records<ChapterCard>("CHAPTER"),
		notebook: foldNotebook(records<NotebookRecord>("NOTEBOOK")),
	};
}

/** `sent` lacks entries behind a Pi compaction or a context edit. `overheadChars` includes the tool schemas. */
function loadScope(ctx: ExtensionContext, model: Model, config: ContextConfig, cacheCold: boolean, cal = policy.createCalibration()) {
	const { entries, messages } = ctx.sessionManager.buildSessionProjection();
	const sent = new Map<string, AgentMessage>();
	for (const { sourceEntry, messages: own } of entries)
		for (const message of own.slice(-1)) if (message.role !== "system") sent.set(sourceEntry.id, message);
	const overheadChars = JSON.stringify(messages.filter(({ role }) => role === "system")).length;
	const maxContext = policy.resolveMaxContext(config, model.provider, model.contextWindow);
	return { ...readBranch(ctx, sent), sent, overheadChars, maxContext, model, config, cal, cacheCold, cwd: ctx.cwd };
}

/** `raw` and `shown` hold the entries after the handoff, as logged and as the model sees them, at the same index. */
function project(scope: ReturnType<typeof loadScope>) {
	const { entries, cuts, undone, sent, overheadChars, config, cal, cwd } = scope;
	const active = cuts.filter(({ id }) => !undone.has(id));
	const handoff = active.findLast((cut) => cut.kind === "handoff");
	const start = Math.max(0, entries.findIndex(({ id }) => id === handoff?.firstKeptEntryId));
	const raw = entries.slice(start).filter(({ id }) => sent.has(id));
	const pruned = active.flatMap((cut) => (cut.kind === "prune" ? cut.pruned : []));
	const shown = projectEntries(raw, pruned, config, cwd);
	const sum = (...kinds: LogEntry["kind"][]): number =>
		shown.reduce((total, entry) => total + (kinds.includes(entry.kind) ? entryTokens(entry, cal) : 0), 0);
	const system = policy.estimateTokens(overheadChars, cal);
	const other = policy.estimateTokens(handoff?.handoffText.length ?? 0, cal) + sum("other", "custom");
	const parts = { system, user: sum("user"), assistant: sum("assistant"), toolResults: sum("tool-result"), other };
	const total = Object.values(parts).reduce((a, b) => a + b);
	return { ...scope, handoff, pruned, raw, shown, tokens: { ...parts, total } };
}

/** What the view needs next: a cut to apply, a chapter to write, or nothing. */
function nextStep(view: View, timestamp: number): { cut?: CutRecord | undefined; chunk?: ChunkInput } {
	const { entries, shown, config, cal, maxContext, cacheCold, tokens: { total, system } } = view;
	const over = (ratio: number): boolean => total >= ratio * maxContext;
	// An undone cut would otherwise come back with the next request.
	const isHeld = view.cuts.some((cut) => view.undone.has(cut.id) && total < cut.tokensBefore * 1.1);
	if (isHeld && !over(config.fallbackCutRatio)) return {};
	const canPrune = over(config.warmPruneRatio) || (cacheCold && total >= config.coldPruneMinTokens);
	const plan = canPrune ? planToolPrune({ ...view, entries: view.raw, alreadyPruned: view.pruned }) : undefined;
	const canSwap = over(config.historianSwapRatio);
	const tailId = shown[Math.min(findTailStart(shown, config, cal), shown.length - 1)]?.id;
	const tail = entries.slice(entries.findIndex(({ id }) => id === tailId));
	const chunk: ChunkInput = { ...view, protectedTailIds: new Set(tail.map(({ id }) => id)), flush: canSwap };
	const handoff = (trigger: HandoffCut["trigger"]): HandoffCut | undefined => {
		const fileLists = collectFileActivity(entries, view.cwd);
		const carried = { notebook: view.notebook.content, fileLists, tokensBefore: total, overheadTokens: system };
		return buildHandoffCut({ ...chunk, ...carried, trigger, previousFirstKeptEntryId: view.handoff?.firstKeptEntryId });
	};
	const swap = canSwap ? handoff("swap-handoff") : undefined;
	const gate = { visibleTokens: total, prunableSavings: plan?.totalSavingsTokens ?? 0, maxContext, cacheCold, config };
	const { action } = policy.decideAction({ ...gate, historianReady: swap !== undefined });
	const prune = { id: randomUUID(), timestamp, snapshotEntryId: entries.at(-1)?.id ?? "", tokensBefore: total };
	if (plan && (action === "cold-prune" || action === "warm-prune"))
		return { cut: buildPruneCut({ ...prune, trigger: action, plan }) };
	if (action === "swap-handoff" || action === "fallback-cut") return { cut: swap ?? handoff("fallback-cut") };
	return action === "prepare-historian" ? { chunk } : {};
}

/** Hook messages carry no entry ids, so they are matched to the branch by role, time and call id. */
function render(messages: readonly AgentMessage[], { sent, raw, shown, handoff }: View): AgentMessage[] {
	const keyOf = (m: AgentMessage) => `${m.role} ${m.timestamp} ${m.role === "toolResult" ? m.toolCallId : ""}`;
	const ids = new Map<string, string[]>();
	for (const [id, message] of sent) ids.set(keyOf(message), [...(ids.get(keyOf(message)) ?? []), id]);
	const visible = new Map(shown.map((entry, i) => [entry.id, { ...entry, changed: entry.text !== raw[i]?.text }]));
	const out = messages.flatMap((message): AgentMessage[] => {
		const id = message.role === "system" ? undefined : ids.get(keyOf(message))?.shift();
		const entry = visible.get(id ?? "");
		if (id === undefined || (entry && (message.role !== "toolResult" || !entry.changed))) return [message];
		if (!entry || message.role !== "toolResult") return [];
		const images = entry.imageCount ? message.content.filter(({ type }) => type === "image") : [];
		return [{ ...message, content: [...textContent(entry.text), ...images] }];
	});
	if (!handoff) return out;
	// System messages stay in front: Pi reads the prompt and the tool declarations from them.
	const at = out.findIndex(({ role }) => role !== "system");
	const block = { role: "user" as const, content: textContent(handoff.handoffText), timestamp: handoff.timestamp };
	return out.toSpliced(at < 0 ? out.length : at, 0, block);
}

function formatReport({ model, config, cal, cuts, undone, chapters, notebook, ...view }: View): string {
	const { total, ...parts } = view.tokens;
	const visible = new Set(view.raw.map(({ id }) => id));
	for (const { entryId } of view.pruned) visible.delete(entryId);
	const hidden = view.entries.filter(({ id, kind }) => kind !== "system" && kind !== "custom" && !visible.has(id));
	const ceiling = policy.resolveMaxContext(config, model.provider, Number.POSITIVE_INFINITY);
	return [
		`pi-context, ${modelKeyOf(model)}: ~${total} of ${view.maxContext} tokens visible (provider ceiling ${ceiling})`,
		`Tokens: ${Object.entries(parts).map(([name, tokens]) => `${name} ${tokens}`).join(", ")}`,
		`Calibration: ${cal.tokensPerChar.toFixed(3)} tokens per character, ${cal.samples} samples`,
		`Notebook: ${notebook.bytes} of ${config.notebookMaxBytes} bytes. Chapters: ${chapters.length}. Cuts: ${cuts.length}`,
		...cuts.map(({ id, trigger, tokensBefore, tokensAfter }) =>
			`  ${id} ${trigger}: ${tokensBefore} to ${tokensAfter} tokens${undone.has(id) ? ", undone" : ""}`),
		`Hidden entries: ${hidden.length}, newest first: ${hidden.slice(-50).reverse().map(({ id }) => id).join(" ")}`,
	].join("\n");
}

export function createPiContextExtension({ now = Date.now, ...options }: PiContextOptions = {}): ExtensionFactory {
	return (pi) => {
		const { PI_EPHEMERAL_SESSION, ZEND_HIDDEN_FORK, T3_PI_CACHE_SESSION_ID } = process.env;
		if (PI_EPHEMERAL_SESSION === "1" || ZEND_HIDDEN_FORK === "1" || T3_PI_CACHE_SESSION_ID) return;
		const historian = new BackgroundHistorian();
		const calibrations = new Map<string, TokenCalibration>();
		let config = policy.resolveConfig(options.config);
		let lastRequest: Pick<policy.CacheState, "lastRequestAt" | "lastModelKey"> = {};
		let requested: View | undefined;
		const say = (ctx: ExtensionContext, text: string, level: "info" | "warning" = "info"): void => {
			if (options.output) options.output(text, level);
			else if (ctx.hasUI) ctx.ui.notify(text, level);
			else console[level === "info" ? "log" : "warn"](text);
		};
		const warn = (ctx: ExtensionContext, error: unknown): void => {
			options.onError?.(error);
			say(ctx, `pi-context: ${error instanceof Error ? error.message : String(error)}`, "warning");
		};
		/** A T3 session path is known only after the tools were registered, so they stay and refuse to write. */
		const append = (ctx: ExtensionContext, type: keyof typeof PI_CONTEXT_ENTRIES, data: object): void => {
			if (isTemporary(ctx)) throw new Error("pi-context does not write to temporary sessions");
			pi.appendEntry(PI_CONTEXT_ENTRIES[type], data);
		};
		const hook = <E, R>(run: (event: E, ctx: ExtensionContext) => R) => (event: E, ctx: ExtensionContext): R | undefined => {
			try {
				return isTemporary(ctx) ? undefined : run(event, ctx);
			} catch (error) {
				return void warn(ctx, error);
			}
		};
		const load = (ctx: ExtensionContext, model: Model): View => {
			const currentModelKey = modelKeyOf(model);
			const cacheTtlMs = policy.resolveCacheTtlMs(config, model.provider);
			const cacheCold = policy.isCacheCold({ now: now(), ...lastRequest, currentModelKey, cacheTtlMs });
			return project(loadScope(ctx, model, config, cacheCold, calibrations.get(currentModelKey)));
		};
		/** Starts the historian when it is due. Cuts change the prompt, so only the request hook applies them. */
		const advance = (ctx: ExtensionContext, applyCuts: boolean): View | undefined => {
			const sessionModel = ctx.model;
			if (!sessionModel || (historian.inFlight && !applyCuts)) return undefined;
			for (let view = load(ctx, sessionModel); ; ) {
				const { cut, chunk } = nextStep(view, now());
				if (chunk)
					historian.startIfIdle({
						...chunk,
						sessionModel,
						availableModels: ctx.modelRegistry.getAvailable(),
						streamSimple: options.streamSimple ?? ((...call) => ctx.modelRegistry.streamSimple(...call)),
						onChapter: (card) => {
							append(ctx, "CHAPTER", card);
							// The next chapter follows at once, so that they cover the archive before the swap.
							advance(ctx, false);
						},
						onError: (error) => warn(ctx, error),
					});
				const next = applyCuts && cut ? project({ ...view, cuts: [...view.cuts, cut] }) : undefined;
				// A cut that does not shrink the view would only break the cache.
				if (!cut || !next || next.tokens.total >= view.tokens.total) return view;
				append(ctx, "CUT", cut);
				view = next;
			}
		};
		pi.on("session_start", hook((_event, ctx) => {
			historian.abort();
			lastRequest = {};
			const file = join(getAgentDir(), "pi-context.json");
			try {
				config = policy.resolveConfig(JSON.parse(readFileSync(file, "utf8")), options.config);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") warn(ctx, new Error(`${file} is ignored: ${error}`));
			}
		}));
		pi.on("session_tree", () => historian.abort());
		pi.on("session_shutdown", () => historian.abort());
		pi.on("turn_end", hook((_event, ctx) => void advance(ctx, false)));
		pi.on("context_with_system", hook(({ messages }, ctx) => {
			requested = advance(ctx, true);
			return requested && { messages: render(messages, requested) };
		}));
		pi.on("message_end", hook(({ message }) => {
			if (message.role !== "assistant" || !requested) return;
			const { input = 0, cacheRead = 0, cacheWrite = 0 } = message.usage ?? {};
			const promptTokens = input + cacheRead + cacheWrite;
			if (promptTokens <= 0) return;
			const { cal, shown, tokens, model } = requested;
			// Images have a fixed cost, so only text counts for the ratio.
			const images = policy.estimateMessageTokens("", cal, shown.reduce((sum, e) => sum + (e.imageCount ?? 0), 0));
			const chars = (tokens.total - images) / cal.tokensPerChar;
			calibrations.set(modelKeyOf(model), policy.updateCalibration(cal, promptTokens - images, chars));
			lastRequest = { lastRequestAt: now(), lastModelKey: modelKeyOf(model) };
		}));

		type Run<P extends TSchema> = (params: Static<P>, ctx: ExtensionContext) => string;
		const tool = <P extends TSchema>(name: string, description: string, parameters: P, run: Run<P>): void =>
			pi.registerTool({ name, label: name, description, parameters, execute: async (_id, params, _signal, _update, ctx) =>
				({ content: textContent(run(params, ctx)), details: {} }) });
		const oneOf = <T extends string>(...values: T[]) => Type.Unsafe<T>({ type: "string", enum: values });
		const count = (maximum = 1e9) => Type.Optional(Type.Integer({ minimum: 1, maximum }));
		tool(PI_CONTEXT_TOOLS.SEARCH, "Search the session log, hidden entries included. Exact paths, identifiers and errors work best.",
			Type.Object({ query: Type.String(), limit: count(20), role: Type.Optional(oneOf("all", "user", "assistant", "tool")) }),
			(params, ctx) => formatSearchResult(historySearch(readBranch(ctx).entries, params)));
		// The output filter would shorten a longer slice again.
		const maxChars = count(15_000);
		tool(PI_CONTEXT_TOOLS.READ, "Read the original text of a log entry, even if it was pruned or shortened. Lines start at 1.",
			Type.Object({ entryId: Type.String(), startLine: count(), endLine: count(), startColumn: count(), maxChars }),
			(params, ctx) => historyRead(readBranch(ctx).entries, params).text);
		tool(PI_CONTEXT_TOOLS.NOTEBOOK, "Keep the goal, user rules, decisions and next steps. Every handoff includes the notebook.",
			Type.Object({ action: oneOf("read", "write", "append"), content: Type.Optional(Type.String()) }),
			(params, ctx) => {
				const { ok, text, record } = applyNotebookAction(readBranch(ctx).notebook, params, config.notebookMaxBytes);
				if (!ok) throw new Error(text);
				if (record) append(ctx, "NOTEBOOK", record);
				return text;
			});
		pi.registerCommand(PI_CONTEXT_COMMAND, {
			description: "Show what the model sees and what is hidden. /context undo [cutId] reverses a cut",
			handler: async (args, ctx) => {
				const [verb, id] = args.trim().split(/\s+/);
				if (!ctx.model) return say(ctx, "pi-context: no model selected", "warning");
				const view = load(ctx, ctx.model);
				if (verb !== "undo") return say(ctx, formatReport(view));
				const cut = view.cuts.findLast((c) => !view.undone.has(c.id) && (id === undefined || c.id === id));
				if (!cut) return say(ctx, `pi-context: no active cut ${id ?? ""} to undo`, "warning");
				append(ctx, "UNDO", { version: PI_CONTEXT_SCHEMA_VERSION, timestamp: now(), undoneCutId: cut.id });
				say(ctx, `pi-context: undid ${cut.trigger} ${cut.id}`);
			},
		});
	};
}

export default createPiContextExtension();
