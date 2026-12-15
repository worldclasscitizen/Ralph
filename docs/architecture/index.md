# Graph execution architecture

Ralph executes the dependency graph locally. Each worker runs its own improvement loop, and the run supervisor is the sole writer of execution state. This guide describes the Ralph 0.4.6 runtime.

## Contracts and identities

`src/graph/schema.ts` is the TypeBox/Ajv definition for graph revisions, node specifications, budgets and event payloads. `ExecutionPlan` contains the frozen configuration, contract, context, graph and envelope. Its canonical hash covers all of those values. `approvePlan` and `assertPlanApproved` enforce exact-plan approval; v0.2 hashes are not accepted.

| Identity | Lifetime |
|---|---|
| runId | Request through delivery |
| revision | One immutable DAG topology |
| nodeId / generation | Logical task and immutable input generation |
| iteration | Logical worker improvement count; retained across generations |
| invocationId | One logical model request |
| attemptId | One provider attempt |
| artifact ID | SHA-256 of canonical sanitized evidence |

Control stages (planning, clarification and approval) appear in the same event ledger but are separate from the executable work graph. Read-only answer mode contains no worker or integration node. A single-worker change still has integration and validation nodes.

Automatic planning reads the full request and supplied context in the first planner call. Its response schema distinguishes a direct answer, read-only research, a plan for later review, a proposed change, and a focused clarification. The run records a prepared answer in a read node without a second model invocation. Plans and proposed changes go through independent contract review, which checks the original request and the draft for intent, scope, and risk. The plan records the higher risk tier and its rationale. A plan-only request ends after saving the unapproved graph. Later approval can start execution using the same plan ID. When supported by the host, a research node can request Computer Use during the run and continue using the host’s observations.

Task playbooks give the planner, workers, and reviewers evidence requirements for their work. For example, reproducible bug fixes and performance changes can add a pre-change baseline. Coding conventions come from relevant repository guidance and nearby code. Ralph can include them in worker instructions or add a separate review after integration when the change warrants it. [Verification](../reliability/verification.md)

## Compilation and scheduling

`compileGraph` rejects duplicate IDs, unknown references, cycles, unapproved paths, traversal, unavailable declared capabilities, unknown verification commands, and workers disconnected from final integration/validation. The compiler builds each node’s inputs before the node runs.

When workers implement opposite sides of an interface, the planner defines a shared operation with its input, success result, failure signal, caller response and invariants. Ralph rejects missing rules for declared file handoffs or conflicting shared resources, unknown participants, duplicate operations and identical success and failure signals. The planner must identify implicit interactions that cannot be inferred from file paths. Both workers and the final reviewer receive the same terms. A shared interface does not create an ordering edge. Changing a rule invalidates both participants and their dependents. Older approved graphs without the field remain readable.

The planner returns a structured proposal for worker jobs. Ralph builds the integration and verification nodes and records whether each proposal passed its graph checks. Workers can declare output files, which producer supplies each input, and shared resources. The compiler validates the file paths and inserts artifact dependencies for explicit file handoffs. New proposals with overlapping writers require approved ordering through an artifact dependency. Legacy graphs retain the automatic dependency behavior. The scheduler keeps nodes that conflict over a declared shared resource from running together. A producer must provide its declared output before the consumer can use it.

Only all-of dependencies are supported. Ready nodes are ordered by the number of downstream tasks, then their original order. Completed predecessors never wait for unrelated worker iterations. The supervisor shares a connection semaphore and a conservative verifier semaphore. Verifier commands execute serially across workers because arbitrary project tests may share ports or external resources.

By default, each run can execute five graph nodes at once and submit up to five simultaneous model calls per connection. A revision can contain up to 32 nodes, with 64 node generations across eight revisions. The defaults allow two integration repairs, 256 total attempts, and six iterations per logical worker. Ralph records active runtime without imposing a session deadline. The plan includes these limits, and changing them invalidates its approval.

## State and persistence

Run states: planning, awaiting_input, ready, running, stopping, paused, completed, failed, cancelled.

Node states: pending, queued, running, verifying, retry_wait, blocked, completed, failed, cancelled, interrupted. `runtime/transitions.ts` validates legal transitions before append. Completion requires a matching node result. Terminal runs cannot be silently reopened.

At project initialization, `statePaths` resolves the Git-internal root. Workers receive that resolved location; they never recompute it from their own worktree.

```text
<git-path-ralph>/
  config.json
  locks/graph-owner.json
  runs/<run-id>/
    plan.json
    context.json
    question.json                 # only while needed
    events.jsonl
    snapshot.json
    nodes/<node-id>/<generation>/
      workspace.json
      loop.json
    artifacts/<sha256>.json
    commands/<command-id>.json
    workspaces/<node-id>-<generation>/
    integration/delivery.json
```

