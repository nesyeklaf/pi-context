# pi-context v2.1 — Lean First-Principles Architecture Plan

## Why v2.1 (Evidence-Driven Simplification)
An 84-run live benchmark on `openai-codex/gpt-6.2-sol` and `anthropic/claude-sonnet-5-6` across real 200k–679k December sessions exposed four fatal flaws in the 5,354-LOC v2.0 draft:
1. `prune.ts` protected 80–89% of real tool outputs as `"ambiguous"`, shrinking prompts by only ~8–18%.
2. Missing cache-break-even gating shattered 150k–620k warm caches to save 227 tokens.
3. Uncached `StateTracker` + early `ShadowHandoff` (140k) ran on the expensive main model with Anthropic cache-writes, burning $15.36 in background spend for zero accuracy gain.
4. Raw `chars / 4` underestimated real Claude tokens by ~1.7x (`371k` estimated vs `676k` actual).

v2.1 cuts runtime code from **5,354 LOC down to ≤ 1,500 LOC** (zero runtime dependencies, pure Pi 1.10.0) while keeping every proven win and fixing every measured flaw.

---

## Core Specification (7 Load-Bearing Rules)

### 1. Per-Provider Max Context & Real Token Calibration (`src/policy.ts`)
- **Provider-specific max context targets** (always capped by `model.contextWindow - reserveTokens`, default `reserveTokens = 20_000`):
  - `openai` / `openai-codex`: **`272_000`** tokens
  - `anthropic`: **`400_000`** tokens
  - Other providers fallback: **`254_000`** tokens
  - Overridable via `maxContextByProvider` / `maxContextTokens` in config.
- **Rolling provider token calibration (never blind `chars / 4`):**
  - Anchor on the last assistant message's real `usage` (`input + cacheRead + cacheWrite`).
  - Maintain a rolling `tokensPerChar` ratio (`realPromptTokens / rawPromptChars`, clamped to `[0.18, 0.65]`, default `0.28`) so new unmeasured entries and Claude JSON/code tokenization stay within ~5% of real provider counts.

### 2. Immediate Output Hygiene + Codemode Visibility (`src/read.ts`)
- **Output Filter:** Any single `toolResult` exceeding `outputFilterThresholdChars` (`16_000`) is immediately projected as ~`8_000` chars Head + Tail with an explicit omitted-range notice pointing to `history_read` and `history_search` (preserving exact raw-log line numbers).
- **Codemode Visibility:** Read inner calls from `toolResult.details.calls` (including JSON-escaped outputs emitted by Pi `builtin:codemode`) so file lists, duplicate-read detection, delta reads, and pruning all work transparently under codemode.
- **Latest-Read-Wins & Visible-Only Delta Reads:**
  - When a file is read again while its previous full read is **still visible** in the current unpruned view, emit a compact delta (`unchanged` or changed lines).
  - **Never** pin an old read across a prune (`requiredEntryIds` is deleted). After a prune hides an older read, the next read is full again, and any newer full read immediately marks older reads of the same normalized path as `superseded`.

### 3. Aggressive Tool-Only Pruning — Chat Is Untouchable (`src/prune.ts`)
- Stage-1 pruning **never** touches or summarizes `user` or `assistant` messages.
- Protected entries during Stage-1 pruning are strictly limited to:
  1. System prompt
  2. All `user` and `assistant` messages (100% verbatim)
  3. **Protected recent tail:** newest `tailTokens` (default `30_000` calibrated tokens) OR last `tailTurns` (default `2`) user turns, whichever keeps more
  4. **Unresolved errors:** `toolResult` with `isError === true` that has not been superseded by a later successful call to the same tool/file/command
- **No `"ambiguous"` protection.** Every other old or superseded `toolResult` (including codemode results) outside the protected tail becomes a compact 1-line stub:
  `[pruned <tool> <target>: ~<N> tokens, use history_read entryId=<id> or history_search]`

### 4. Exact Cache-Protection Gate (`src/policy.ts`)
- **Cold-cache prune (before Request 1):** When the prompt cache is cold (session start/resume, idle gap > provider `cacheTtlMs`, or model change) and `visible >= coldPruneMinTokens` (`80_000`) and `savings >= coldPruneMinSavings` (`20_000`), prune **immediately before Request 1** (zero cache loss).
- **Warm-cache batch prune (exact break-even math):** When the cache is warm, prune **only** if:
  - `visible >= warmPruneRatio * maxContext` (`0.65 * maxContext`: ~177k OpenAI, ~260k Claude), **AND**
  - Either **`savings >= warmBreakEvenMultiplier * remaining`** (default `1.25` — mathematically cache-profitable over ~10 turns, cutting >55% of visible prompt!) **OR** hard-pressure escape valve `visible >= 0.85 * maxContext` with `savings >= 30_000`.
- Result: Zero 227-token cache-shattering micro-prunes.

