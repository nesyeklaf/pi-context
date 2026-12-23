# Implementation Plan — `pi-context` v2 Rewrite

Implements [Epic #1](https://github.com/nesyeklaf/pi-context/issues/1): preserve accuracy across multi-hour Pi sessions through targeted pruning, independent branch-state tracking, automatic recall, and background-verified full-context handoffs — with **zero external harness dependencies** and **zero user interruptions**.

---

## 1. What Gets Removed (Clean Break from v1)

The current codebase (~5,661 LOC across 26 files) is built around API list-price minimization and legacy harness hooks that conflict with Epic #1:

- **Remove all non-Pi harness baggage:** `ZEND_HIDDEN_FORK`, `sandy-context` legacy naming, `keep-warm.ts`, `fabric_exec` references, external shape snapshots, and dollar ledgers.
- **Remove the slice-based historian and condenser:** `src/core/historian.ts`, `src/core/summary.ts`, `src/historian/*`, and the 7-section patchwork cut block in `src/core/cut.ts`.
- **Drop runtime dependencies:** remove `@earendil-works/chord`; depend only on Pi 1.10 peer dependencies (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `typebox`).

---

## 2. Target Architecture (~1,850 LOC Runtime + ~500 LOC Eval)

One core pattern drives the entire rewrite: **append-only Pi custom entries store branch state and cut history inside Pi's own session log, while a pure function `projectView(rawEntries, state)` computes the model view in `context_with_system`.**

```text
src/
├── types.ts       (~120 LOC)  Core types: LogEntry, BranchState, CutRecord, QualityProfile, Diagnostics
├── state.ts       (~280 LOC)  Branch state fold + deterministic & async post-turn state tracker [F7, F8, F9, F10]
├── read.ts        (~250 LOC)  On-arrival output filter, exact-path delta reads, codemode attribution [F2, F3, F4]
├── prune.ts       (~220 LOC)  Smart pruning, working-set protection, verbatim chat, step-boundary batching [F1, F5, F6, F13, F14]
├── recall.ts      (~180 LOC)  Branch-scoped token index, pre-turn auto-recall (data-only), history_read/search [F11]
├── policy.ts      (~120 LOC)  Per-model quality thresholds (pruneAt, handoffAt), window caps, price-agnostic [F12]
├── handoff.ts     (~260 LOC)  Async shadow handoff (main model), independent verifier, silent retry, fallback trim [F15, F16]
├── view.ts        (~180 LOC)  Pure projectView(), /context inspector (privacy-safe), /context undo [F17, F18]
└── extension.ts   (~240 LOC)  Pure Pi 1.10 wiring over 6 native hooks, 2 commands, 2 retrieval tools

eval/
├── metrics.ts     (~140 LOC)  Continuity metrics (4 rework counters + uncertain, zero plaintext) [F21]
├── replay.ts      (~180 LOC)  Quality Replay across isolated strategies & silent follow-up prompts [F19]
└── rot-bench.ts   (~180 LOC)  Context-Rot Benchmark per model & token length [F20]

test/
├── state.test.ts              Epic checks #4, #5, #6
├── read.test.ts               Epic checks #1, #2, #3
├── prune.test.ts              Epic checks #8, #9
├── recall.test.ts             Epic check #7
├── handoff.test.ts            Epic check #11
├── view.test.ts               Epic checks #12, #13
├── policy.test.ts             Epic check #10
├── eval.test.ts               Epic checks #14, #15, #16
├── regressions.test.ts        Epic check #17 (sanitized fixtures, runs in `npm test`) [F22]
└── extension.test.ts          End-to-end Pi 1.10 hook, command, tool, and zero-interruption integration tests
```

### Pi 1.10 Integration Contract (`src/extension.ts`)

Uses only native Pi 1.10 APIs:

| Hook / Surface | Responsibility |
|---|---|
| `session_start`, `session_tree` | Rebuild `BranchState` and active `CutRecord` from Pi custom entries for the active branch (restart- and branch-safe). |
| `tool_result` (incl. `parentToolCallId`) | Capture nested `codemode` call attribution, track exact-path file baselines, mark tool failures, and record arrival filter metadata without altering the raw log. |
| `context_with_system` | Run `projectView(rawEntries, state)`, inject pre-turn auto-recall (tagged data-only), swap in a ready verified shadow handoff in 0 ms (or deterministic fallback trim at ~95% physical capacity), and keep system prompt/tools untouched. |
| `turn_end`, `agent_end` | Detect completed work boundaries for Stage-1 batch pruning (<10 ms); launch non-blocking background State Tracker and (at ~80% of handoff threshold) Shadow Handoff preparation. |
| `session_before_compact` | Intercept manual/auto compaction so it routes through verified handoff / deterministic fallback rather than Pi's unverified default summary. |
| Commands & Tools | `/context` (inspector), `/context undo [cut-id]` (reversible cut restore), `history_read`, `history_search`. |

---

## 3. Delivery Phases & Exit Gates

### Phase 0 — Clean Baseline & Pi 1.10 Harness
- Pin `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` to `1.10.0`, remove `@earendil-works/chord`, remove v1 files.
- Verify Pi 1.10's `tool_result` (`parentToolCallId` / `nestedCalls`) and `context_with_system` contracts in a minimal integration test.
- **Gate:** `npm run typecheck` and baseline integration test pass on Pi 1.10.

### Phase 1 — Branch State, Policy & Pure View (`types.ts`, `state.ts`, `policy.ts`, `view.ts`)
- Implement append-only custom-entry schema (`pi-context:state`, `pi-context:cut`, `pi-context:undo`) and deterministic branch fold.
- Implement deterministic tracking for binding project specs, file operations, tool errors, and todo boundaries, plus scoped rule invalidation, decision rationale/alternatives, and negative knowledge records.
- Implement quality-profile threshold resolution (`pruneAt`, `handoffAt`, labeled config fallback, window cap, strict price invariance).
- Implement `projectView()`, `/context` inspector (token breakdown, hidden/protected reasons, explicit missing-data markers, zero plaintext/paths in persisted diagnostics), and `/context undo` (pointer restore, window & source validation, 0 tool re-runs, 0 file mutations).
- **Gate:** `state.test.ts`, `policy.test.ts`, and `view.test.ts` pass (Epic checks #4, #5, #6, #10, #12, #13).

### Phase 2 — Read Pipeline & Batch Pruning (`read.ts`, `prune.ts`)
- **Output filtering (`read.ts`):** keep failing tests, tail errors, matching search hits, and requested file spans on first read; mark truncation explicitly; never show truncated searches as complete or aborted runs as green; skip extra truncation unless raw output persistence is guaranteed; serve omitted spans via `history_read`.
- **Delta reads (`read.ts`):** track visible baselines by normalized absolute path (same basename in another directory never matches); emit added/modified/deleted line diffs when baseline is visible, no-op confirmation on unchanged re-read, full lines when baseline is pruned; never let partial slices replace unread spans.
- **Codemode awareness (`read.ts`):** attribute inner results via Pi 1.10 `parentToolCallId` + `nestedCalls` (handling parallel out-of-order completion); keep inseparable/unattributed blocks intact; never expose unprinted script internals.
- **Batch pruning (`prune.ts`):** collapse identical outputs, hide stale pre-edit reads and completed logs (keeping concise outcome + raw-log pointer), protect working set, open errors, active rules, and ambiguous items; preserve every user/assistant message verbatim and in order; batch at step boundaries so the prefix stays cache-stable between batches and stays pruned across restarts.
- **Gate:** `read.test.ts` and `prune.test.ts` pass (Epic checks #1, #2, #3, #8, #9).

### Phase 3 — Automatic Recall & Background State Tracker (`recall.ts`, async `state.ts`)
- Build an in-memory branch-scoped token index over archived entries, failed attempts, and decisions.
- Before the agent's first tool call on a topic switch, inject matching archived evidence with source pointers and current status (`active` / `superseded`), strictly framed as untrusted data; deduplicate visible items, exclude unrelated similarly named tasks, restrict to the current branch, and never fabricate missing evidence.
- Wire the non-blocking post-turn State Tracker (same provider, never cross-provider) to extract free-form user rule overrides, decisions, and failed-attempt conditions with `sourceEntryId`, merging idempotently into branch state without modifying the active model view.
- **Gate:** `recall.test.ts` and async state-tracker tests pass (Epic checks #4–#7).

### Phase 4 — Background Shadow Handoff & Pi 1.10 Wiring (`handoff.ts`, `extension.ts`)
- Trigger async Shadow Handoff in the background once post-prune size reaches ~80% of `handoffAt`, using the session's main model on the full visible model view (no 2,000-char clipping, no condenser re-summarization).
- Verify every draft against independent pre-cut `BranchState`: reject missing/contradicted active constraints or omitted/falsely-closed open tasks, and trigger one silent background retry listing the exact gaps.
- Swap verified handoff in at 0 ms wait when `handoffAt` is crossed, preserving any turns added since the snapshot verbatim in the tail.
- Enforce zero-interruption fallback: never swap unverified LLM prose, never halt the user; keep the pruned view running while headroom exists, and apply a deterministic fallback trim (verbatim user messages + tracked constraints, failures, and open tasks + recent tail) only when physical window capacity (~95%) is reached.
- Wire everything cleanly in `src/extension.ts` and `index.ts`.
- **Gate:** `handoff.test.ts` and `extension.test.ts` pass (Epic check #11 + full Pi 1.10 end-to-end).

### Phase 5 — Evaluation Harness & Regression Suite (`eval/*`, `test/regressions.test.ts`)
- **`eval/replay.ts`:** run ≥2 isolated strategies from the same frozen checkpoint with identical repo state, model, tools, and silent follow-up prompt; verify both task outcome and zero constraint violations (including temporary edits to forbidden files); report aborted/incomparable runs separately without touching originals.
- **`eval/metrics.ts`:** compute the 4 continuity metrics (ignored constraints, avoidable re-reads, repeated errors, user corrections) with justified-re-read and new-requirement exclusions, `uncertain` classification, and zero plaintext in diagnostics.
- **`eval/rot-bench.ts`:** vary only history length for fixed tasks/constraints per model; report distinct tasks, repeats, constraint position, correct outcomes, and rule violations separately; emit `"no reliable threshold found"` unless degradation is repeatable.
- **`test/regressions.test.ts`:** add sanitized regression fixtures covering lost constraints, resurrected superseded decisions, and repeated failed attempts with action/view assertions (no keyword-only checks; skipped/errored cases fail).
- **Gate:** `eval.test.ts` and `regressions.test.ts` pass; `npm run typecheck` and `npm test` exit 0.

---

## 4. Key Technical Risks & Mitigations

| Risk | Mitigation |
|---|---|
| `codemode` script prints merged stdout from multiple calls | Attribute using Pi 1.10 nested `tool_result` (`parentToolCallId`) and `nestedCalls`. When output sections cannot be separated unambiguously, keep the full block intact rather than misattributing or leaking unprinted values. |
| Async State Tracker lags behind a rapid turn | Hard events (project specs, file edits, tool errors, todos) commit synchronously in <1 ms. Shadow Handoff always keeps turns added after its snapshot verbatim in the tail. |
| Frequent pruning hurts latency via cache misses | Prune in batches at step boundaries only; between batches, `projectView()` emits a byte-identical prefix. |
| Shadow Handoff fails verification near window limit | Retry once silently with exact missing items. Never swap unverified LLM prose and never block the user: keep pruned view running with headroom, and use deterministic fallback trim at ~95% physical window capacity. |
| Privacy leaks in persisted inspector/metric diagnostics | Strict allowlist serialization: store only token counts, hashed IDs/paths, reason codes, and entry IDs — tested by scanning all persisted outputs for plaintext fixtures. |

---

## 5. Verification Matrix Against Epic #1

Before leaving Draft, every check in [Epic #1](https://github.com/nesyeklaf/pi-context/issues/1) must be backed by passing automated tests:

| Epic Check | Features | Implementation | Verification Suite |
|---|---|---|---|
| A1 Output Filtering | F3 | `src/read.ts` | `test/read.test.ts` |
| A2 Delta Reads | F2 | `src/read.ts` | `test/read.test.ts` |
| A3 Codemode Awareness | F4 | `src/read.ts`, `src/extension.ts` | `test/read.test.ts`, `test/extension.test.ts` |
| B4 Decision Memory & Invalidation | F7, F10 | `src/state.ts` | `test/state.test.ts` |
| B5 Negative Knowledge | F8 | `src/state.ts`, `src/recall.ts` | `test/state.test.ts`, `test/recall.test.ts` |
| B6 Constraint Protection | F9 | `src/state.ts`, `src/view.ts` | `test/state.test.ts`, `test/regressions.test.ts` |
| B7 Automatic Recall | F11 | `src/recall.ts` | `test/recall.test.ts` |
| C8 Smart Pruning, Working Set & Chat | F1, F5, F6 | `src/prune.ts`, `src/view.ts` | `test/prune.test.ts` |
| C9 Batch Pruning & Boundaries | F13, F14 | `src/prune.ts`, `src/extension.ts` | `test/prune.test.ts`, `test/extension.test.ts` |
| D10 Adaptive Thresholds | F12 | `src/policy.ts` | `test/policy.test.ts` |
| D11 Background Shadow Handoff & Verification | F15, F16 | `src/handoff.ts`, `src/extension.ts` | `test/handoff.test.ts`, `test/extension.test.ts` |
| D12 Reversible Compaction | F17 | `src/state.ts`, `src/view.ts` | `test/view.test.ts` |
| E13 Context Inspector | F18 | `src/view.ts` | `test/view.test.ts` |
| E14 Quality Replay | F19 | `eval/replay.ts` | `test/eval.test.ts` |
| E15 Continuity Metrics | F21 | `eval/metrics.ts` | `test/eval.test.ts` |
| E16 Context-Rot Benchmark | F20 | `eval/rot-bench.ts` | `test/eval.test.ts` |
| E17 Compaction Regression Tests | F22 | `test/regressions.test.ts` | `npm test` |
