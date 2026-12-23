# pi-context

A Pi 1.10 extension that shrinks what the model sees in long sessions without changing the session log. It replaces old tool output with one-line stubs, and hands off older turns only when the chat itself gets too long.

## Install

```sh
pi -e /path/to/pi-context        # this run only
pi install /path/to/pi-context   # every run
```

It needs no configuration.

## Context limits

| Provider | Limit in tokens |
|---|---:|
| `openai`, `openai-codex` | 272,000 |
| `anthropic` | 400,000 |
| others | 254,000 |

The limit is never higher than the model's context window minus 20,000 tokens. A model with a 272,000 window therefore gets 252,000. All percentages below refer to the resulting limit.

## Rules

1. **Token counts follow the provider.** Each response reports its real prompt size. The extension derives tokens per character from it, separately for each model. Before the first response it assumes 0.28.
2. **Large output is shortened at once.** A tool result above 16,000 characters is shown as about 8,000 characters from its start and end, with a note on what is missing. Reading a file again shows only the changes while the earlier read is still visible. Both also work for calls made inside codemode.
3. **Pruning touches tool results only.** User and assistant messages stay verbatim. So do unresolved errors and the recent tail, which is about 30,000 tokens or the last two user turns.
4. **Pruning respects the prompt cache.** With a cold cache it runs before the next request, from 80,000 visible tokens and 20,000 saved. The cache counts as cold after a start or resume, a model change or five idle minutes. With a warm cache it needs 65 % of the limit and savings of at least 1.25 times what remains. From 85 %, savings of 30,000 tokens are enough.
5. **The historian runs in the background.** If the view still reaches 80 % after pruning, a small model from the same provider summarizes older turns as chapter cards. Without such a model, the session's own model does it. Each card is written once from the raw log, never from another card. The handoff replaces those turns at 90 %. At 95 % it happens without waiting for missing cards.
6. **A handoff keeps your words.** It holds your first and newest messages verbatim up to 16,000 tokens, the notebook, the file lists and the chapter cards. Entries it leaves out are listed by id.
7. **The log stays complete.** Cuts, cards, notebook and undo records are appended as custom entries. Temporary sessions get none: `PI_EPHEMERAL_SESSION=1`, `ZEND_HIDDEN_FORK=1`, `T3_PI_CACHE_SESSION_ID` and T3 suggestion or compaction paths.

## Tools and command

| Tool | Effect |
|---|---|
| `history_search { query, limit?, role? }` | Searches the full log, except earlier history searches and reads |
| `history_read { entryId, startLine?, endLine?, startColumn?, maxChars? }` | Returns the original text of an entry |
| `notebook { action, content? }` | `read`, `write` or `append`, up to 4,096 bytes. It never changes the system prompt |

| Command | Effect |
|---|---|
| `/context` | Limit, calibration, tokens by category, cuts, and the newest 50 hidden entries |
| `/context undo [cutId]` | Reverses a cut, by default the latest active one |

After an undo no new cut is made until the view is 10 % larger than before the undone cut, or reaches 95 % of the limit.

## Configuration

Optional, in `~/.pi/agent/pi-context.json`. Unknown and invalid fields are ignored. A file that is not valid JSON is ignored with a warning.

```json
{
  "maxContextByProvider": { "anthropic": 300000 },
  "cacheTtlMsByProvider": { "anthropic": 3600000 },
  "historian": { "modelByProvider": { "anthropic": "claude-haiku-5-5" } }
}
```

`maxContextTokens` overrides the limit for every provider. `historian.enabled: false` turns the background calls off, and the 95 % handoff then works without cards. All fields and defaults are in `DEFAULT_CONFIG` in `src/policy.ts`.

## Limits

- Chapter cards are model summaries and can miss details. They cite entry ids for `history_read`.
- The historian sends older turns to the session's own provider, never to another one.
- Shell commands count as the same call only if they match after pipes and redirects are removed.

## Development

```sh
npm install
npm run typecheck
npm test
```
