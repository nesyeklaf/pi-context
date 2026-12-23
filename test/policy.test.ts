import { describe, expect, it } from "vitest";
import {
	type CacheState,
	type ContextConfigInput,
	createCalibration,
	type DecideInput,
	DEFAULT_CACHE_TTL_MS,
	DEFAULT_CONFIG,
	decideAction,
	estimateMessageTokens,
	estimateTokens,
	isCacheCold,
	resolveCacheTtlMs,
	resolveConfig,
	resolveMaxContext,
	updateCalibration,
} from "../src/policy.ts";

const OPENAI = 272_000;
const CLAUDE = 400_000;

const decide = (input: Partial<DecideInput>) =>
	decideAction({
		visibleTokens: 0,
		prunableSavings: 0,
		maxContext: OPENAI,
		cacheCold: false,
		config: DEFAULT_CONFIG,
		historianReady: false,
		...input,
	});
const act = (input: Partial<DecideInput>) => decide(input).action;

describe("resolveMaxContext", () => {
	it.each([
		["openai-codex", 500_000, 272_000],
		["openai", 500_000, 272_000],
		["anthropic", 1_000_000, 400_000],
		["anthropic", 200_000, 180_000],
		["openai-codex", 200_000, 180_000],
		["some-provider", 1_000_000, 254_000],
		["some-provider", 200_000, 180_000],
		["anthropic", 16_000, 0],
	])("%s with a %i window gets %i", (provider, window, expected) => {
		expect(resolveMaxContext(DEFAULT_CONFIG, provider, window)).toBe(expected);
	});

	it("honors overrides but never exceeds the window minus the reserve", () => {
		const perProvider = resolveConfig({ maxContextByProvider: { anthropic: 300_000 } });
		expect(resolveMaxContext(perProvider, "anthropic", 1_000_000)).toBe(300_000);
		expect(resolveMaxContext(perProvider, "openai", 1_000_000)).toBe(272_000);
		const global = resolveConfig({ maxContextTokens: 500_000 });
		expect(resolveMaxContext(global, "anthropic", 1_000_000)).toBe(500_000);
		expect(resolveMaxContext(global, "anthropic", 200_000)).toBe(180_000);
	});
});

describe("resolveConfig", () => {
	it("returns the defaults without input", () => {
		expect(resolveConfig()).toEqual(DEFAULT_CONFIG);
		expect(resolveConfig(null, undefined, {})).toEqual(DEFAULT_CONFIG);
	});

	it("merges nested fields, later inputs win, and the defaults stay unchanged", () => {
		const before = structuredClone(DEFAULT_CONFIG);
		const config = resolveConfig(
			{ tailTurns: 3, historian: { chunkTokens: 50_000, modelByProvider: { anthropic: "a" } } },
			{ tailTurns: 4, historian: { modelByProvider: { openai: "b" } }, cacheTtlMsByProvider: { google: 1 } },
		);
		expect(config.tailTurns).toBe(4);
		expect(config.historian).toEqual({
			...DEFAULT_CONFIG.historian,
			chunkTokens: 50_000,
			modelByProvider: { anthropic: "a", openai: "b" },
		});
		expect(config.cacheTtlMsByProvider).toEqual({ ...DEFAULT_CONFIG.cacheTtlMsByProvider, google: 1 });
		expect(DEFAULT_CONFIG).toEqual(before);
	});

	it("ignores invalid and unknown values from raw JSON", () => {
		const raw = {
			tailTokens: "many",
			reserveTokens: -1,
			warmPruneRatio: Number.NaN,
			maxContextTokens: null,
			maxContextByProvider: { anthropic: "big" },
			historian: { enabled: "yes", modelByProvider: { anthropic: 5 } },
			unknown: true,
		} as unknown as ContextConfigInput;
		expect(resolveConfig(raw)).toEqual(DEFAULT_CONFIG);
	});

	it("never allows cross-provider fallback", () => {
		const raw = { allowCrossProviderFallback: true, historian: { allowCrossProviderFallback: true } };
		const config = resolveConfig(raw as ContextConfigInput, raw as ContextConfigInput);
		expect(config.historian.allowCrossProviderFallback).toBe(false);
		expect(config).not.toHaveProperty("allowCrossProviderFallback");
	});
});