### 5. Non-Recursive Background Historian — Zero Telephone-Game Decay (`src/historian.ts`)
- Triggers **only** when visible tokens *after* Stage-1 tool pruning still exceed the high-altitude thresholds (i.e. genuine marathon chat growth):
  - **Start background Historian at `80%` of `maxContext`** (~217.6k OpenAI / ~320k Claude)
  - **Swap seamlessly at `90%` of `maxContext`** (~244.8k OpenAI / ~360k Claude) with **0 ms user blocking**
  - **Deterministic fallback cut at `95%` of `maxContext`** (~258.4k OpenAI / ~380k Claude) if the background Historian is not yet finished (never blocks, never triggers Pi's blocking auto-compaction)
- **Zero cache-write waste & strict same-provider isolation:**
  - Uses `ctx.modelRegistry.streamSimple(candidate, context, { cacheRetention: "none", maxTokens, signal, sessionId, ...(reasoning ? { reasoning } : {}) }).result()` (quietest allowed reasoning, `cw = 0`).
  - Model selection via `historian.modelByProvider[sessionProvider]` → same-provider lightweight default if present in registry → fallback to session model. **Never crosses providers.**
- **Non-recursive Chapter Cards (fixes v1's 90% → 41% → 13% decay):**
  - **Never re-summarizes prior summaries!** Each archived ~50k–80k chunk of assistant/tool work produces one immutable `ChapterCard` (~800–1,200 tokens with concrete paths, commands, decisions, and `history_read` entry IDs).
  - Every swapped handoff view contains:
    1. **Verbatim user messages** (first prompt + newest user messages up to `pinnedUserTokens = 16_000` — never paraphrased!)
    2. **Notebook** (latest content verbatim)
    3. **File list** (modified + read files, including codemode `details.calls`)
    4. **Immutable Chapter Cards** (append-only, up to budget)
    5. **Protected Recent Tail** (`30_000` tokens)

### 6. Free Memory Tools (`src/tools.ts`)
- `history_search`: BM25 search over the immutable raw session log. **Strictly excludes prior `history_search` and `history_read` calls/results** (fixes self-poisoning).
- `history_read`: Exact slice by `entryId`, `startLine`/`endLine`, `startColumn`/`maxChars`.
- `notebook`: `read` / `write` / `append` (max `4_096` bytes), persisted as custom entry. **Cache-safe:** never mutates the system prompt mid-session; automatically carried into every Historian handoff view.

### 7. Raw-Log Immutability, `/context`, and Ephemeral Safety (`src/extension.ts`)
- Raw JSONL session log is never mutated; all cuts, chapter cards, and notebook writes are append-only custom entries (`pi-context:cut`, `pi-context:chapter`, `pi-context:notebook`, `pi-context:undo`).
- `/context` shows real calibrated token breakdown, active limits (`272k` OpenAI / `400k` Claude), cuts, and hidden entries; `/context undo [cutId]` reverses any cut.
- Ephemeral / hidden-fork sessions (`PI_EPHEMERAL_SESSION=1`, `ZEND_HIDDEN_FORK=1`, `T3_PI_CACHE_SESSION_ID`, or `/t3-pi-(suggestion|compaction)-/` paths) stay 100% side-effect free.

---

## Explicitly Removed from v2.0
- `StateTracker` (background LLM per turn) — deleted
- Auto-Recall prompt injection — deleted
- `"ambiguous"` tool-output whitelist — deleted
- `requiredEntryIds` delta-read pinning across prunes — deleted
- `eval/*` scaffolding from runtime repo — deleted

---

## Module Layout & LOC Budget (Target: ≤ 1,500 LOC in `src/`)

| File | Responsibility | Target LOC |
|---|---|---:|
| `src/types.ts` | Shared types, entry kinds, config & cut schemas | ≤ 180 |
| `src/policy.ts` | Provider ceilings (`272k`/`400k`), token calibration, cold/warm cache-break-even gate, 80/90/95% Historian schedule | ≤ 200 |
| `src/read.ts` | Output filter (>16 KB → 8 KB), codemode `details.calls` + JSON attribution, visible-only delta reads & Latest-Read-Wins | ≤ 240 |
| `src/prune.ts` | Aggressive tool-only pruning, 30k tail + unresolved error protection, 1-line stubs | ≤ 190 |
| `src/historian.ts` | Non-recursive Chapter Card Historian (`streamSimple`, `cacheRetention: "none"`), same-provider model selection, handoff assembly + deterministic fallback | ≤ 260 |
| `src/tools.ts` | `history_search` (no self-poisoning), `history_read`, cache-safe `notebook` | ≤ 210 |
| `src/extension.ts` | Pi 1.10 extension wiring, cold-prune before Req 1, warm-prune, async Historian swap, `/context` + `/context undo` | ≤ 320 |
| **Total `src/`** | **Strict hard cap** | **≤ 1,500 LOC** |

---

## Verification & Acceptance Gates
1. **Typecheck + Unit + Real Pi 1.10 Integration Suite:** `npm run typecheck` = 0 errors; `npm test` passes 100%; total `src/` ≤ 1,500 LOC.
2. **Multi-Cut Fact Survival Gate (105 December sessions):** Non-recursive Chapter Cards + verbatim user messages preserve **≥ 85%** of concrete facts/user constraints across 5–20 sequential cuts (vs v1's 41% → 13%).
3. **Live 272k (OpenAI Sol 6.2) & 400k (Anthropic Sonnet 5.6) 80/20 Study:**
   - 100% pass on real sessions + 6 Do-No-Harm traps
   - Real provider prompts stay under `272k` (OpenAI) / `400k` (Claude) with 0 ms user pause and 0 Pi auto-compactions
   - Cache-hit rate ≥ 85% and total cost dramatically below v2.0 ($40.27)
