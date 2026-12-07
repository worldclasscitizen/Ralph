# Providers and model catalog

Provider, connection and execution transport are separate. Codex login and OpenAI API are distinct connections with independent limits. Only enabled, configured connections are candidates. Installation/authentication checks do not prove that a particular model works.

## Configuration

Run `ralph init` in the target Git project, then `ralph auth setup`. The setup command prints every provider with its current state, lets you pick providers, offers the transports each provider actually supports (installed CLI login or API key), asks for an API key without echoing it, and lets you select any number of models per connection. It works identically from a terminal and from a host integration, because Codex, Claude Code, Gemini CLI and Antigravity all shell out to this same CLI.

```bash
ralph auth setup                      # status + guided selection
ralph auth status                     # the same status table, no changes
ralph auth status --json               # machine-readable status
ralph auth login anthropic:claude-login   # run the provider's own login command
ralph auth add deepseek:api --key-stdin < key.txt
ralph auth remove zai:general
```

Selection is stored per connection as `models`, so a later `ralph init` or `ralph config refresh` never widens it. Non-interactive hosts and CI use the flags below; without them a non-interactive run fails instead of hanging.

```bash
ralph auth setup --provider deepseek --method api --key-stdin --models deepseek-flash
ralph auth setup --provider zai --method api --key-env GLM_API_KEY   # read the key from the environment
```

| Connection ID | Provider | Transport | Environment variable |
|---|---|---|---|
| openai:codex-login | openai | Codex CLI login | — |
| anthropic:claude-login | anthropic | Claude Code login | — |
| google:gemini-cli-login | google | Gemini CLI login | — |
| google:antigravity-login | google | Antigravity CLI (`agy`) | — |
| openai:api | openai | Responses | OPENAI_API_KEY |
| anthropic:api | anthropic | Messages | ANTHROPIC_API_KEY |
| google:api | google | generateContent | GEMINI_API_KEY |
| deepseek:api | deepseek | Chat completions | DEEPSEEK_API_KEY |
| zai:general | zai | Chat completions | GLM_GENERAL_API_KEY |
| zai:coding-plan | zai | Chat completions | GLM_API_KEY |

A key entered through `ralph auth setup` is stored in the macOS Keychain or the Freedesktop Secret Service when available. Otherwise it is written to `credentials.json` in the per-user Ralph directory (`%APPDATA%\ralph`, `~/Library/Application Support/ralph` or `$XDG_CONFIG_HOME/ralph`), created with owner-only permissions and never written into a project or committed. On Windows that file is additionally encrypted with DPAPI for the current user, so a copied file is useless elsewhere; `RALPH_CREDENTIAL_ENCRYPTION=none` stores plaintext and `RALPH_CREDENTIAL_STORE=file` skips the keychain deliberately on a headless or shared machine. `ralph auth status` reports the location and whether it is protected. Environment variables still work and remain the only path needed in CI.

Some CLIs (Gemini CLI, Antigravity) cannot report whether they are logged in. An unknown state is never treated as connected on its own: `ralph auth setup` asks you to confirm the session, and a non-interactive run must pass `--assume-login`. The confirmation is recorded as `trusted` on that connection, so a later `ralph init` or `ralph config refresh` keeps the decision instead of silently reversing it. Installation alone never enables a route.

For a DeepSeek + GLM-only environment, set just the corresponding environment variables before initialization. Remove or disable other entries from the reviewed project configuration if unrelated local CLI logins were automatically detected. `ralph config refresh` recalculates routes from configured connections. All planner/worker/critic roles can use the remaining portfolio.

For another compatible endpoint, add an explicit connection with adapter `openai-compatible`, mode `api`, a `baseUrl`, an `apiKeyEnv` reference and known `models`. Add candidate routes through `ralph config route set`. Compatibility requires the model's actual tool calling and text output behavior; an OpenAI-shaped URL alone is insufficient. Ollama without authentication needs an explicitly configured local placeholder credential because the compatible adapter requires a credential reference.

## Model catalog

Automatic routing draws from the signed catalog, including models that match an enabled connection and its selections. The signature is checked with the Ed25519 key in `src/catalog-key.ts`. Use `ralph catalog status` to inspect the active catalog, `ralph catalog diff` to compare it with the remote catalog, and `ralph catalog update` followed by `ralph config refresh` to update the catalog and regenerate the project's candidates. In the dashboard, open **Usage & limits** and then the model usage view. **Provider connections** lists the catalog version, catalog models and which models are in project routes. The model usage table lists actual recorded calls.

Ralph 0.4.2 bundles signed model catalog **v0.1**, generated on **2026-12-01 (UTC)**. Catalog status reports the active local version and whether it could check a remote version. The public version starts with Ralph's major version. Ralph `2.0.2`, for example, can use catalog `v2`, `v2.1`, or `v2.2` as the catalog changes. The signed file `assets/catalog-v2.json` uses schema 2, and its numeric `version` field counts updates for clients that previously used a single integer. The public version is in `catalogVersion`.

| Adapter | Catalog models |
|---|---|
| codex-builtin | GPT-6.2 Astra, GPT-6.2 Sol, GPT-6.1 Terra, GPT-6.1 Sol, GPT-6 Astra, GPT-6 Sol, GPT-6 Luna |
| openai-api | GPT-6.2 Astra, GPT-6.2 Sol, GPT-6 Astra, GPT-6 Sol, GPT-6 Luna |
| claude-code-builtin | Claude Opus 5.5, Claude Sonnet 5.5, Claude Haiku 5.5, Claude Fable 5.1 |
| anthropic-api | Claude Opus 5.5, Claude Sonnet 5.5, Claude Haiku 5.5, Claude Fable 5.2 and 5.1 |
| antigravity-builtin | Gemini 4 Neon, Carbon and Hydrogen, with the CLI model IDs for each supported effort |
| gemini-api | Gemini 4 Neon, Carbon, Hydrogen and Argon, Gemini 3.8 Flash |
| gemini-cli-builtin | Gemini 3.8 Flash |
| deepseek-api | DeepSeek V4.1 Flash, DeepSeek V4 Pro |
| zai-general-api | GLM-5.3, GLM-5.3 Flash |
| zai-coding-plan | GLM-5.4, GLM-5.3, GLM-5.3 Flash |