describe("token calibration", () => {
	// Measured on a Claude session: chars / 4 said 371k tokens, the provider counted about 630k (1.7x).
	const chars = 371_000 * 4;
	const real = 630_000;

	it("adapts to Claude's 1.7x tokenization with the first measurement", () => {
		const cal = updateCalibration(createCalibration(), real, chars);
		expect(cal.samples).toBe(1);
		expect(Math.abs(estimateTokens(chars, cal) - real)).toBeLessThanOrEqual(1);
	});

	it("converges within 5% when the ratio changes, without jumping on one sample", () => {
		const old = updateCalibration(createCalibration(), 250_000, 1_000_000);
		const once = updateCalibration(old, real, chars);
		expect(once.tokensPerChar).toBeGreaterThan(old.tokensPerChar);
		expect(once.tokensPerChar).toBeLessThan(real / chars);
		let cal = once;
		for (let i = 0; i < 4; i++) cal = updateCalibration(cal, real, chars);
		expect(Math.abs(estimateTokens(chars, cal) / real - 1)).toBeLessThan(0.05);
	});

	it("clamps extreme ratios to [0.18, 0.65]", () => {
		expect(updateCalibration(createCalibration(), 1, 1_000).tokensPerChar).toBe(0.18);
		expect(updateCalibration(createCalibration(), 1_000, 1_000).tokensPerChar).toBe(0.65);
	});

	it.each([
		[0, 100],
		[100, 0],
		[-5, 100],
		[Number.NaN, 100],
		[Number.POSITIVE_INFINITY, 100],
	])("ignores the unusable measurement %d tokens / %d chars", (tokens, rawChars) => {
		const cal = createCalibration();
		expect(updateCalibration(cal, tokens, rawChars)).toBe(cal);
	});

	it("estimates messages with the ratio and images at a fixed cost", () => {
		const cal = createCalibration();
		expect(estimateMessageTokens("x".repeat(1_000), cal)).toBe(estimateTokens(1_000, cal));
		expect(estimateMessageTokens("", cal, 2)).toBe(2_400);
	});
});

describe("isCacheCold", () => {
	const warm: CacheState = {
		now: 1_000_000,
		lastRequestAt: 1_000_000 - 300_000,
		lastModelKey: "anthropic/a",
		currentModelKey: "anthropic/a",
		cacheTtlMs: 300_000,
	};

	it.each<[string, Partial<CacheState>, boolean]>([
		["exactly at the TTL", {}, false],
		["past the TTL", { now: 1_000_001 }, true],
		["no earlier request", { lastRequestAt: null, lastModelKey: null }, true],
		["another model", { currentModelKey: "anthropic/b" }, true],
	])("%s", (_name, change, expected) => {
		expect(isCacheCold({ ...warm, ...change })).toBe(expected);
	});

	it("falls back to the default TTL for unknown providers", () => {
		expect(resolveCacheTtlMs(DEFAULT_CONFIG, "anthropic")).toBe(300_000);
		expect(resolveCacheTtlMs(DEFAULT_CONFIG, "some-provider")).toBe(DEFAULT_CACHE_TTL_MS);
	});
});

describe("decideAction: cold cache", () => {
	it("prunes before request 1 at 80k visible and 20k savings", () => {
		expect(act({ cacheCold: true, visibleTokens: 80_000, prunableSavings: 20_000 })).toBe("cold-prune");
	});

	it.each([
		["too little visible", true, 79_999, 20_000],
		["too little savings", true, 80_000, 19_999],
		["warm cache", false, 80_000, 20_000],
	])("does nothing with %s", (_name, cacheCold, visibleTokens, prunableSavings) => {
		expect(act({ cacheCold, visibleTokens, prunableSavings })).toBe("none");
	});
});

