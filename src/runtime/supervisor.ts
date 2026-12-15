import { frameDigest, reusableEvidence, requireRunnableChecks, runBrowserChecks, type IntegratedResult } from "./verification-retry.js";
import { reviewIntegration, workerReviewEvidence } from "./review-evidence.js";
import { recoverOwner } from "./recovery.js";
import { ConnectionLimits } from "../gateway/limits.js";
import { access, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  assertPlanApproved,
  planHash,
  type ExecutionPlan,
} from "../interaction/approval.js";
import { statePaths } from "../state.js";
import { RunStore } from "../storage/run-store.js";
import { providerHistoryWriter } from "../storage/provider-history.js";
import { durableWrite } from "../storage/journal.js";
import { NodeExecutionError, schedule } from "../graph/scheduler.js";
import {
  artifactAncestors,
  topological,
  compileGraph,
} from "../graph/compiler.js";
import {
  digest,
  type NodeResult,
  type NodeSpec,
  type GraphRunState,
  type GraphRevision,
  type PauseSource,
} from "../graph/schema.js";
import { ProviderGateway } from "../gateway/gateway.js";
import { routesFor } from "../gateway/routing.js";
import { BudgetCounter } from "./budget.js";
import { FINAL_CONFIRMATION, pendingCommands } from "./commands.js";
import { agreementInstructions } from "../graph/agreements.js";
import { applyDirection, directionConstraint } from "./direction.js";
import { recoverFailedNode, recoveryCandidates, reviewerRepairAudit } from "./failure-recovery.js";
import { executeResearch } from "./research.js";
import { todoCrossReviewRoutes } from "../gateway/benchmark-routing.js";
import { BASELINE_NODE, CONVENTION_NODE } from "../playbooks.js";
import { ConventionReviewSchema, conventionGuidance, parseConventionReview } from "../conventions.js";
import { assertProofInputsUnchanged, captureBaseline, comparePlaybookProof, proofConditions, verifyTodoBrowser } from "./quality.js";
import { verificationFiles } from "./prerequisites.js";
import {
  IntegrationConflict,
  WorkspaceManager,
  git,
} from "../workspace/manager.js";
import { deliverResult } from "../workspace/integration.js";
import { runRalphLoop } from "../loop/runner.js";
import { runVerifier, verifyDiffSnapshot, verificationEnvironment } from "../verifier.js";
import { gitHead, gitStatus } from "../git.js";
import { classifyRisk } from "../policy.js";
import { criticPrompt } from "../prompts.js";
import { evaluateAssessment, assessmentReader } from "../evaluator.js";
import { RalphError, redact } from "../util.js";

interface RecoveryJob {
  revision: number;
  key: string;
  promise: Promise<void>;
  result?: { value: Awaited<ReturnType<typeof recoverFailedNode>> } | { error: unknown };
}

function implementedRoutes(graph: GraphRevision, state: GraphRunState) {
  return graph.nodes.filter((node) => node.kind === "worker").flatMap((node) => {
    const connectionId = state.nodes[node.nodeId]?.connectionId;
    return connectionId ? [{ connectionId }] : [];
  });
}

