/** Provider ceilings, token calibration and the gate that decides when the visible context may change. */
import {
	CHARS_PER_TOKEN,
	type ContextConfig,
	ESTIMATED_IMAGE_CHARS,
	type HistorianConfig,
	type ModelKey,
	type PolicyDecision,
	type TokenCalibration,
} from "./types.ts";

export const DEFAULT_CONFIG: ContextConfig = {
	maxContextByProvider: { openai: 272_000, "openai-codex": 272_000, anthropic: 400_000 },
	defaultMaxContextTokens: 254_000,
	reserveTokens: 20_000,
	tailTokens: 30_000,
	tailTurns: 2,
	outputFilterThresholdChars: 16_000,
	outputFilterMaxChars: 8_000,
	coldPruneMinTokens: 80_000,
	coldPruneMinSavings: 20_000,
	warmPruneRatio: 0.65,
	warmBreakEvenMultiplier: 1.25,
	warmHardPressureRatio: 0.85,
	warmHardPressureMinSavings: 30_000,
	historianStartRatio: 0.8,
	historianSwapRatio: 0.9,
	fallbackCutRatio: 0.95,
	pinnedUserTokens: 16_000,
	chapterBudgetTokens: 16_000,
	notebookMaxBytes: 4_096,
	cacheTtlMsByProvider: { anthropic: 300_000, "openai-codex": 300_000, openai: 300_000 },
	historian: {
		enabled: true,
		chunkTokens: 60_000,
		maxOutputTokens: 1_800,
		modelByProvider: {},
		allowCrossProviderFallback: false,
	},
};

export const DEFAULT_CACHE_TTL_MS = 300_000;

export type ContextConfigInput = Partial<Omit<ContextConfig, "historian">> & {
	readonly historian?: Partial<Omit<HistorianConfig, "allowCrossProviderFallback">>;
};

type Dict = Record<string, unknown>;
const isDict = (value: unknown): value is Dict => typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Copies the valid fields of `input` over `base`. Provider maps accept new keys, everything else only known ones. */
function merge(base: Dict, input: Dict): Dict {
	const out: Dict = { ...base };
	for (const [key, value] of Object.entries(input)) {
		const current = base[key];
		if (key.endsWith("ByProvider") && isDict(current) && isDict(value)) {
			const valid = key === "modelByProvider" ? (v: unknown) => typeof v === "string" && v !== "" : isCount;
			out[key] = { ...current, ...Object.fromEntries(Object.entries(value).filter(([, v]) => valid(v))) };
		} else if (isDict(current)) {
			if (isDict(value)) out[key] = merge(current, value);
		} else if (typeof current === "number" || key === "maxContextTokens") {
			if (isCount(value)) out[key] = value;
		} else if (typeof current === "boolean" && typeof value === "boolean") {
			out[key] = value;
		}
	}
	return out;
}

/** Later inputs win. Inputs may be raw JSON: invalid and unknown fields are ignored. */
export function resolveConfig(...inputs: readonly (ContextConfigInput | null | undefined)[]): ContextConfig {
	let merged = DEFAULT_CONFIG as unknown as Dict;
	for (const input of inputs) if (isDict(input)) merged = merge(merged, input);
	const config = merged as unknown as ContextConfig;
	return { ...config, historian: { ...config.historian, allowCrossProviderFallback: false } };
}

/** Returns 0 when the window is not larger than the reserve; `decideAction` then never acts. */
export function resolveMaxContext(config: ContextConfig, provider: string, modelContextWindow: number): number {
	const ceiling = config.maxContextTokens ?? config.maxContextByProvider[provider] ?? config.defaultMaxContextTokens;
	return Math.min(ceiling, Math.max(0, modelContextWindow - config.reserveTokens));
}

export function resolveCacheTtlMs(config: ContextConfig, provider: string): number {
	return config.cacheTtlMsByProvider[provider] ?? DEFAULT_CACHE_TTL_MS;
}

const DEFAULT_TOKENS_PER_CHAR = 0.28;
const MIN_TOKENS_PER_CHAR = 0.18;
const MAX_TOKENS_PER_CHAR = 0.65;
/** Weight of the newest sample. */
const SMOOTHING = 0.5;

export function createCalibration(): TokenCalibration {
	return { tokensPerChar: DEFAULT_TOKENS_PER_CHAR, samples: 0 };
}