Entries cite official provider docs and expire within six months of their last check. All current entries are unrated until measurements are available. A verified cache takes precedence only if its signed sequence is newer than the bundled one. `npm run catalog:audit` checks the signature, the package major version, evidence sources and the original legacy catalog.

## How Ralph chooses a model

An exact model pin or fixed route takes priority. Ralph only schedules models that match an approved connection and model route. Adaptive worker assignment orders approved candidates by catalog quality, then comparable local observations. Only samples in the same task category and verifier protocol with at least 20 terminal logical tasks are compared. Wilson's lower confidence bound is used within equal catalog quality. Inadequate samples preserve catalog order. Latency and available cost break later ties according to profile; no random exploration is performed.

`gateway/measurements.ts` defines benchmark provenance: family, source URL, model revision, harness version, measurement date, sample count, metric, value, unit and task category. The separately signed v2 catalog uses official model sources and marks unsupported quality measurements `unrated`. The original v0.2 catalog and signature are retained only for the legacy channel. Scores from different benchmarks are not combined. The plan snapshots empirical history so ranking does not change underneath an approved run.

## Transport contract

`ProviderAdapterV2` exposes describe, probe, listModels and an AsyncIterable invocation. `InvocationRequest` carries logical/attempt IDs, run/node/generation, workspace root, model, bounded permissions, context and deadline. Current adapters emit normalized final-result or error events. In the current source checkout, critic and adjudicator provider calls have no Ralph invocation deadline. Other provider roles have a 15-minute deadline.

The gateway owns retries, connection concurrency and circuit state. The default per-connection concurrency is five calls, including CLI logins. This limit is shared by calls that use the same connection and remains subject to graph and provider limits. The default gateway policy allows up to two attempts per candidate and six per logical request, bounded by the run total. `Retry-After` is honored; transient errors use delay plus jitter. Pinned models never rotate. Authentication, permissions and nonretryable provider refusals stop with an actionable state. A failed worker that already changed files is preserved for inspection before another attempt.

Worker context overflow uses a bounded evidence-backed prompt retaining the full contract and immutable input references. Planner/critic overflow without a safe compact prompt pauses; the gateway never silently truncates acceptance criteria. Uncertain cancellation cannot be interpreted as permission to start another worker. CLI subprocess cancellation waits for closure and terminates its process tree. Unreported tokens are absent, not zero; pricing-derived cost remains an estimate.

## Support evidence

Support statuses are `verified`, `experimental`, `compatible`, `unavailable`. Installation and authentication alone never grant `verified`. The probe can report verification only when a packaged evidence record matches the installed CLI version, platform, Node.js major version and freshness window. Records come from release reports; README, CLI and dashboard share this data. Mock tests exercise error handling and usage normalization separately.

For Ralph 0.4.2, the [provider checks](../project/evidence/live-provider-current.json) passed with Codex CLI 0.172.0, GPT-6.2 Sol, macOS, and Node.js 26.7.0. The [live graph trial](../project/evidence/live-functional.json) exercised two isolated workers, integration, final review, and Git delivery in the same environment. The OpenAI API entry for GPT-6.2 Sol has its own connection and support status.

The 0.3.3 campaign verified Codex CLI 0.155.1, gpt-6-sol, Windows and Node.js 24.11.1. Four [transport checks](../project/evidence/history/live-provider-f6f34178620c218f38cf31bc441ed797f8e050c0a443c0ebdcc190f89bba5e86.json) passed, and the [natural-language graph trial](../project/evidence/history/live-functional-a4a5d31ce0f206e6fa0d70ad7590e45143b07abc55a9311cd9c4445786ff4695.json) completed a generated four-node graph in eight model calls through verified branch delivery, with two isolated workers, independent reviews, integration, final validation and an external oracle. Transport reuse proves unchanged source files, requests, dependency lock and environment; original dates and results are preserved. Windows sandbox sessions receive an exact-worktree, process-scoped Git trust setting without changing global Git configuration or sandbox permissions. Earlier comparison and failed trials remain in the [campaign review](../project/release-campaign-2026-09-05.md).

The [archived 0.3.0 certificate](../project/evidence/history/live-provider-d2ad9eff2ebac61aa17eda5e027520b1a5d65829ed24e7078a85bef1c5f2446f.json) covers `gpt-5.6-luna` in its recorded environment. Regenerate a certificate with `npm run provider:evidence -- --live --model <id>` when the offered model, CLI version, or environment changes.

Earlier beta records for Codex CLI 0.153.1 and gpt-5.4-mini are preserved as [historical smoke evidence](evidence/codex-windows.json), including the [initial failed check](evidence/codex-windows-initial.json). They are not used to establish current model availability or stable support.

In an earlier Windows trial, Claude Code 2.1.158 reported a saved login but returned an expired OAuth error on the request. The [historical report](evidence/claude-windows.json) records the blocked checks. Current bundled evidence for the APIs covers their protocols with mock tests.

Run `node scripts/provider-conformance.mjs --help` for opt-in live checks. The [0.4.2 release notes](../releases/0.4.2.md) link the published verification record.
