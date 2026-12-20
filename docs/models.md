# Models and reasoning

This page covers the models Damocles offers, how a panel picks one, the reasoning effort levels each model supports, and how effort is shown.

Sign-in for each provider is described in [Authentication](authentication.md). Models you add yourself (endpoints, llama.cpp routers, pi's other providers and models from pi packages) are covered in [Your own models](custom-models.md).

## Model selection

Switch models from the composer's model dropdown:

- **Anthropic**: Fable 5.2, Opus 5.5 by default, Sonnet 5.5, Haiku 5.5
- **OpenAI**: `gpt-6.3-astra` at the head of the group, `gpt-6.2-sol` the recommended default, `gpt-6.1-terra`, `gpt-6-luna`
- **Custom providers**: StepFun **Step 5 Preview**, **DeepSeek V4 Pro / V4.1 Flash**, **MiniMax M4 / M3.1 Flash**, xAI **Grok 4.7**, Kimi Code **K3 / Kimi for Coding**, Meta **Muse Spark 1.3 / Muse Wonder 1.0 / Muse Ember 1.1**
- **GitHub Copilot**: Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5, GPT-6.2 Astra, GPT-6.2 Sol, GPT-6 Astra, GPT-6.1 Sol, GPT-6 Luna, and Google's Gemini 4 Carbon (most capable reasoning), Gemini 4 Neon (deep reasoning with fast completion) and Gemini 4 Hydrogen (speed and efficiency). Copilot models outside your plan stay listed, muted, as "Not in your plan", and cannot be picked. A stored Copilot Gemini 4 Argon value reads as Gemini 4 Carbon, and Gemini 3.8 Flash as Gemini 4 Hydrogen.

The dropdown and Settings › This chat list the models of the providers that have a credential, plus the chat's current model. Turn **Show in model picker** on or off per provider in Settings › Models & accounts (`damocles.modelPicker.providers`, user settings only), which the dropdown's **Manage models…** opens. Defaults, Teams, Explore and Background always list every model.

All OpenAI models work via Sign in with ChatGPT or an API key. **GPT-6.3 Astra** has a 272,000-token context window, a May 2026 cutoff, and effort Low/Medium/High/Extra High/Max; its pricing defaults are $8 input, $0.40 cached input, $40 output per million tokens. **GPT-6.2 Sol** has a 272,000-token context window through pi's `openai` and 500,000 through the older Codex sign-in (`openai-codex`), a June 2026 cutoff, the same effort levels, and $2 input, $0.10 cached input, $10 output. OpenAI charges more for input above 272,000 tokens.

GPT-6.3 Astra replaces GPT-6.2 Astra, which replaced GPT-6 Astra, and GPT-6.2 Sol replaces GPT-6.1 Sol. GitHub Copilot keeps GPT-6.2 Astra, since Copilot has no GPT-6.3 Astra. A stored `damocles.model`, team role, Explore, Background or memory judge model, or `effortByModel` key naming a retired one is rewritten to its successor when Damocles starts, and a chat resumed on one continues on its successor; that first request misses the prompt cache and drops the chat's earlier reasoning once. An `autoCompact.modelOverrides` entry keyed by a retired id stops applying, as for every retired id: re-key it to the successor.

Selection is per panel, plus a workspace-wide default for new panels. A chat runs the model it shows: a model you set or a resumed chat's model that you are not signed in to stays the chat's model, and a message or `/compact` on it goes back to the input with the reason and opens Settings at that provider's row in Models & accounts, or at This chat for a model your plan does not include. Only a new chat with no model set anywhere starts on another model, when you cannot run the default, Opus 5.5: Sonnet 5.5 if you can run it, else the first model of Damocles' built-in catalog, in its order, that you are signed in to and your plan includes. It never picks a GitHub Copilot model or a model you added.

## Per-panel models

Each open panel can have its own model independent of other panels. Settings shows two model selectors:

- **This chat › Model**: The model for the current panel's session (applies immediately)
- **Defaults for new chats › Default model**: The global default that new panels inherit when opened

Changing the default does not affect any existing panel's session. Only new panels pick up the new default, and so does an empty new chat with no model, effort or thinking of its own that the desktop app's New Chat reuses, which takes the current defaults and model definitions as a new chat would.

## OpenAI / GPT backend

GPT models run natively alongside Anthropic models on pi's `openai` provider, signed in with ChatGPT (bills your ChatGPT subscription) or an OpenAI API key (bills your API account). See [OpenAI / GPT](authentication.md#openai--gpt). Selection is per panel with a workspace default. Cost is the price pi records from its own rate table when each request is made.

## StepFun, DeepSeek, MiniMax, xAI, Kimi Code and Meta backends

These run natively as main-dropdown models:

- **StepFun**: Step 5 Preview, step-plan flat-fee subscription, Low/Medium/High with thinking always on. Settings › Models & accounts › StepFun › **Add model** adds a model Damocles does not list yet; it runs with the saved key, bills flat, and starts with Low/Medium/High (see [Your own models](custom-models.md#built-in-providers-extra-models-and-gateway-routes))
- **DeepSeek**: V4 Pro / V4.1 Flash, per-token metered
- **MiniMax**: M4 and M3.1 Flash, Low through Max with thinking always on, billed by key kind
- **xAI**: Grok 4.7, Low through Extra High with thinking always on, per-token metered
- **Kimi Code**: K3 and Kimi for Coding, Low/High/Max with thinking always on, flat membership
- **Meta**: Muse Spark 1.3, Muse Wonder 1.0 and Muse Ember 1.1, Low through Max with thinking always on, per-token metered

Each has a dedicated API-key panel in Settings; keys live in SecretStorage and reach pi via the native custom-provider path (no reload). Selecting an unauthed model emits a "Sign in to {provider}" toast and the chat stays on, and keeps showing, its current model. DeepSeek, xAI, Meta and a MiniMax pay-as-you-go key (`sk-api-…`) are dollar-budget-enforced like other metered providers; StepFun's flat subscription, Kimi Code's membership and a MiniMax Token Plan key (`sk-cp-…`) are exempt.

## Adaptive thinking (per panel)

Thinking configuration is model-aware and driven by model-reported capabilities. Adaptive models use configurable reasoning effort whose available levels depend on the model:

| Model | Effort levels |
| --- | --- |
| GPT-6.3 Astra, GPT-6.2 Sol | Low/Medium/High/Extra High/Max |
| GPT-6.1 Terra, GPT-6 Luna | **None** (no reasoning) plus Low/Medium/High/Extra High/Max in chats and Defaults; team roles, Explore, Background and the memory judge never run at None |
| Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5 | Low/Medium/High/Extra High/Max plus **Ultracode** as a top tier above Max |
| StepFun Step 5 Preview | Low/Medium/High |
| DeepSeek V4 Pro | High/Max |
| DeepSeek V4.1 Flash | Low/High/Max |
| MiniMax M4, MiniMax M3.1 Flash | Low/Medium/High/Extra High/Max |
| Grok 4.7 | Low/Medium/High/Extra High |
| K3, Kimi for Coding | Low/High/Max |
| Muse Spark 1.3, Muse Wonder 1.0, Muse Ember 1.1 | Low/Medium/High/Extra High/Max |
| GitHub Copilot Gemini 4 Carbon | Low/Medium/High |
| GitHub Copilot Gemini 4 Neon, Gemini 4 Hydrogen | Low/Medium/High/Extra High |

**Ultracode** is the highest reasoning-effort level (maximum thinking). It is selectable per panel or as a default for new panels (listed after Max), and applies only to those Anthropic models (not to OpenAI/Codex models). The **Max** level is native as of pi 0.80.6 and available on GPT-6 and the adaptive Claude models.

Each panel has independent reasoning state: a `thinkingDisabled` flag plus a per-(panel, model) matrix of effort, so switching models within a panel preserves prior intent. A model with no stored effort runs at its catalog default where it has one (High on Opus 5.5 and Sonnet 5.5). Flip back to a previously configured model and its effort restores automatically.

The disable-thinking switch has no effect on OpenAI models, which are driven by effort alone, or on Fable 5.2, Opus 5.5, Sonnet 5.5, Step 5 Preview, MiniMax M4, MiniMax M3.1 Flash, Grok 4.7, K3, Kimi for Coding, Muse Spark 1.3, Muse Wonder 1.0, Muse Ember 1.1, GPT-6.3 Astra and GPT-6.2 Sol, which always think. On GitHub Copilot it has an effect only on Haiku 5.5: Copilot's GPT models reason at their default when asked for no reasoning. Settings shows it disabled with a note that effort is the control.

A resumed or restored conversation continues on the model and effort it last ran with, read from its session file (Ultracode comes back as Max, which runs the same), and one recorded on a retired model continues on its successor (Haiku 4.5 on Haiku 5.5, Step 3.7 Flash on Step 5 Preview, DeepSeek V4 Flash on V4.1 Flash, and on GitHub Copilot Gemini 4 Argon on Gemini 4 Carbon and Gemini 3.8 Flash on Gemini 4 Hydrogen). Permission mode and YOLO always start at your defaults.

Settings' **This chat** and **Defaults for new chats** sections each have a reasoning block, and the two track different model dimensions independently, so switching the active model in This chat never drags the defaults section's effort capabilities along with it. Workspace defaults persist via `damocles.thinkingDisabled` / `damocles.effortByModel`. Thinking blocks are always visible (`display: 'summarized'` overrides the API's `omitted` default on Fable 5.2, Opus 5.5 and Sonnet 5.5).

## Effort badges

Each reply shows the reasoning effort it ran at (for example "High"), once per turn on the turn's first reply and again only if the effort changes within the turn. Subagent cards, team lead and specialist cards and their overlays show each agent's effort beside its model. The value is the level pi actually ran at after fitting it to the model, so a subagent asked for Max on a model whose top level is High shows High, and Ultracode shows as Max. Models that do not reason, models whose catalog entry says they take no effort setting, and conversations and team logs recorded before this version show no badge.
