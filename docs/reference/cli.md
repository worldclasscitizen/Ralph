# CLI reference

All graph commands resolve the project through `--project <absolute-git-root>` or the current Git repository. JSON/NDJSON go to stdout; interactive guidance goes to stderr.

| Command | Meaning |
|---|---|
| plan "request" --json | Collect context, compile and save a reviewable plan |
| plan "request" --mode single | Request one worker plus integration and validation |
| plan "request" --arena | Compare design plans for a T2 or T3 change before approving execution |
| plan "request" --mode answer | Explicit read-only response path |
| plan --stdin --json | Read a request from stdin and emit the plan JSON |
| plan "request" --host-context /absolute/context.json | Add explicitly supplied host summary |
| plan --from-run legacy-id --json | New unapproved plan linked to preserved history |
| run "request" | Answer, save a requested plan, or ask for approval to run a change |
| run --plan run-id --yes | Approve and run an already reviewed saved plan |
| run --plan-stdin --yes | Approve and run reviewed plan JSON on stdin |
| run --plan run-id --yes --events ndjson | Stream durable execution events |
| graph show run-id --format json | Compiled graph |
| graph show run-id --format mermaid | Static diagram text |
| explain run-id --node node-id | Node result and associated events |
| respond run-id --request question-id --stdin | JSON string-map answers, same run ID |
| status [run-id] --watch | Current run projection |
| pause run-id [--from-chat] | Pause a run and save work for resumption |
| stop run-id | Request controlled interruption |
| stop run-id --force | Request cancellation; does not discard work |
| resume run-id | Continue confirmed execution state |
| usage | Deduplicated graph attempt usage |
| logs run-id --follow | Sequence-based event log |
| dashboard --open | Open the packaged dashboard for the project |
| dashboard --all --open | Include registered projects and their saved sessions |
| integrations install | Install the optional host Skills |
| doctor | Diagnose project, provider and catalog setup |
| auth setup | Show provider status, choose providers, transports, keys and models |
| auth status [--json] | Provider connection state only, without changes |
| auth login connection-id | Run the provider's own login command |
| auth add connection-id --key-stdin | Store an API key from stdin |
| config route set key --candidate connection=model@effort | Pin an approved candidate |
| catalog status \| diff \| update | Inspect or refresh the signed model catalog |
| config refresh | Rebuild project routes from the latest local catalog |
| benchmark run --suite todo-v3 --case todo-app | Run the Todo v3 workload from the current source checkout |
| benchmark usability baseline-id candidate-id | Open two delivered Todo apps for an anonymous local usability review |
| migrate --to 0.3 --dry-run | Classify legacy state without writing |
| migrate --to 0.3 | Preserve legacy state and write migration manifest |

Guided `ralph auth setup` needs a terminal. Scripted hosts can use `--provider`, `--method login|api`, `--connection`, `--key-stdin`, `--key-env NAME`, `--models a,b`, `--no-login` and `--assume-login`. `--assume-login` is required when a transport cannot report its own login state (Gemini CLI, Antigravity); the confirmation is stored as `trusted` on that connection. Host integrations run this same CLI, so provider setup behaves identically from Codex, Claude Code, Gemini CLI and Antigravity.

Host context JSON is `{ "summary": "Explicit context supplied by the host" }`. It cannot extend approval scope. A clarification response is `{ "clarify": "Target paths, desired behavior and completion checks" }`; use the actual question IDs returned by the run.

With no explicit mode, the planner reads the full request and provided context. It can answer, research, save a plan for later review, propose a change, or ask a focused question. Research can request a browser or screen interaction from a Computer Use host that supports the handoff. A successful answer uses the response from the initial model call and appears in the completed answer node's `result.summary`. `ralph run "request"` records that answer without an approval prompt. Use `--mode answer` for an explicit read-only request.

If the request asks for a plan only, even `ralph run` saves the proposal, returns `planOnly: true` and its run ID, and exits successfully before approval or execution. The proposal includes scope, dependencies, and verification. `ralph plan` explicitly prepares a result for review. To implement a reviewed plan later, use `ralph run --plan RUN_ID --yes` with the same ID.

`--arena` authorizes two read-only design calls and up to one judging call in addition to contract planning. Ralph checks both plans against the same scope and acceptance criteria. The saved plan records the selection and evidence for operator approval. Approved worker prerequisites are checked before model execution. A missing tool or unreadable input puts the run in `awaiting_input` with the reason.

Exit code 10 means approval, required input, recovery or other operator action is needed. In noninteractive execution, the response includes the run ID and structured question or pending state. Required consent is never inferred from elapsed time. For an automated change, inspect `plan` first and pass the approved plan by ID or stdin. In the current source checkout, the dashboard can also collect approvals and clarification responses. [Dashboard decisions](../dashboard/index.md#decisions-in-the-current-source-checkout)

Existing `init`, `doctor`, `auth`, `config`, `providers`, `catalog`, `integrations`, `capacity`, `history`, `recover`, `benchmark` and legacy `migrate` utilities remain available. `show` and `draft` are compatibility utilities; new hosts should use graph commands.

Use the [legacy migration guide](../migration/v0.3.md) for retained v0.2 histories and the [benchmark guide](../reliability/benchmarks.md) for suite versions and comparisons.