Graph revisions are authoritative `graph.revised` ledger events. Snapshots are derived caches. The ledger and `plan.json` preserve the authoritative graph specifications.

Appends are serialized, schema validated, sequence numbered and hash chained. The event is fsynced before its caller receives success. Snapshots use write/fsync/rename. Replay never invokes providers or Git. A truncated tail is copied aside and repaired by the owning recovery operation. A corrupt middle record blocks recovery. Local filesystem and Git semantics are required; network-mounted run state is unsupported.

`RunStore` provides append/readAfter/loadSnapshot/saveSnapshot/putArtifact, plus validated projections and ownership. Artifacts are immutable and checked on retrieval. Project locks contain run ID, PID, process start time and an ownership token. A live PID is conservatively treated as live, even when process identity cannot be proven.

## Worker acceptance

A worker restores immutable input, invokes the selected provider, checks its path scope, runs deterministic verifiers, and obtains an independent assessment. It checkpoints evidence before committing. A durable loop receipt reconciles interruption immediately before or after the Git commit; evidence and input digests must still match before reuse.

New files are staged before evidence diffs, so created files and binary changes are represented. Final validation compares the entire result against the original base HEAD, including already committed worker changes. A provider exit code or self-reported success is insufficient.

Feedback contains observations, findings, unresolved criteria and failure fingerprints. It does not record hidden reasoning. A different provider is preferred for evaluation when approved and available; same-provider evaluation is labeled. Reviewers receive evidence in fresh model sessions.

## Revisions and integration

Each replan is recorded as a graph revision. `reviseGraph` increments affected generations and downstream generations, keeps unchanged completed nodes, and refuses to mutate active input. Old generations remain in the ledger. Failed final integration or verification creates a repair worker depending on the completed original workers, followed by fresh integration and verification generations. Repair retains the logical iteration budget.

When a required node blocks execution, the supervisor records the failure stage and diagnoses it in an isolated workspace using an approved model route. A confirmed transient local error receives one targeted retry. A repair worker can continue from a saved worker checkpoint and apply changes to the approved files. A missing input can be added as an artifact dependency from an already completed worker. The graph compiler checks each revision and retains completed results whose inputs are unchanged. Recovery revisions count against the plan's repair, revision and invocation budgets.

A failed final review adapter can be repaired automatically when the adapter uses a workspace-relative script, the script is in the approved write scope, and a separate approved review route can check the fix. The original verifier commands and final review still run. External tools, uncertain effects and approvals beyond the current plan require operator input. Recovery decisions and the set of reused nodes are recorded in the journal.

Each result exports only the difference between its input commit and output commit. Dependency results are deduplicated and applied in topological order. Binary, deletion and rename changes use Git patches. Final integration conflicts are committed as an isolated failed-input snapshot with the rejected patches and error evidence. A new repair worker starts from that snapshot, resolves the conflict, and passes independent verification before integration resumes. Conflicts while assembling an intermediate worker input remain blocked for inspection. A validator never edits code to make its own check pass.

Delivery constructs one result commit parented by the starting HEAD and records a durable receipt. Git's prepared reference transaction locks HEAD and its branch while the runtime rechecks the original branch, HEAD and working tree. A guarded two-tree checkout and compare-and-swap reference update deliver the commit. Existing result receipts make replay after successful delivery idempotent. User changes preserve the result branch and require inspection. No forced reset or automatic push occurs.

If the process dies during the checkout portion of delivery, use the preserved index, worktree, and result branch to inspect the workspace before retrying. [Recovery](recovery.md)

## Failure semantics

| Stage | Bounded behavior |
|---|---|
| Context | Optional files may be missing; invalid required input is surfaced |
| Contract planner | Up to three proposals with independent review |
| Graph planner | Up to three proposals. Ralph can fall back to a single worker when the contract allows it, and asks for input when a required split cannot be established. |
| Router | Deterministic approved candidates, pins and comparable history |
| Worker | Six logical iterations, repeated-failure and stagnation stops |
| Integrator | Deterministic Git application; final conflicts produce bounded repair revisions |
| Validator | Commands and independent rubric; repair revisions bounded |
| Supervisor | Ledger replay; uncertain invocations prevent duplicate work |

For an invocation without a confirmed outcome, automatic process replacement is prohibited. Recover the actual process/workspace first and, when uncertain, form a new reviewed plan. Inspect external effects before choosing how to continue.

## Library

```ts
import { planRun, approvePlan, startRun, resumeRun, submitResponse, watchRun } from '@worldclasscitizen/ralph';
const plan = await planRun(projectRoot, request);
// Present the complete plan and obtain explicit approval in the host.
const state = await startRun(approvePlan(plan));
```

`startRun` accepts an AbortSignal. `resumeRun(projectRoot, runId)` uses the saved approval. `watchRun` yields sequence-based events and stops at terminal or input-waiting states. The deprecated `executeContract` rejects old approvals.
