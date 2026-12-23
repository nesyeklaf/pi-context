# pi-context

A Pi 1.10 extension that shrinks what the model sees in long sessions without changing the session log. It prunes redundant tool output, keeps track of your rules and open tasks, and replaces old context with a handoff only after checking it against those records.

## Install

```sh
pi -e /path/to/pi-context        # this run only
pi install /path/to/pi-context   # every run
```

It needs no configuration.

## What it does

```text
session log (never changed)
  └─ view sent to the model
       ├─ rules, tasks, failures: recorded as custom entries in the log
       ├─ re-read of a file: the changed lines only
       ├─ long output: failures, matches and tail, omitted lines named
       ├─ pruneAt reached: redundant results become one-line stubs
       ├─ 80 % of handoffAt: the main model drafts a handoff in the background
       ├─ handoffAt reached: a verified draft replaces older turns
       └─ 95 % of the window, no verified draft: deterministic trim
```

- **Tracking.** Rules come from your messages and from the project instructions in the system prompt, such as `AGENTS.md`. Tool output is never read for rules. A background call to the session's model also records decisions and free-form overrides.
- **Pruning.** It happens between steps, so the prompt prefix stays identical between batches. Only tool results are hidden. Your messages and the model's replies stay verbatim. Open errors, active files and recent turns stay too.
- **Handoff.** A draft is rejected if it misses or contradicts an active rule, drops an open task or calls one finished, or calls the tests or build green while such a run still fails. One retry names the gaps. A rejected draft is never sent.
- **Fallback.** At 95 % of the context window without a verified draft, older turns are removed. What replaces them is the tracked state and your messages verbatim. No model writes it.
- **Recall.** When a prompt refers to something that is no longer visible, matching excerpts are added before the first tool call. They are marked as data, not instructions.
- **Compaction.** Pi's own compaction, manual or automatic, gets the verified handoff or the deterministic text instead of an unchecked summary.

Model calls go to the session's own provider and model. Nothing is sent anywhere else.

## Commands and tools

| Command | Effect |
|---|---|
| `/context` | Token counts by category, thresholds and their source, hidden and protected entries, cut history |
| `/context undo [cut-id]` | Restores the view before a cut. Without an id it undoes the active one |
| `/context export-diag` | Writes `.pi/pi-context-diagnostic.json` with counts, codes, entry ids and hashes, no session text |

Undo runs no tool and changes no project file. It refuses, and leaves the view as it is, when the older view does not fit the model or a source entry is missing. A Pi compaction cannot be undone this way.

The model has two tools for the full log:

- `history_search { query, limit? }` returns matching entry ids and excerpts, marked active, superseded, conflicted or open.
- `history_read { entryId, startLine?, endLine?, startColumn? }` returns the original text, including omitted lines. `startColumn` continues a line too long for one reply.

## Configuration

`~/.pi/agent/pi-context.json` applies everywhere. `<project>/.pi/pi-context.json` overrides it in trusted projects.

```json
{
  "defaultPruneAt": 80000,
  "defaultHandoffAt": 140000,
  "reserveTokens": 20000,
  "shadowStartRatio": 0.8,
  "fallbackCapacityRatio": 0.95,
  "outputFilterThresholdChars": 16000,
  "outputFilterMaxChars": 8000,
  "stateTrackerEnabled": true,
  "qualityProfiles": [
    { "modelKey": "anthropic/claude-sonnet-5", "pruneAt": 90000, "handoffAt": 150000, "measuredAt": 1767225600000, "sampleCount": 20 }
  ]
}
```

The values shown are the defaults, except the profile, which is an example. Thresholds are in estimated tokens and are capped at the context window minus `reserveTokens`. A profile applies to one `provider/model` and replaces the two defaults for it. Token prices are not used.

## Limits

- Token counts are estimates of four characters per token. Tool definitions are not counted.
- The handoff check is text matching. It can reject a good draft, which costs one more model call.
- Outputs of calls nested in codemode are attributed only when they were printed unchanged. Otherwise the block stays whole.

## Development

```sh
npm install
npm run typecheck
npm test
npx vitest run test/eval.test.ts
```

The last command tests the evaluation modules. They are libraries without a command line, called with your own model runner:

| Module | Function | Measures |
|---|---|---|
| `eval/replay.ts` | `runQualityReplay` | Outcome and rule violations of several strategies from one checkpoint |
| `eval/metrics.ts` | `computeContinuityMetrics` | Ignored rules, avoidable re-reads, repeated errors, user corrections |
| `eval/rot-bench.ts` | `runContextRotBenchmark` | Where quality drops as history grows, per model |
