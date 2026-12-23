/**
 * Per-model quality thresholds. Token prices are deliberately not an input anywhere in this module.
 */
import type {
	ContextConfig,
	ModelKey,
	ModelWindow,
	PolicyAction,
	PolicyDecision,
	QualityProfile,
	ShadowHandoffState,
	ThresholdInfo,
} from "./types.ts";

export const DEFAULT_CONFIG: ContextConfig = Object.freeze({
	defaultPruneAt: 80_000,
	defaultHandoffAt: 140_000,
	reserveTokens: 20_000,
	shadowStartRatio: 0.8,
	fallbackCapacityRatio: 0.95,
	outputFilterThresholdChars: 16_000,
	outputFilterMaxChars: 8_000,
	qualityProfiles: Object.freeze([]),
	stateTrackerEnabled: true,
	allowCrossProviderFallback: false,
});

const COUNTS = ["defaultPruneAt", "defaultHandoffAt", "reserveTokens", "outputFilterThresholdChars", "outputFilterMaxChars"] as const;
const RATIOS = ["shadowStartRatio", "fallbackCapacityRatio"] as const;

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/**
 * Later inputs win. Invalid values are ignored, quality profiles merge by model key, and cross-provider fallback
 * cannot be switched on.
 */
export function resolveConfig(...inputs: readonly (object | null | undefined)[]): ContextConfig {
	const merged: Record<string, unknown> = { ...DEFAULT_CONFIG };
	const profiles = new Map<ModelKey, QualityProfile>();
	for (const input of [DEFAULT_CONFIG, ...inputs]) {
		if (!input) continue;
		const source = input as Record<string, unknown>;
		for (const key of COUNTS) if (positive(source[key])) merged[key] = source[key];
		for (const key of RATIOS) if (positive(source[key]) && source[key] <= 1) merged[key] = source[key];
		if (typeof source.stateTrackerEnabled === "boolean") merged.stateTrackerEnabled = source.stateTrackerEnabled;
		if (Array.isArray(source.qualityProfiles))
			for (const profile of source.qualityProfiles as QualityProfile[])
				if (profile && typeof profile.modelKey === "string") profiles.set(profile.modelKey, { ...profile });
	}
	merged.qualityProfiles = [...profiles.values()];
	merged.allowCrossProviderFallback = false;
	return merged as unknown as ContextConfig;
}

const isReliable = (p: QualityProfile) =>
	positive(p.pruneAt) && positive(p.handoffAt) && p.pruneAt < p.handoffAt && positive(p.sampleCount);

function contextWindowOf(window: ModelWindow | number): number {
	const size = typeof window === "number" ? window : window.contextWindow;
	return positive(size) ? size : 0;
}

/** Thresholds of `modelKey`, capped by the window minus the continuation reserve. */
export function resolveThreshold(config: ContextConfig, modelKey: ModelKey, window: ModelWindow | number): ThresholdInfo {
	const windowCap = Math.max(0, Math.floor(contextWindowOf(window) - config.reserveTokens));
	const own = config.qualityProfiles.filter((p) => p.modelKey === modelKey);
	const profile = own.filter(isReliable).sort((a, b) => b.measuredAt - a.measuredAt)[0];
	const source = profile ? "measured" : "config-fallback";
	const wantedPrune = profile?.pruneAt ?? config.defaultPruneAt;
	const wantedHandoff = profile?.handoffAt ?? config.defaultHandoffAt;

	const handoffAt = Math.min(wantedHandoff, windowCap);
	let pruneAt = Math.min(wantedPrune, windowCap);
	// A cap or a bad config can collapse the two; pruning must still come first.
	if (pruneAt >= handoffAt) pruneAt = Math.floor(handoffAt * 0.75);

	const basis = profile
		? `measured profile of ${modelKey} (${profile.sampleCount} samples)`
		: own.length
			? `profile of ${modelKey} is not reliable; configured fallback`
			: `no measured profile for ${modelKey}; configured fallback`;
	const capped = wantedHandoff > windowCap || wantedPrune > windowCap;
	const reason = capped ? `${basis}; capped at ${windowCap} (window minus ${config.reserveTokens} reserve)` : basis;
	return { pruneAt, handoffAt, source, modelKey, reason, windowCap };
}

export interface PolicyParams {
	/** Tokens of the current model view, `null` when not measured. */
	readonly visibleTokens: number | null;
	readonly threshold: ThresholdInfo;
	readonly window: ModelWindow | number;
	readonly config: ContextConfig;
	/** Whether a prune batch would hide anything. */
	readonly hasDisposable: boolean;
	/** What that batch would save, when known. */
	readonly disposableTokens?: number;
	readonly shadow?: ShadowHandoffState;
}

export function decidePolicyAction(params: PolicyParams): PolicyDecision {
	const { visibleTokens: visible, threshold, config, hasDisposable, disposableTokens, shadow } = params;
	const decide = (action: PolicyAction, reason: string): PolicyDecision => ({ action, threshold, reason });
	const contextWindow = contextWindowOf(params.window);
	if (visible === null || !Number.isFinite(visible)) return decide("none", "view size not measured");
	if (!contextWindow) return decide("none", "model window unknown");

	const capacity = Math.floor(contextWindow * config.fallbackCapacityRatio);
	const ready = shadow?.status === "ready" && shadow.verification.ok;
	const canStart = shadow === undefined || shadow.status === "idle" || shadow.status === "rejected";
	const afterPrune = visible - (hasDisposable ? (disposableTokens ?? 0) : 0);

	if (visible >= capacity) {
		if (hasDisposable && disposableTokens !== undefined && afterPrune < Math.min(capacity, threshold.handoffAt))
			return decide("prune", "pruning alone restores headroom");
		if (ready) return decide("swap-handoff", "at physical capacity with a verified handoff");
		return decide("fallback-trim", `view reached ${capacity} tokens without a verified handoff`);
	}
	if (visible >= threshold.handoffAt) {
		if (hasDisposable && (disposableTokens === undefined || afterPrune < threshold.handoffAt))
			return decide("prune", "pruning comes before a handoff");
		if (ready) return decide("swap-handoff", "handoff threshold crossed, verified handoff ready");
		if (canStart) return decide("prepare-handoff", "handoff threshold crossed, no verified handoff yet");
		return hasDisposable
			? decide("prune", "handoff still running; prune while headroom remains")
			: decide("none", "handoff still running; headroom remains");
	}
	if (hasDisposable && visible >= threshold.pruneAt) return decide("prune", "prune threshold crossed");
	if (canStart && afterPrune >= Math.floor(threshold.handoffAt * config.shadowStartRatio))
		return decide("prepare-handoff", "view is close to the handoff threshold");
	return decide("none", visible >= threshold.pruneAt ? "nothing disposable" : "below thresholds");
}