/**
 * `realPromptTokens` is the provider's `input + cacheRead + cacheWrite`. `rawPromptChars` must cover the same prompt,
 * including system prompt and tool schemas. The first sample replaces the default, later ones are smoothed.
 */
export function updateCalibration(
	cal: TokenCalibration,
	realPromptTokens: number,
	rawPromptChars: number,
): TokenCalibration {
	const ratio = realPromptTokens / rawPromptChars;
	if (!(realPromptTokens > 0) || !(rawPromptChars > 0) || !Number.isFinite(ratio)) return cal;
	const sample = Math.min(MAX_TOKENS_PER_CHAR, Math.max(MIN_TOKENS_PER_CHAR, ratio));
	const tokensPerChar = cal.samples === 0 ? sample : cal.tokensPerChar + SMOOTHING * (sample - cal.tokensPerChar);
	return { tokensPerChar, samples: cal.samples + 1 };
}

export function estimateTokens(chars: number, cal: TokenCalibration): number {
	return Math.ceil(chars * cal.tokensPerChar);
}

export function estimateMessageTokens(text: string, cal: TokenCalibration, imageCount = 0): number {
	return estimateTokens(text.length, cal) + imageCount * (ESTIMATED_IMAGE_CHARS / CHARS_PER_TOKEN);
}

export interface CacheState {
	readonly now: number;
	/** Absent before the first request of a started or resumed session. */
	readonly lastRequestAt?: number | null | undefined;
	readonly lastModelKey?: ModelKey | null | undefined;
	readonly currentModelKey: ModelKey;
	readonly cacheTtlMs: number;
}

export function isCacheCold({ now, lastRequestAt, lastModelKey, currentModelKey, cacheTtlMs }: CacheState): boolean {
	return lastRequestAt == null || lastModelKey !== currentModelKey || now - lastRequestAt > cacheTtlMs;
}

export interface DecideInput {
	/** Calibrated tokens of the next prompt with all active cuts applied. */
	readonly visibleTokens: number;
	/** Net tokens a Stage-1 prune would remove now, after the cost of its stubs. */
	readonly prunableSavings: number;
	readonly maxContext: number;
	readonly cacheCold: boolean;
	readonly config: ContextConfig;
	readonly historianReady: boolean;
}

/**
 * Pruning comes before any handoff step. After applying a prune, call again with the new numbers before sending the
 * request: a prune can leave the prompt above a handoff threshold.
 */
export function decideAction(input: DecideInput): PolicyDecision {
	const { visibleTokens: visible, prunableSavings: savings, maxContext, cacheCold, config, historianReady } = input;
	if (maxContext <= 0) return { action: "none", reason: "model window leaves no room above the reserve" };

	const usage = `${visible} of ${maxContext} tokens visible, ${savings} prunable`;
	const over = (ratio: number) => visible >= ratio * maxContext;
	const remaining = visible - savings;

	if (cacheCold && visible >= config.coldPruneMinTokens && savings >= config.coldPruneMinSavings)
		return { action: "cold-prune", reason: `cache is cold, pruning loses no cached prefix: ${usage}` };

	// The hard-pressure valve also requires the warm floor, so a low custom ratio cannot bypass it.
	if (over(config.warmPruneRatio)) {
		if (savings >= config.warmBreakEvenMultiplier * remaining)
			return { action: "warm-prune", reason: `savings pay for the cache rewrite: ${usage}` };
		if (over(config.warmHardPressureRatio) && savings >= config.warmHardPressureMinSavings)
			return { action: "warm-prune", reason: `hard pressure: ${usage}` };
	}

	if (historianReady && over(config.historianSwapRatio))
		return { action: "swap-handoff", reason: `historian is ready: ${usage}` };
	if (over(config.fallbackCutRatio))
		return { action: "fallback-cut", reason: `historian is not ready at the fallback limit: ${usage}` };

	// Tokens the hard-pressure prune will remove anyway are not chat growth and do not justify a historian call.
	const afterPrune = savings >= config.warmHardPressureMinSavings ? remaining : visible;
	if (config.historian.enabled && !historianReady && afterPrune >= config.historianStartRatio * maxContext)
		return { action: "prepare-historian", reason: `chat growth reached the historian start: ${usage}` };

	return { action: "none", reason: `no gate reached: ${usage}` };
}