export async function storeFor(
  projectRoot: string,
  runId: string,
): Promise<RunStore> {
  return new RunStore((await statePaths(projectRoot)).root, runId);
}
export async function startRun(
  approved: ExecutionPlan,
  options: { signal?: AbortSignal; resume?: boolean; hostComputerUse?: boolean; initialApproval?: boolean } = {},
): Promise<GraphRunState> {
  assertPlanApproved(approved);
  let plan = structuredClone(approved);
  const store = await storeFor(plan.projectRoot, plan.runId);
  if (options.resume) await recoverOwner(store.root);
  await store.acquire(undefined, true);
  let lastClock = Date.now();
  let clockActive = false;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let cancelled = false;
  let pauseSource: PauseSource | undefined;
  let finishing = false;
  let commandLoop: Promise<void> = Promise.resolve();
  const recoveryJobs = new Map<string, RecoveryJob>();
  const stop = () =>
    controller.abort(new Error("Execution stopped; partial work is retained"));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    await store.journal.read(true);
    let state = await store.state();
    if (["completed", "cancelled"].includes(state.status)) return state;
    if (options.initialApproval && (!["ready", "awaiting_input"].includes(state.status) ||
        Object.values(state.nodes).some((node) => node.status !== "pending" || node.startedAt)))
      throw new RalphError("This plan has already started", "run_conflict", 4);
    try {
      const saved = JSON.parse(
        await readFile(join(store.directory, "plan.json"), "utf8"),
      ) as ExecutionPlan;
      if (planHash(saved) !== planHash(approved))
        throw new RalphError(
          "Saved plan changed after approval",
          "approval_required",
          10,
        );
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (!options.resume && (await gitHead(plan.projectRoot)) !== plan.baseHead)
      throw new RalphError(
        "Project HEAD changed after planning",
        "approval_required",
        10,
      );
    if (!options.resume && (await gitStatus(plan.projectRoot)).trim())
      throw new RalphError(
        "Start requires a clean working tree",
        "dirty_worktree",
        3,
      );
    await durableWrite(
      join(store.directory, "plan.json"),
      JSON.stringify(plan),
    );
    if (!Object.keys(state.nodes).length)
      await store.append(
        { type: "graph.revised", payload: { graph: plan.graph } },
        1,
      );
    else plan.graph = compileGraph(await store.graph(), plan.envelope);
    const events = await store.readAfter();
    const finished = new Set(
      events
        .filter(
          (e) =>
            e.type === "invocation.finished" ||
            e.type === "invocation.reconciled",
        )
        .map((e) =>
          e.type === "invocation.finished" || e.type === "invocation.reconciled"
            ? e.payload.attemptId
            : "",
        ),
    );
    if (
      options.resume &&
      events.some(
        (e) =>
          e.type === "invocation.started" && !finished.has(e.payload.attemptId),
      )
    )
      throw new RalphError(
        "An invocation has no confirmed outcome. Inspect preserved work and process state before starting a new plan.",
        "uncertain_invocation",
        10,
      );
    const budget = new BudgetCounter(plan.budget, state.attempts);
    const signal = AbortSignal.any([
      controller.signal,
      ...(options.signal ? [options.signal] : []),
    ]);
    const gateway = new ProviderGateway(plan.config, budget,
      (event) => store.append(event, plan.graph.revision),
      undefined, providerHistoryWriter(store.directory),
    );
    for (const e of events)
      if (e.type === "circuit.changed")
        gateway.circuits.restore(e.payload.key, e.payload.retryAt);
    const verificationLimits = new ConnectionLimits(1);
    const manager = new WorkspaceManager(
      plan.projectRoot,
      store,
      plan.baseHead,
    );
    const deliveryReceipt = join(store.directory, "integration", "delivery.json");
    let discardRequested = Object.values(state.commands).some(
      (x) => (x as { discard?: boolean })?.discard,
    );
    const discard = async () => {
      await manager.discard();
      await store.append({
        type: "run.status",
        payload: { status: "cancelled", message: "Run changes discarded." },
      }, plan.graph.revision);
    };
    if (discardRequested) {
      await discard();
      return store.state();
    }
    let held: ReadonlySet<string> | undefined;
    let finalApproved = events.some(
      (e) => e.graphRevision === plan.graph.revision &&
        e.type === "command.applied" &&
        (e.payload.result as { finalApproval?: boolean })?.finalApproval,
    );
    lastClock = Date.now();
    clockActive = true;
    const processCommands = async () => {
      for (const cmd of await pendingCommands(store)) {
        if (cmd.type === "steer" || cmd.type === "discard") continue;
        if (cmd.expectedRevision !== plan.graph.revision) {
          await store.append(
            {
              type: "command.applied",
              payload: {
                commandId: cmd.commandId,
                result: { error: "revision_conflict" },
              },
            },
            plan.graph.revision,
          );
          continue;
        }
        if (cmd.type === "pause" || cmd.type === "stop" || cmd.type === "cancel") {
          const latest = await store.state();
          if (finishing || signal.aborted || ["completed", "failed", "cancelled"].includes(latest.status)) {
            await store.append(
              { type: "command.applied", payload: { commandId: cmd.commandId, result: { error: "The run is no longer active." } } },
              plan.graph.revision,
            );
            continue;
          }
        }
        if (cmd.type === "approve_final") finalApproved = true;
        if (cmd.type === "cancel") cancelled = true;
        const shouldPause = cmd.type === "pause" || cmd.type === "stop";
        if (shouldPause)
          pauseSource = cmd.source ?? "cli";
        if (shouldPause || cmd.type === "cancel") stop();
        await store.append(
          {
            type: "command.applied",
            payload: {
              commandId: cmd.commandId,
              result: {
                accepted: true,
                ...(cmd.type === "approve_final"
                  ? { finalApproval: true }
                  : {}),
                ...(cmd.note ? { note: redact(cmd.note) } : {}),
              },
            },
          },
          plan.graph.revision,
        );
        if (shouldPause) {
          await store.append(
            { type: "run.status", payload: { status: "stopping", pauseSource } },
            plan.graph.revision,
          );
        }
      }
      const now = Date.now();
      await store.append(
        { type: "runtime.elapsed", payload: { ms: now - lastClock } },
        plan.graph.revision,
      );
      lastClock = now;
    };
    await store.append(
      { type: "run.status", payload: { status: "running" } },
      plan.graph.revision,
    );
    await processCommands();
    timer = setInterval(() => {
      commandLoop = commandLoop
        .then(processCommands)
        .catch((e) => controller.abort(e));
    }, 1000);
    if (options.resume) {
      state = await store.state();
      for (const n of plan.graph.nodes) {
        const s = state.nodes[n.nodeId];
        if (s && ["running", "verifying", "retry_wait"].includes(s.status))
          await store.append(
            {
              type: "node.status",
              payload: {
                nodeId: n.nodeId,
                generation: n.generation,
                status: "interrupted",
              },
            },
            plan.graph.revision,
          );
        if (
          s &&
          !["completed", "cancelled", "pending", "queued"].includes(s.status)
        )
          await store.append(
            {
              type: "node.status",
              payload: {
                nodeId: n.nodeId,
                generation: n.generation,
                status: "pending",
              },
            },
            plan.graph.revision,
          );
      }
    }
    const dependencies = async (node: NodeSpec, plan: ExecutionPlan): Promise<NodeResult[]> => {
      const current = await store.state();
      return topological(plan.graph)
        .filter((id) => artifactAncestors(plan.graph, node.nodeId).has(id))
        .map((id) => current.nodes[id]?.result)
        .filter((r): r is NodeResult =>
          Boolean(
            r?.outcome === "completed" &&
            ["worker", "read"].includes(
              plan.graph.nodes.find((n) => n.nodeId === r.nodeId)?.kind ?? "",
            ),
          ),
        );
    };
    const execute = async (node: NodeSpec, signal: AbortSignal, plan: ExecutionPlan): Promise<NodeResult> => {
      if (node.kind === "worker") {
        const rows = node.nodeId === "repair" || node.nodeId.startsWith("recover-")
          ? await store.readAfter()
          : [];
        const event = rows.findLast(
          (e) => e.type === "graph.revised" && e.payload.recovery?.workerId === node.nodeId &&
            e.payload.graph.nodes.some((n) => n.nodeId === node.nodeId && n.generation === node.generation),
        );
        const recovery = event?.type === "graph.revised" ? event.payload.recovery : undefined;
        const source = rows.findLast((e) =>
          e.type === "node.status" &&
          (recovery
            ? e.seq < event!.seq && e.payload.nodeId === recovery.nodeId &&
              e.payload.generation === recovery.generation && ["blocked", "failed"].includes(e.payload.status)
            : node.nodeId === "repair" && plan.graph.reason === "repair" &&
              e.graphRevision === plan.graph.parentRevision && e.payload.status === "failed" &&
              plan.graph.nodes.some((n) => n.nodeId === e.payload.nodeId && ["integrate", "validate"].includes(n.kind))),
        );
        const previous = source?.type === "node.status" ? source.payload.result : undefined;
        const fix = recovery?.evidenceId
          ? await store.artifact(recovery.evidenceId) as { paths: string[]; instruction: string; originalEvidence?: string[] }
          : undefined;
        const outcome = await runRalphLoop({
          inputBase: recovery?.inputHead ?? previous?.outputHead,
          repairEvidence: rows.length
            ? {
                instruction: fix?.instruction,
                evidence: await Promise.all((fix?.originalEvidence ?? previous?.evidenceIds ?? []).map((id) => store.artifact(id))),
              }
            : undefined,
          repairPaths: fix?.paths,
          reviewRoute: fix && node.nodeId === "repair" && source?.type === "node.status" &&
            source.payload.failure?.stage === "review" ? reviewerRepairAudit(plan) : undefined,
          plan,
          node,
          store,
          gateway,
          manager,
          dependencies: await dependencies(node, plan),
          shouldYield: () => held?.has(node.nodeId) ?? false,
          signal,
          verificationLimits,
        });
        const result = recovery?.patchBase ? { ...outcome, inputHead: recovery.patchBase } : outcome;
        const outputs = node.flow?.outputs ?? [];
        if (result.outcome !== "completed" || !outputs.length) return result;
        const entries = result.workspace && result.outputHead
          ? await git(result.workspace, ["--literal-pathspecs", "ls-tree", "-rz", result.outputHead, "--", ...outputs])
          : "";
        const tracked = new Set(entries.split("\0")
          .filter((entry) => /^100[0-7]{3} blob /.test(entry))
          .map((entry) => entry.slice(entry.indexOf("\t") + 1)));
        const missing = outputs.filter((path) => !tracked.has(path));
        if (!missing.length) return { ...result, outputPaths: outputs };
        const summary = "검증된 작업 결과에 필요한 파일이 없습니다. " + missing.join(", ");
        const artifactId = await store.putArtifact({ missingOutputs: missing, head: result.outputHead });
        await store.append({
          type: "evidence.saved", payload: { nodeId: node.nodeId, artifactId, summary },
        }, plan.graph.revision);
        return { ...result, outcome: "failed", summary, evidenceIds: [...result.evidenceIds, artifactId] };
      }
      if (node.nodeId === BASELINE_NODE && plan.contract.playbook) {
        const workspace = await manager.prepare(node.nodeId, node.generation, []);
        const before = await captureBaseline(workspace.root, plan.contract, signal);
        const summary = before.expected ? "기준 동작을 기록했습니다." : "변경 전 실행에서 예상한 증상 또는 기준값을 확인하지 못했습니다.";
        const artifactId = await store.recordEvidence(node.nodeId, plan.graph.revision, summary, before.result);
        if (!before.expected) throw new RalphError(summary, "playbook_evidence_missing", 10);
        return {
          nodeId: node.nodeId, generation: node.generation, inputDigest: workspace.inputDigest,
          inputHead: workspace.inputHead,
          outcome: "completed", artifactIds: [artifactId], evidenceIds: [artifactId], summary,
        };
      }
      if (node.nodeId === CONVENTION_NODE && plan.conventions?.independent) {
        const current = await store.state();
        const integrated = plan.graph.nodes.find((entry) => entry.kind === "integrate");
        const parent = integrated && current.nodes[integrated.nodeId]?.result;
        if (!parent?.workspace) throw new RalphError("Convention review needs integrated files", "invalid_graph", 4);
        const conventions = plan.conventions;
        const { routes, hardPin } = routesFor(plan.config, plan.contract, "critic");
        const reviews = plan.config.benchmarkRouting === "todo"
          ? todoCrossReviewRoutes(plan.config, implementedRoutes(plan.graph, current))
          : routes;
        const diff = await git(parent.workspace, ["diff", plan.baseHead, "HEAD", "--"]);
        const prompt = [
          "Review material coding conventions introduced by the integrated diff. Report explicit source rules for naming, formatting and code organization. Functional behavior and its interpretation are assessed by final validation.",
          'Return {"findings":[{"path":"changed file","rulePath":"supplied rule or example file","detail":"specific observation with a relevant line"}]}. Use an empty list if none. Report observed issues only.',
          conventionGuidance(conventions), diff,
        ].join("\n");
        const response = await (async () => {
          await gateway.waitForReviewRoute(hardPin ? reviews.slice(0, 1) : reviews, signal);
          return gateway.invoke(reviews, {
            runId: plan.runId, nodeId: node.nodeId, generation: node.generation,
            role: "critic", projectRoot: parent.workspace!, writePaths: [], prompt,
            outputSchema: ConventionReviewSchema, evidenceOnly: true,
          }, signal, (text) => parseConventionReview(text, conventions), hardPin);
        })().catch((error) => { throw new NodeExecutionError("review", error); });
        const findings = parseConventionReview(response.result.text, conventions);
        const blocked = findings.some((finding) =>
          conventions.sources.some((source) => source.kind === "document" && source.path === finding.rulePath));
        const summary = findings.length
          ? findings.map((finding) => finding.path + " · " + finding.rulePath + " · " + finding.detail).join("\n")
          : "변경한 코드에서 적용 가능한 규칙 위반을 발견하지 않았습니다.";
        const artifactId = await store.putArtifact({ findings, sources: conventions.sources.map((source) => source.path) });
        await store.append({
          type: "evidence.saved", payload: { nodeId: node.nodeId, artifactId, summary },
        }, plan.graph.revision);
        return {
          nodeId: node.nodeId, generation: node.generation,
          inputDigest: digest({ input: parent.inputDigest, head: parent.outputHead, conventions }),
          outcome: blocked ? "failed" : "completed", artifactIds: [artifactId], evidenceIds: [artifactId], summary,
        };
      }
      if (node.kind === "read") {
        let summary: string;
        const inputs = plan.research ? await dependencies(node, plan) : [];
        const answer = plan.preparedAnswer;
        if (plan.research) {
          summary = await executeResearch({
            plan, node, inputs, gateway, store, signal,
            hostAvailable: options.hostComputerUse === true,
          });
        } else if (answer) {
          await store.append({
            type: "route.selected",
            payload: {
              nodeId: node.nodeId,
              connectionId: answer.connectionId,
              modelId: answer.modelId,
              reason: "Answer prepared during request planning",
            },
          }, plan.graph.revision);
          summary = redact(answer.text);
        } else {
          const r = routesFor(plan.config, plan.contract, "contractPlanner");
          const outcome = await gateway.invoke(
            r.routes,
            {
              runId: plan.runId,
              nodeId: node.nodeId,
              role: "contractPlanner",
              projectRoot: plan.projectRoot,
              prompt: `Read-only response. Do not modify files. ${plan.context.request}\nContext: ${JSON.stringify(plan.context.sources)}`,
            },
            signal,
            undefined,
            r.hardPin,
          );
          summary = redact(outcome.result.text);
        }
        const artifactId = await store.putArtifact({
          summary,
        });
        return {
          nodeId: node.nodeId,
          generation: node.generation,
          inputDigest: plan.research
            ? digest({ context: plan.context, node, inputs: inputs.map((input) => input.artifactIds) })
            : digest(plan.context),
          outcome: "completed",
          artifactIds: [artifactId],
          evidenceIds: [],
          summary,
        };
      }
      if (node.kind === "integrate") {
        let input;
        try {
          const repair =
            plan.graph.reason === "repair"
              ? (await store.state()).nodes.repair?.result
              : undefined;
          input = await manager.prepare(
            node.nodeId,
            node.generation,
            repair?.outputHead ? [] : await dependencies(node, plan),
            { baseHead: repair?.outputHead, retainConflicts: true },
          );
        } catch (e) {
          if (!(e instanceof IntegrationConflict)) throw e;
          const artifactId = await store.putArtifact({
            summary: "Resolve conflicts against the complete approved contract",
            errors: e.input.conflictErrors,
          });
          return {
            nodeId: node.nodeId,
            generation: node.generation,
            inputDigest: e.input.inputDigest,
            inputHead: plan.baseHead,
            outputHead: e.input.inputHead,
            workspace: e.input.root,
            outcome: "failed",
            artifactIds: [artifactId],
            evidenceIds: [artifactId],
            summary:
              "Git conflicts retained in the integration snapshot; repair required",
          };
        }
        return {
          nodeId: node.nodeId,
          generation: node.generation,
          inputDigest: input.inputDigest,
          inputHead: plan.baseHead,
          outputHead: input.inputHead,
          workspace: input.root,
          outcome: "completed",
          artifactIds: [],
          evidenceIds: [],
          summary: "Dependency artifacts integrated",
        };
      }
      const current = await store.state();
      const parent = plan.graph.edges
        .filter((e) => e.to === node.nodeId)
        .map((e) => current.nodes[e.from]?.result)
        .find((r) => r?.workspace);
      const workspace = parent?.workspace;
      if (!parent || !workspace)
        throw new RalphError(
          "Final validation requires integrated input",
          "invalid_graph",
          4,
        );
      const verifyHead = async () => {
        if (await gitHead(workspace) !== parent.outputHead)
          throw new RalphError("Integrated files changed after preparation", "input_changed", 10);
      };
      await verifyHead();
      const verificationReceipt = join(store.directory, "nodes", node.nodeId, String(node.generation), "integrated-verification.json");
      const verificationInput = digest({ node, input: parent.inputDigest, head: parent.outputHead, contract: plan.contract });
      const conditions = plan.contract.playbookProof ? await proofConditions(workspace, plan.contract) : undefined;
      const environment = conditions?.environment ?? verificationEnvironment();
      const files = await verificationFiles(workspace, plan.contract.requiredArtifacts);
      let result: IntegratedResult | undefined;
      try {
        const receipt = JSON.parse(await readFile(verificationReceipt, "utf8"));
        const evidence = await store.artifact(receipt.artifactId) as { input: string; result: IntegratedResult; environment?: typeof environment; conditions?: typeof conditions; files?: typeof files };
        if (evidence.input !== verificationInput || (await gitStatus(workspace)).trim())
          throw new RalphError("Integrated verification input changed", "input_changed", 10);
        if (files && evidence.files && digest({ environment: evidence.environment, conditions: evidence.conditions, files: evidence.files }) ===
            digest({ environment, conditions, files }) && await reusableEvidence(evidence.result)) {
          result = evidence.result;
          await store.append({ type: "evidence.saved", payload: {
            nodeId: node.nodeId, artifactId: receipt.artifactId, summary: "같은 통합 결과와 실행 환경의 자동 검사 기록을 재사용합니다.",
          } }, plan.graph.revision);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (!result) {
        result = await runVerifier(workspace, plan.config, plan.envelope.verifierIds, plan.contract.requiredArtifacts, {
          riskTier: classifyRisk(plan.contract), contract: plan.contract, signal, baseHead: plan.baseHead,
        });
        await verifyDiffSnapshot(workspace, plan.baseHead, parent.outputHead!, result);
        await requireRunnableChecks(store, node.nodeId, plan.graph.revision, result);
        if (conditions) await assertProofInputsUnchanged(workspace, plan.contract, conditions);
        const playbookProof = await comparePlaybookProof(store, plan.contract, result, conditions);
        if (playbookProof) result.summary += "\n" + playbookProof;
        if (result.ok && plan.config.benchmarkRouting === "todo") {
          const browser = await runBrowserChecks(
            () => verifyTodoBrowser(store, workspace, parent.outputHead!, signal, plan.config.todoBenchmarkVersion),
            async (message) => {
              await store.recordEvidence(node.nodeId, plan.graph.revision, "브라우저 검사 도구에서 결과를 받지 못했습니다.", { message });
              await verifyHead();
              const observed = await verificationFiles(workspace, plan.contract.requiredArtifacts);
              if (!files || !observed || (await gitStatus(workspace)).trim() ||
                  digest({ environment, files }) !== digest({ environment: verificationEnvironment(), files: observed }))
                throw new RalphError("Browser check inputs changed", "input_changed", 10);
              if (conditions) await assertProofInputsUnchanged(workspace, plan.contract, conditions);
            }, signal);
          result.ok = browser.ok;
          if (!browser.ok) result.exitCode = 1;
          result.failedChecks = browser.failedChecks;
          if (browser.images) {
            result.images = browser.images;
            result.imageDigest = await frameDigest(browser.images);
          }
          result.summary += "\n" + browser.summary;
        }
        await verifyHead();
        if (result.ok && files && !(await gitStatus(workspace)).trim()) {
          const artifactId = await store.putArtifact({ input: verificationInput, environment, conditions, files, result });
          await durableWrite(verificationReceipt, JSON.stringify({ artifactId }));
        }
      }
      const verification = result;
      const diff = await git(workspace, [
        "diff",
        plan.baseHead,
        "HEAD",
        "--",
      ]);
      const scope = {
        stage: "integration" as const,
        nodeId: node.nodeId,
        inputHead: plan.baseHead,
        dependencies: [{ nodeId: parent.nodeId, outcome: parent.outcome, evidenceIds: parent.evidenceIds }],
        completedWorkers: await Promise.all(plan.graph.nodes.filter((n) => n.kind === "worker")
          .map((n) => workerReviewEvidence(store, current.nodes[n.nodeId]!.result!))),
      };
      const directions = [...plan.graph.nodes.filter((n) => n.direction).map(directionConstraint), ...agreementInstructions(plan.graph)];
      const reviewContract = directions.length
        ? { ...plan.contract, constraints: [...plan.contract.constraints, ...directions] }
        : plan.contract;
      const reviewed = await (async () => {
        const readAssessment = await assessmentReader(plan.contract.taskType, plan.contract.playbook);
        return reviewIntegration(async (recheck) => {
          const role = recheck ? "adjudicator" : "critic";
          const { routes, hardPin } = routesFor(plan.config, plan.contract, role);
          const reviewRoutes = plan.config.benchmarkRouting === "todo"
            ? todoCrossReviewRoutes(plan.config, implementedRoutes(plan.graph, current))
            : routes;
          await gateway.waitForReviewRoute(hardPin ? reviewRoutes.slice(0, 1) : reviewRoutes, signal);
          const review = await gateway.invoke(
            reviewRoutes,
            {
              runId: plan.runId,
              nodeId: node.nodeId,
              generation: node.generation,
              role,
              ...(reviewContract.playbook ? { playbook: { id: reviewContract.playbook, phase: "review" } } : {}),
              projectRoot: workspace,
              outputSchema: readAssessment.schema,
              evidenceOnly: true,
              ...(verification.images ? { imagePaths: verification.images } : {}),
              prompt: (await criticPrompt(reviewContract, recheck ? "adjudication" : "post", {
                recheck,
                head: await gitHead(workspace),
                status: await gitStatus(workspace),
                diff,
                verifier: verification.summary,
                scope,
              })) + "\n" + conventionGuidance(plan.conventions?.independent ? undefined : plan.conventions),
            },
            signal,
            readAssessment,
            hardPin,
          );
          const assessment = readAssessment(review.result.text);
          const evaluation = await evaluateAssessment(plan.contract.taskType, assessment, {
            workerOk: true,
            verifierOk: verification.ok,
            playbook: plan.contract.playbook,
          });
          return { assessment, evaluation };
        });
      })().catch((error) => {
        throw new NodeExecutionError("review", error);
      });
      await verifyHead();
      const { evaluation } = reviewed;
      const artifactId = await store.putArtifact({
        scope,
        reproduction: { input: verificationInput, head: parent.outputHead, environment, conditions, files },
        verifier: result,
        ...reviewed,
        diff,
      });
      await store.append(
        {
          type: "evidence.saved",
          payload: {
            nodeId: node.nodeId,
            artifactId,
            summary: evaluation.reason,
          },
        },
        plan.graph.revision,
      );
      return {
        ...parent,
        nodeId: node.nodeId,
        generation: node.generation,
        outcome:
          result.ok && evaluation.verdict === "pass" ? "completed" : "failed",
        artifactIds: [artifactId],
        evidenceIds: [artifactId],
        summary: evaluation.reason,
      };
    };
    let repairs = events.filter((e) => e.type === "graph.revised" && e.payload.graph.reason === "repair").length;
    const attemptedRecovery = new Set<string>();
    const recoveryWaits = new Map<string, { message: string; operator?: true }>();
    const pollRecovery = async (current: GraphRunState) => {
      for (const [nodeId, finished] of recoveryJobs) {
        const result = finished.result;
        if (!result) continue;
        recoveryJobs.delete(nodeId);
        if (finished.revision !== plan.graph.revision) {
          attemptedRecovery.delete(finished.key);
          continue;
        }
        if ("error" in result) throw result.error;
        const recovered = result.value;
        if (recovered && "apply" in recovered) {
          try {
            const applied = await recovered.apply();
            if (applied.requeued) attemptedRecovery.delete(finished.key);
            else {
              repairs++;
              finalApproved = false;
            }
            plan = { ...plan, graph: applied.graph };
            recoveryWaits.delete(nodeId);
            return { graph: plan.graph, refresh: true, background: true };
          } catch (error) {
            if (!(error instanceof RalphError)) throw error;
            recoveryWaits.set(nodeId, { message: error.message });
            await store.recordEvidence(nodeId, plan.graph.revision, "복구 적용을 멈췄습니다.", { reason: error.message });
          }
        } else if (recovered) {
          recoveryWaits.set(nodeId, { message: recovered.waiting, operator: recovered.operator });
          await store.recordEvidence(nodeId, plan.graph.revision, "자동 복구를 멈췄습니다.", { reason: recovered.waiting });
        }
      }
      for (const { key, target } of recoveryCandidates(plan, current)) {
        if (recoveryJobs.size >= plan.budget.concurrency) break;
        if (attemptedRecovery.has(key) || recoveryJobs.has(target.node.nodeId)) continue;
        attemptedRecovery.add(key);
        const job: RecoveryJob = { revision: plan.graph.revision, key, promise: Promise.resolve() };
        job.promise = recoverFailedNode(store, plan, current, gateway, manager, signal, repairs, target).then(
          (value) => { job.result = { value }; },
          (error: unknown) => { job.result = { error }; },
        );
        recoveryJobs.set(target.node.nodeId, job);
      }
      return { graph: plan.graph, background: recoveryJobs.size > 0 };
    };
    for (;;) {
      state = await schedule(
        plan.graph,
        store,
        plan.budget.concurrency,
        (node, nodeSignal, graph) => execute(node, nodeSignal, { ...plan, graph }),
        signal,
        plan.mode === "answer" ? undefined : async (current, active) => {
          const commands = (await pendingCommands(store, current)).filter(
            (cmd) => cmd.type === "steer" || cmd.type === "discard",
          );
          if (commands.length) {
            let deliveryStarted = false;
            try {
              await access(deliveryReceipt);
              deliveryStarted = true;
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
            }
            if (deliveryStarted) {
              for (const cmd of commands)
                await store.append({
                  type: "command.applied",
                  payload: {
                    commandId: cmd.commandId,
                    result: { error: "Result delivery has already started." },
                  },
                }, plan.graph.revision);
              return { graph: plan.graph };
            }
          }
          const discardCommand = commands.find((cmd) => cmd.type === "discard");
          if (discardCommand) {
            const accepted = discardCommand.expectedRevision === plan.graph.revision;
            await store.append({
              type: "command.applied",
              payload: {
                commandId: discardCommand.commandId,
                result: accepted
                  ? { accepted: true, discard: true }
                  : { error: "The graph changed. Review the latest revision and try again." },
              },
            }, plan.graph.revision);
            if (accepted) {
              discardRequested = true;
              controller.abort(new Error("Run cancelled by discard request"));
              return { graph: plan.graph };
            }
          }
          let nextHeld: ReadonlySet<string> | undefined;
          for (const command of commands) {
            if (command.type !== "steer") continue;
            const next = await applyDirection(store, plan, current, active, command);
            nextHeld = next.held;
            if (next.graph.revision !== plan.graph.revision) {
              plan = { ...plan, graph: next.graph };
              finalApproved = false;
              break;
            }
            if (nextHeld) break;
          }
          held = nextHeld;
          if (held?.size || current.revision !== plan.graph.revision)
            return { graph: plan.graph, held, background: recoveryJobs.size > 0 };
          return pollRecovery(current);
        },
      );
      finishing = true;
      await commandLoop;
      if (signal.aborted) {
        await Promise.all([...recoveryJobs.values()].map((job) => job.promise));
        if (discardRequested) {
          await discard();
          break;
        }
        await store.append(
          {
            type: "run.status",
            payload: {
              status: cancelled ? "cancelled" : pauseSource ? "paused" : "failed",
              ...(pauseSource ? { pauseSource } : { message: redact(String(signal.reason)) }),
            },
          },
          plan.graph.revision,
        );
        break;
      }
      if (Object.values(state.nodes).some((n) => n.status !== "completed")) {
        const operatorBlock = Object.values(state.nodes).find(
          (node) => node.failure && ["computer_use_unavailable", "prerequisite_unavailable"].includes(node.failure.code),
        );
        const waits = [...recoveryWaits].filter(([id]) => ["blocked", "failed"].includes(state.nodes[id]?.status ?? ""));
        const recoveryWait = waits.find(([, wait]) => wait.operator)?.[1] ?? waits[0]?.[1];
        await store.append(
          {
            type: "run.status",
            payload: {
              status: operatorBlock || recoveryWait?.operator ? "awaiting_input" : "failed",
              message: operatorBlock?.error ?? recoveryWait?.message ??
                "One or more required nodes are blocked; inspect node evidence",
            },
          },
          plan.graph.revision,
        );
        break;
      }
      if (plan.mode !== "answer") {
        if (classifyRisk(plan.contract) === "T3" && !finalApproved) {
          await store.append(
            {
              type: "run.status",
              payload: {
                status: "awaiting_input",
                message: FINAL_CONFIRMATION,
              },
            },
            plan.graph.revision,
          );
          break;
        }
        const final = plan.graph.nodes.find((n) => n.kind === "validate")!;
        const workspace = state.nodes[final.nodeId]!.result!.workspace!;
        const head = await deliverResult(
          plan.projectRoot,
          workspace,
          plan.baseHead,
          plan.baseBranch,
          plan.runId,
          deliveryReceipt,
        );
        await store.append(
          {
            type: "run.status",
            payload: { status: "completed", resultHead: head },
          },
          plan.graph.revision,
        );
      } else
        await store.append(
          { type: "run.status", payload: { status: "completed" } },
          plan.graph.revision,
        );
      break;
    }
  } catch (e) {
    if (options.initialApproval && e instanceof RalphError && e.code === "run_conflict") throw e;
    await store.append(
      {
        type: "run.status",
        payload: {
          status:
            e instanceof RalphError && e.exitCode === 10
              ? "awaiting_input"
              : "failed",
          message: redact(String(e)),
        },
      },
      plan.graph.revision,
    );
  } finally {
    if (timer) clearInterval(timer);
    if (recoveryJobs.size) {
      controller.abort();
      await Promise.all([...recoveryJobs.values()].map((job) => job.promise));
    }
    await commandLoop;
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    try {
      if (clockActive)
        await store.append(
          { type: "runtime.elapsed", payload: { ms: Date.now() - lastClock } },
          plan.graph.revision,
        );
      await store.saveSnapshot();
    } finally {
      await store.release();
    }
  }
  return store.state();
}
export async function resumeGraphRun(
  projectRoot: string,
  runId: string,
  signal?: AbortSignal,
  hostComputerUse?: boolean,
): Promise<GraphRunState> {
  const store = await storeFor(projectRoot, runId);
  const plan = JSON.parse(
    await readFile(join(store.directory, "plan.json"), "utf8"),
  ) as ExecutionPlan;
  return startRun(plan, { resume: true, signal, hostComputerUse });
}
export async function* watchRun(
  projectRoot: string,
  runId: string,
  after = 0,
  signal?: AbortSignal,
) {
  const store = await storeFor(projectRoot, runId);
  while (!signal?.aborted) {
    for (const event of await store.readAfter(after)) {
      after = event.seq;
      yield event;
    }
    const state = await store.state();
    if (
      ["completed", "failed", "cancelled", "paused", "awaiting_input", "ready"].includes(
        state.status,
      )
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
