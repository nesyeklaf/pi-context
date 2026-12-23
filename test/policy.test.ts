import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, decidePolicyAction, resolveConfig, resolveThreshold } from "../src/policy.ts";
import type { ContextConfig, QualityProfile, ShadowHandoffState } from "../src/types.ts";

const profile = (modelKey: string, pruneAt: number, handoffAt: number): QualityProfile => ({
	modelKey,
	pruneAt,
	handoffAt,
	measuredAt: 1,
	sampleCount: 10,
});
const config = resolveConfig({ qualityProfiles: [profile("a/strong", 120_000, 180_000), profile("a/weak", 40_000, 70_000)] });
const window = { modelKey: "a/strong", contextWindow: 250_000 };

const decide = (visibleTokens: number | null, extra: Partial<Parameters<typeof decidePolicyAction>[0]> = {}, cfg: ContextConfig = config) =>
	decidePolicyAction({
		visibleTokens,
		threshold: resolveThreshold(cfg, "a/weak", window),
		window,
		config: cfg,
		hasDisposable: true,
		...extra,
	}).action;

const ready: ShadowHandoffState = {
	status: "ready",
	draft: { snapshotEntryId: "e", text: "h", createdAt: 1, modelKey: "a/weak", attempt: 1 },
	verification: { ok: true, missingRuleIds: [], contradictedRuleIds: [], missingTaskIds: [], falselyClosedTaskIds: [],
	falselyGreenFailureIds: [], reasons: [] },
};
const running: ShadowHandoffState = { status: "running", snapshotEntryId: "e", attempt: 1 };

describe("D10 adaptive thresholds", () => {
	it("triggers two measured models differently on the same history", () => {
		const at = (model: string) =>
			decidePolicyAction({
				visibleTokens: 60_000,
				threshold: resolveThreshold(config, model, window),
				window,
				config,
				hasDisposable: true,
			});
		expect(at("a/weak")).toMatchObject({ action: "prune", threshold: { source: "measured", pruneAt: 40_000, handoffAt: 70_000 } });
		expect(at("a/strong")).toMatchObject({ action: "none", threshold: { source: "measured", pruneAt: 120_000 } });
	});

	it("labels the fallback for an unmeasured or unreliable model and never borrows a profile", () => {
		const info = resolveThreshold(config, "b/weak", window);
		expect(info).toMatchObject({
			source: "config-fallback",
			pruneAt: DEFAULT_CONFIG.defaultPruneAt,
			handoffAt: DEFAULT_CONFIG.defaultHandoffAt,
		});
		expect(info.reason).toContain("no measured profile for b/weak");
		const broken = resolveConfig({ qualityProfiles: [profile("a/m", 90_000, 50_000)] });
		expect(resolveThreshold(broken, "a/m", window)).toMatchObject({ source: "config-fallback" });
	});

	it("ignores token prices", () => {
		const priced = (input: number) =>
			resolveConfig(config, { cost: { input, output: input * 5 }, inputTokenPrice: input });
		expect(resolveThreshold(priced(0.1), "a/weak", window)).toEqual(resolveThreshold(priced(100), "a/weak", window));
		expect(decide(60_000, {}, priced(100))).toBe(decide(60_000, {}, priced(0.1)));
	});

	it("caps both thresholds at the window minus the reserve and keeps them distinct", () => {
		const info = resolveThreshold(config, "a/strong", { modelKey: "a/strong", contextWindow: 100_000 });
		expect(info).toMatchObject({ windowCap: 80_000, handoffAt: 80_000, pruneAt: 60_000 });
		expect(info.reason).toContain("capped at 80000");
		expect(resolveThreshold(config, "a/strong", 10_000)).toMatchObject({ windowCap: 0, handoffAt: 0, pruneAt: 0 });
	});

	it("merges config without mutating the defaults or allowing another provider", () => {
		const merged = resolveConfig(
			{ defaultPruneAt: 1000, allowCrossProviderFallback: true, shadowStartRatio: 7, reserveTokens: -1 },
			undefined,
			{ qualityProfiles: [profile("a/m", 1, 2)] },
			{ qualityProfiles: [profile("a/m", 3, 4)] },
		);
		expect(merged).toMatchObject({
			defaultPruneAt: 1000,
			allowCrossProviderFallback: false,
			shadowStartRatio: 0.8,
			reserveTokens: 20_000,
		});
		expect(merged.qualityProfiles).toMatchObject([{ pruneAt: 3 }]);
		expect(DEFAULT_CONFIG.defaultPruneAt).toBe(80_000);
		expect(DEFAULT_CONFIG.qualityProfiles).toEqual([]);
	});

	it.each([
		["below thresholds", 30_000, {}, "none"],
		["nothing disposable above pruneAt", 45_000, { hasDisposable: false }, "none"],
		["shadow starts at 80% of handoffAt", 57_000, { hasDisposable: false }, "prepare-handoff"],
		["pruning comes before a handoff", 75_000, { disposableTokens: 20_000, shadow: ready }, "prune"],
		["swap when pruning cannot get below", 75_000, { disposableTokens: 1_000, shadow: ready }, "swap-handoff"],
		["no shadow yet", 75_000, { hasDisposable: false }, "prepare-handoff"],
		["running shadow with headroom", 75_000, { hasDisposable: false, shadow: running }, "none"],
		["rejected drafts fall back at capacity", 240_000, { hasDisposable: false, shadow: running }, "fallback-trim"],
		["verified handoff beats the fallback", 240_000, { hasDisposable: false, shadow: ready }, "swap-handoff"],
		["unmeasured view", null, {}, "none"],
	] as const)("%s", (_name, visible, extra, action) => {
		expect(decide(visible, extra)).toBe(action);
	});
});