describe("decideAction: warm cache", () => {
	it.each([150_000, 200_000, 217_599, 231_200, 258_400, 620_000])("never prunes for 227 tokens at %i visible", (v) => {
		expect(act({ visibleTokens: v, prunableSavings: 227 })).not.toMatch(/prune/);
	});

	it.each<[string, number, number, string]>([
		["30k of 200k is unprofitable", 200_000, 30_000, "none"],
		["140k of 220k is profitable", 220_000, 140_000, "warm-prune"],
		["exact break-even, 125k of 225k", 225_000, 125_000, "warm-prune"],
		["one token below break-even", 225_000, 124_999, "none"],
		["profitable but below 65%", 176_799, 150_000, "none"],
		["profitable at exactly 65%", 176_800, 150_000, "warm-prune"],
		["hard pressure at exactly 85% with 30k", 231_200, 30_000, "warm-prune"],
		["30k just below 85%", 231_199, 30_000, "none"],
		["85% with less than 30k", 231_200, 29_999, "prepare-historian"],
	])("%s", (_name, visibleTokens, prunableSavings, expected) => {
		expect(act({ visibleTokens, prunableSavings })).toBe(expected);
	});

	it("scales the gates with Claude's 400k", () => {
		expect(act({ maxContext: CLAUDE, visibleTokens: 259_999, prunableSavings: 200_000 })).toBe("none");
		expect(act({ maxContext: CLAUDE, visibleTokens: 260_000, prunableSavings: 200_000 })).toBe("warm-prune");
		expect(act({ maxContext: CLAUDE, visibleTokens: 340_000, prunableSavings: 30_000 })).toBe("warm-prune");
	});
});

describe("decideAction: historian schedule", () => {
	it.each([
		["openai-codex", 500_000, 217_600, 244_800, 258_400],
		["anthropic", 1_000_000, 320_000, 360_000, 380_000],
	])("%s (%i window) starts at %i, swaps at %i, falls back at %i", (provider, window, start, swap, fallback) => {
		const maxContext = resolveMaxContext(DEFAULT_CONFIG, provider, window);
		const at = (visibleTokens: number, historianReady: boolean) => act({ maxContext, visibleTokens, historianReady });
		expect(at(start - 1, false)).toBe("none");
		expect(at(start, false)).toBe("prepare-historian");
		expect(at(start, true)).toBe("none");
		expect(at(swap - 1, true)).toBe("none");
		expect(at(swap, true)).toBe("swap-handoff");
		expect(at(swap, false)).toBe("prepare-historian");
		expect(at(fallback - 1, false)).toBe("prepare-historian");
		expect(at(fallback, false)).toBe("fallback-cut");
		expect(at(fallback, true)).toBe("swap-handoff");
	});

	it("prunes before any handoff step", () => {
		expect(act({ visibleTokens: 260_000, prunableSavings: 40_000 })).toBe("warm-prune");
		expect(act({ visibleTokens: 260_000, prunableSavings: 40_000, historianReady: true })).toBe("warm-prune");
	});

	it("does not start the historian for tokens the next prune removes", () => {
		expect(act({ visibleTokens: 225_000, prunableSavings: 60_000 })).toBe("none");
	});

	it("skips the historian but keeps the fallback when it is disabled", () => {
		const config = resolveConfig({ historian: { enabled: false } });
		expect(act({ config, visibleTokens: 250_000 })).toBe("none");
		expect(act({ config, visibleTokens: 258_400 })).toBe("fallback-cut");
	});

	it("never acts without room above the reserve", () => {
		expect(act({ maxContext: 0, visibleTokens: 90_000, prunableSavings: 50_000, cacheCold: true })).toBe("none");
	});

	it("explains every action with the numbers", () => {
		const { reason } = decide({ visibleTokens: 220_000, prunableSavings: 140_000 });
		expect(reason).toContain("220000 of 272000 tokens visible, 140000 prunable");
	});
});
