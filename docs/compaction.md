# Compaction and prompt caching

This page covers manual and automatic context compaction, per-model compaction budgets, how compactions are reported, and prompt cache warming.

## Manual compaction (`/compact`)

Summarize the conversation on demand to reclaim context, optionally focusing the summary with an instruction (`/compact <instructions>`). It is gated to idle: finish or stop the current turn first. The compaction boundary and restored context surface inline in the chat.

## Auto-compact

Automatic context compaction is optional (`damocles.autoCompact`; opt-in, disabled by default). It triggers a compaction once context usage crosses `triggerPercent` of the window to prevent overflow. It applies uniformly to every provider: GPT sessions compact only when you enable it, the same as Anthropic.

## Per-model compaction budgets

`damocles.autoCompact.modelOverrides` gives one model its own budget, keyed by the model value the picker uses (for example `claude-opus-5-5`) and applied only while that model is active. An entry may set `triggerPercent` (50-95), `keepRecentPercent` (1-50), or both; omitted values fall back to `damocles.autoCompact.triggerPercent` and to pi's own default respectively. Out-of-range and non-numeric values are clamped rather than passed through.

## Compaction transparency

The transcript says what a compaction did. A boundary card names the trigger (manual, threshold, or overflow) and, with `damocles.notices.compactionCosts` on, what the compaction itself billed, live and after a reload. A compaction that aborted or failed leaves a card saying so and whether a retry is coming, instead of clearing its banner in silence.

To recover the context a compaction summarized, see [Rewind to before compaction](checkpoints.md#rewind-to-before-compaction).

## Prompt cache warming

Shortly before the provider drops the cached prompt, Damocles re-sends the last request with a one-token output budget, so the next real request is a cache read instead of a full rebuild. It only fires when the expected saving clears pi's threshold, which small contexts and cheap models often miss.

A warm request bills as a cache read of the full context plus one output token, never enters the conversation, adds no turn to the turn count, and counts in the conversation's total cost and in `/stats` under Cache warming.

`damocles.cacheWarming` picks the mode:

- `idle` (the default) warms while a run is in flight and for up to 30 minutes after the last request. Between runs pi counts on a 15% chance that a request arrives before the cache expires, so it warms only when 0.15 times the cache-miss cost (a cache write of the prompt instead of a cache read), minus the warm request's cost (a cache read of the prompt and one output token), is at least $0.05 (pi-ai's `evaluateCacheWarming`). On Opus 5.5, the default, that means prompts above about 96K tokens; on Fable 5.2 about 39K, on Sonnet 5.5 about 192K.
- `streaming` warms only while a run is in flight.
- `off` lets the cache expire.

On a Claude subscription, warm requests count against the subscription's 5-hour usage window like any other request.

Damocles warms only where the provider bills by tokens, in a chat and in the subagents, team members and `/btw` questions it starts. GitHub bills most Copilot plans in AI credits by tokens ([Usage-based billing for individuals](https://docs.github.com/en/copilot/concepts/billing/billing-for-individuals)), but a plan that kept premium requests counts each prompt as a request whatever its tokens ([Requests in GitHub Copilot](https://docs.github.com/en/copilot/concepts/billing/copilot-requests)), where a warm-up would spend a request and save nothing. So a Copilot chat is warmed only when GitHub reports `token_based_billing: true` for your account. Damocles reads that field from `copilot_internal/user` on your GitHub host with your Copilot sign-in, an undocumented endpoint that GitHub's own VS Code client reads, at startup, after a sign-in change and at most once an hour, or a minute after a failed request. Any other answer or a failed request (written to the log) means no warming. The same answer decides whether Copilot is dollar-billed ([authentication.md](authentication.md), GitHub Copilot), so a chat on a remote host follows the answer of the device whose sign-in it runs on, and is warmed when that device's account is billed by tokens.

Warming stops when the panel closes or the chat's budget cap fires, in the chat and in the subagents, team members and `/btw` questions it started, because it bills against that same cap. The setting is application-scoped, so it lives in user settings and a repository cannot turn it on from `.vscode/settings.json`.
