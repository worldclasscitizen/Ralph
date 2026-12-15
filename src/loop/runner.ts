import { requireRunnableChecks } from "../runtime/verification-retry.js";
import { frozenTestContext } from "../runtime/review-evidence.js";
import { agreementInstructions } from "../graph/agreements.js";
import { directionConstraint } from "../runtime/direction.js";
import { saveLoopCheckpoint, loadLoopCheckpoint, loadReviewCheckpoint, saveReviewCheckpoint, type ReviewCheckpoint } from "./state.js";
import { ConnectionLimits } from "../gateway/limits.js";
import { git } from "../workspace/manager.js";
import { gitHead, gitStatus } from "../git.js";
import { artifactAncestors, matches, covered } from "../graph/compiler.js";
import { digest, type NodeSpec, type NodeResult } from "../graph/schema.js";
import type { ExecutionPlan } from "../interaction/approval.js";
import type { ProviderGateway } from "../gateway/gateway.js";
import { routesFor } from "../gateway/routing.js";
import type { RunStore } from "../storage/run-store.js";
import type { WorkspaceManager } from "../workspace/manager.js";
import { runVerifier, verifyDiffSnapshot, verificationEnvironment, type VerifierResult } from "../verifier.js";
import { NodeExecutionError } from "../graph/scheduler.js";
import { criticPrompt, workerPrompt } from "../prompts.js";
import { todoCrossReviewRoutes } from "../gateway/benchmark-routing.js";
import { conventionGuidance } from "../conventions.js";
import {
  evaluateAssessment,
  assessmentReader,
  needsBoundaryAdjudication,
} from "../evaluator.js";
import { classifyRisk } from "../policy.js";
import { inspectPrerequisites, verificationFiles } from "../runtime/prerequisites.js";
import { RalphError, redact } from "../util.js";
import type { CriticAssessment, RouteEntry, TaskContract } from "../types.js";

export function workerContract(parent: TaskContract, node: NodeSpec, root: string): TaskContract {
  const { minWorkers, ...task } = parent;
  return {
    ...task,
    projectRoot: root,
    taskType: node.taskType,
    goal: node.goal,
    include: node.writePaths,
    requirements: node.acceptanceCriteria,
    acceptanceCriteria: node.acceptanceCriteria,
    verifierCommands: node.verifierIds,
    ...(node.direction ? { constraints: [...parent.constraints, directionConstraint(node)] } : {}),
    requiredArtifacts: [...new Set([
      ...parent.requiredArtifacts.filter((p) => covered(p, node.writePaths)),
      ...(node.flow?.outputs ?? []),
    ])],
  };
}

export async function checkScope(
  root: string,
  inputHead: string,
  node: NodeSpec,
  exclude: string[],
): Promise<void> {
  const changed = await git(root, [
    "diff",
    "--name-only",
    "-z",
    inputHead,
    "--",
  ]);
  const untracked = await git(root, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  for (const path of new Set(
    (changed + "\0" + untracked).split("\0").filter(Boolean),
  ))
    if (
      !covered(path, node.writePaths) ||
      exclude.some((p) => matches(path, p))
    )
      throw new RalphError(
        `Node wrote outside its scope: ${path}`,
        "scope_violation",
        10,
      );
}
export async function runRalphLoop(context: {
  plan: ExecutionPlan;
  node: NodeSpec;
  store: RunStore;
  gateway: ProviderGateway;
  manager: WorkspaceManager;
  dependencies: NodeResult[];
  signal: AbortSignal;
  verificationLimits?: ConnectionLimits;
  shouldYield?: () => boolean;
  inputBase?: string;
  repairEvidence?: unknown;
  repairPaths?: string[];
  reviewRoute?: ReturnType<typeof routesFor>;
}): Promise<NodeResult> {
  const { plan, node, store, gateway, manager, signal } = context;
  const input = await manager.prepare(
    node.nodeId,
    node.generation,
    context.inputBase ? [] : context.dependencies,
    { baseHead: context.inputBase },
  );
  if (node.prerequisites?.length) {
    const checks = await inspectPrerequisites(input.root, node.prerequisites);
    const missing = checks.filter((check) => !check.ready);
    const summary = missing.length
      ? "선행 조건 확인 필요: " + missing.map((check) => check.kind === "tool" ? check.name : check.path).join(", ")
      : "실행에 필요한 도구와 입력 파일을 확인했습니다.";
    await store.recordEvidence(node.nodeId, plan.graph.revision, summary, { checks, inputHead: input.inputHead });
    if (missing.length) throw new RalphError(summary, "prerequisite_unavailable", 10);
  }
  const contract = workerContract(plan.contract, node, input.root);
  contract.constraints = [...contract.constraints, ...agreementInstructions(plan.graph, node.nodeId)];
  if (plan.arena)
    contract.constraints = [...contract.constraints, "승인된 설계안에서 이 작업 범위에 해당하는 부분: " + plan.arena.design];
  if (plan.designPlan && (node.taskType === "frontend_visual" || node.nodeId === "repair"))
    contract.constraints = [...contract.constraints, "승인된 UI 설계 결정: " + JSON.stringify(plan.designPlan)];
  const verifyFiles = () => verificationFiles(input.root, [
    ...contract.requiredArtifacts,
    ...(node.prerequisites ?? []).flatMap((entry) => entry.kind === "file" ? [entry.path] : []),
    ...(plan.contract.playbookProof?.inputs ?? []).filter((path) => covered(path, node.readPaths)),
  ]);
  const editable = context.repairPaths
    ? { ...node, writePaths: context.repairPaths }
    : node;
  const scope = {
    stage: "worker" as const,
    nodeId: node.nodeId,
    inputHead: input.inputHead,
    dependencies: context.dependencies.map(({ nodeId, outcome, evidenceIds }) => ({ nodeId, outcome, evidenceIds })),
    laterWork: plan.graph.nodes.filter((entry) => entry.kind === "worker" &&
      artifactAncestors(plan.graph, entry.nodeId).has(node.nodeId))
      .map(({ nodeId, writePaths, acceptanceCriteria }) => ({ nodeId, writePaths, acceptanceCriteria })),
  };
  const old = await store.state();
  const saved = await loadLoopCheckpoint(store, node, input.inputDigest);
  if (saved?.result.outcome === "completed" && saved.result.outputHead)
    return saved.result;
  if (saved?.needsPremiseReview) return saved.result;
  let previousFingerprint = saved?.fingerprint ?? "",
    previousFailedGate = saved?.failedGate,
    previousScore = saved?.score ?? -1,
    stagnation = saved?.stagnation ?? 0;
  let memory =
    saved?.memory ??
    JSON.stringify({
      dependencies: context.dependencies.map((r) => ({
        nodeId: r.nodeId,
        summary: r.summary,
        evidenceIds: r.evidenceIds,
      })),
      repairEvidence: context.repairEvidence,
    });
  let lastResult: NodeResult | undefined = saved?.result;
  const pendingReview = await loadReviewCheckpoint(store, node, input.inputDigest);
  const unfinishedReview = pendingReview && pendingReview.iteration > (saved?.iteration ?? 0)
    ? pendingReview : undefined;
  for (
    let iteration = unfinishedReview?.iteration ?? (old.nodes[node.nodeId]?.iteration ?? 0) + 1;
    iteration <= node.budget.maxIterations;
    iteration++
  ) {
    signal.throwIfAborted();
    await store.append(
      {
        type: "node.status",
        payload: {
          nodeId: node.nodeId,
          generation: node.generation,
          status: "running",
          iteration,
        },
      },
      plan.graph.revision,
    );
    const conventions = conventionGuidance(plan.conventions);
    const checkReviewTree = async (head: string, tree: string) => {
      await checkScope(input.root, input.inputHead, editable, plan.contract.exclude);
      await git(input.root, ["add", "-A", "--", "."]);
      if (await gitHead(input.root) !== head || (await git(input.root, ["write-tree"])) !== tree)
        throw new RalphError("Files changed after local verification", "input_changed", 10);
    };
    const rechecking = unfinishedReview?.iteration === iteration;
    const environment = verificationEnvironment();
    const markVerifying = () => store.append({
      type: "node.status",
      payload: { nodeId: node.nodeId, generation: node.generation, status: "verifying", iteration },
    }, plan.graph.revision);
    const verifyWorker = () => (
      context.verificationLimits ?? new ConnectionLimits(1)
    ).use("verification", signal, () =>
      runVerifier(input.root, plan.config, node.verifierIds, contract.requiredArtifacts, {
        riskTier: classifyRisk(contract), contract, signal, baseHead: input.inputHead,
      }),
    );
    let prepared: ReviewCheckpoint;
    if (rechecking) {
      prepared = unfinishedReview;
      await checkReviewTree(prepared.head, prepared.tree);
      await markVerifying();
      const files = await verifyFiles();
      const cached = await store.artifact(prepared.verifierId) as VerifierResult;
      const hasScope = !cached.commands.some((row) => row.command.trim() === "git diff --check") ||
        cached.gates.some((gate) => gate.id === "snapshot_diff_check" && gate.status === "pass");
      if (files && prepared.files && prepared.environment && cached.ok && hasScope &&
          digest({ environment: prepared.environment, files: prepared.files }) === digest({ environment, files })) {
        await store.append({ type: "evidence.saved", payload: {
          nodeId: node.nodeId, artifactId: prepared.verifierId, summary: "같은 작업 결과와 실행 환경의 자동 검사 기록을 재사용합니다.",
        } }, plan.graph.revision);
      } else {
        const verifier = await verifyWorker();
        await checkReviewTree(prepared.head, prepared.tree);
        await verifyDiffSnapshot(input.root, input.inputHead, prepared.tree, verifier);
        prepared = { ...prepared, environment, files, verifierId: await store.putArtifact(verifier), assessmentId: undefined, assessmentReviewer: undefined };
        await saveReviewCheckpoint(store, node, prepared);
      }
    } else {
      const routing = routesFor(plan.config, contract, "worker");
      await store.append(
        {
          type: "route.selected",
          payload: {
            nodeId: node.nodeId,
            connectionId: routing.routes[0]!.connectionId,
            modelId: routing.routes[0]!.modelId,
            reason: routing.hardPin ? "Explicit model pin" : "Approved quality-first candidate portfolio",
          },
        },
        plan.graph.revision,
      );
      const tests = await frozenTestContext(input.root, input.inputHead, plan.envelope.verifierIds,
        node.readPaths, plan.envelope.writePaths, plan.envelope.exclude);
      const inputReceipt = tests.receipts.length ? await store.recordEvidence(
        node.nodeId, plan.graph.revision, "작업자 호출 전에 읽기 전용 테스트 파일을 읽어 입력에 포함했습니다.",
        { generation: node.generation, iteration, tests: tests.receipts },
      ) : undefined;
      const outcome = await gateway.invoke(
        routing.routes,
        {
          runId: plan.runId,
          generation: node.generation,
          iteration,
          nodeId: node.nodeId,
          role: "worker",
          ...(contract.playbook ? { playbook: { id: contract.playbook, phase: "implementation" } } : {}),
          projectRoot: input.root,
          prompt: workerPrompt(
            contract,
            `Task-specific acceptance: ${JSON.stringify(node.acceptanceCriteria)}${context.repairPaths ? `\nAllowed repair files: ${JSON.stringify(context.repairPaths)}` : ""}\n${conventions}\nPrevious verified observations:\n${memory}${tests.prompt}`,
            await gitHead(input.root),
          ),
          compactPrompt: workerPrompt(
            contract,
            `Preserve every contract requirement. Detailed earlier logs are omitted after context overflow. Inspect the current workspace before acting. Input digest: ${input.inputDigest}. Prior evidence IDs: ${(lastResult?.evidenceIds ?? context.dependencies.flatMap((d) => d.evidenceIds)).join(", ")}.${tests.prompt}`,
            await gitHead(input.root),
          ),
          writePaths: editable.writePaths,
          excludePaths: contract.exclude,
          readPaths: node.readPaths,
        },
        signal,
        undefined,
        routing.hardPin,
      );
      await checkScope(input.root, input.inputHead, editable, plan.contract.exclude);
      await markVerifying();
      const files = await verifyFiles();
      const verifier = await verifyWorker();
      await checkScope(input.root, input.inputHead, editable, plan.contract.exclude);
      await git(input.root, ["add", "-A", "--", "."]);
      const tree = await git(input.root, ["write-tree"]);
      await verifyDiffSnapshot(input.root, input.inputHead, tree, verifier);
      prepared = {
        nodeDigest: digest(node),
        inputDigest: input.inputDigest,
        iteration,
        head: await gitHead(input.root),
        tree,
        execution: {
          exitCode: outcome.result.exitCode,
          connectionId: outcome.route.connectionId,
          modelId: outcome.result.rawModelId ?? outcome.route.modelId,
          provider: outcome.route.provider,
        },
        summary: redact(outcome.result.text),
        testsProvidedBeforeWork: tests.receipts, inputReceipt,
        verifierId: await store.putArtifact(verifier),
        environment,
        files,
      };
      await saveReviewCheckpoint(store, node, prepared);
    }
    const verifier = await store.artifact(prepared.verifierId) as VerifierResult;
    await requireRunnableChecks(store, node.nodeId, plan.graph.revision, verifier);
    const verifiedTree = prepared.tree;
    const execution = prepared.execution;
    const diff = await git(input.root, ["diff", "--binary", input.inputHead, "--"]);
    const critic = context.reviewRoute ?? routesFor(plan.config, contract, "critic");
    const benchmark = plan.config.benchmarkRouting === "todo";
    const independent = critic.routes.filter((route) => route.provider !== execution.provider);
    const reviewRoutes = benchmark ? todoCrossReviewRoutes(plan.config, [execution])
      : independent.length && !critic.hardPin ? independent : critic.routes;
    const readAssessment = await assessmentReader(contract.taskType, undefined, benchmark);
    const askReviewer = async (role: "critic" | "adjudicator", routes: RouteEntry[], hardPin: boolean, prior?: CriticAssessment) => {
      if (rechecking) await gateway.waitForReviewRoute(hardPin ? routes.slice(0, 1) : routes, signal);
      const prompt = await criticPrompt(contract, role === "critic" ? "post" : "adjudication", {
        head: prepared.head,
        status: await gitStatus(input.root),
        diff,
        verifier: verifier.summary,
        scope: { ...scope, testsProvidedBeforeWork: prepared.testsProvidedBeforeWork, inputReceipt: prepared.inputReceipt },
        execution,
        workerReport: prepared.summary.slice(0, 1200),
        ...(prior ? { recheck: {
          findings: prior.findings,
          hardGates: prior.hardGates.filter((gate) => gate.status === "unknown"),
        } } : {}),
        todoBenchmark: benchmark,
      });
      try {
        const response = await gateway.invoke(routes, {
          runId: plan.runId,
          generation: node.generation,
          iteration,
          nodeId: node.nodeId,
          role,
          ...(contract.playbook ? { playbook: { id: contract.playbook, phase: "review" } } : {}),
          projectRoot: input.root,
          outputSchema: readAssessment.schema,
          evidenceOnly: true,
          prompt: prompt + "\n" + conventions,
        }, signal, readAssessment, hardPin);
        await checkReviewTree(prepared.head, prepared.tree);
        return {
          assessment: readAssessment(response.result.text),
          reviewer: {
            connectionId: response.route.connectionId,
            provider: response.route.provider,
            modelId: response.result.rawModelId ?? response.route.modelId,
          },
        };
      } catch (error) {
        if (!signal.aborted) await checkReviewTree(prepared.head, prepared.tree);
        throw new NodeExecutionError("review", error);
      }
    };
    let review = prepared.assessmentId
      ? { assessment: await store.artifact(prepared.assessmentId) as CriticAssessment, reviewer: prepared.assessmentReviewer }
      : await askReviewer("critic", reviewRoutes, critic.hardPin);
    const evaluationOptions = { workerOk: true, verifierOk: verifier.ok, deferUiEvidence: benchmark };
    let evaluation = await evaluateAssessment(contract.taskType, review.assessment, evaluationOptions);
    if (needsBoundaryAdjudication(evaluation)) {
      if (!prepared.assessmentId) {
        prepared.assessmentId = await store.putArtifact(review.assessment);
        prepared.assessmentReviewer = review.reviewer;
        await saveReviewCheckpoint(store, node, prepared);
      }
      const r = routesFor(plan.config, contract, "adjudicator");
      review = await askReviewer("adjudicator", benchmark ? reviewRoutes : r.routes, r.hardPin, review.assessment);
      evaluation = await evaluateAssessment(contract.taskType, review.assessment, evaluationOptions);
    }
    const { assessment, reviewer } = review;
    const probe = plan.contract.premiseProbe;
    const failedCommand = verifier.commands.find((command) => command.exitCode !== 0);
    const failedPolicy = verifier.gates.find((gate) => gate.status === "fail");
    const failedGate = failedCommand ? `command:${failedCommand.command}` : failedPolicy ? `gate:${failedPolicy.id}` : undefined;
    const needsPremiseReview = Boolean(probe && failedGate && failedGate === previousFailedGate);
    const fingerprint = digest({
      commands: verifier.commands.map((c) => ({
        command: c.command,
        exitCode: c.exitCode,
      })),
      gates: verifier.gates.filter((gate) => gate.status === "fail").map((gate) => gate.id).sort(),
      failures: [...evaluation.hardGateFailures].sort(),
      findings: assessment.findings.map((item) =>
        item.category && item.paths?.length ? [item.category, ...item.paths.slice().sort()].join(":") : item.summary,
      ).sort(),
    });
    const evidence = {
      schemaVersion: 2,
      nodeId: node.nodeId,
      generation: node.generation,
      iteration,
      inputDigest: input.inputDigest,
      inputHead: input.inputHead,
      reproduction: { head: prepared.head, tree: verifiedTree, environment, files: prepared.files, requiredArtifacts: contract.requiredArtifacts },
      scope,
      execution,
      summary: prepared.summary,
      testsProvidedBeforeWork: prepared.testsProvidedBeforeWork, inputReceipt: prepared.inputReceipt,
      verifier,
      assessment,
      evaluation,
      failureFingerprint: fingerprint,
      ...(needsPremiseReview ? { premiseReview: { assumption: probe!.assumption, failedGate } } : {}),
      reviewer,
      independence: reviewer ? reviewer.provider === execution.provider ? "same_provider" : "different_provider" : "unknown",
      diff,
    };
    const evidenceId = await store.putArtifact(evidence);
    await store.append(
      {
        type: "evidence.saved",
        payload: {
          nodeId: node.nodeId,
          artifactId: evidenceId,
          summary: `Iteration ${iteration}: score ${evaluation.score}, verifier ${verifier.ok ? "pass" : "fail"}`,
        },
      },
      plan.graph.revision,
    );
    lastResult = {
      nodeId: node.nodeId,
      generation: node.generation,
      inputDigest: input.inputDigest,
      inputHead: input.inputHead,
      workspace: input.root,
      outcome:
        verifier.ok && evaluation.verdict === "pass" ? "completed" : "blocked",
      artifactIds: [evidenceId],
      evidenceIds: [evidenceId],
      summary: evaluation.reason,
    };
    stagnation = evaluation.score - previousScore < 3 ? stagnation + 1 : 0;
    memory = JSON.stringify({
      verifier: verifier.summary,
      findings: assessment.findings,
      unresolved: assessment.criteria.filter((c) =>
        ["absent", "partial"].includes(c.level),
      ),
    });
    const checkpoint = {
      tree: verifiedTree,
      nodeDigest: digest(node),
      iteration,
      fingerprint,
      failedGate,
      needsPremiseReview,
      score: evaluation.score,
      stagnation,
      memory,
      result: lastResult,
    };
    await saveLoopCheckpoint(store, node, checkpoint);
    lastResult.outputHead = await manager.checkpoint(
      input.root,
      node.nodeId,
      node.generation,
      iteration,
    );
    await saveLoopCheckpoint(store, node, checkpoint);
    if (
      context.shouldYield?.() ||
      lastResult.outcome === "completed" ||
      needsPremiseReview ||
      fingerprint === previousFingerprint ||
      evaluation.verdict === "needs_operator" ||
      stagnation >= 2
    )
      return lastResult;
    previousFingerprint = fingerprint;
    previousFailedGate = failedGate;
    previousScore = evaluation.score;
  }
  return (
    lastResult ?? {
      nodeId: node.nodeId,
      generation: node.generation,
      inputDigest: input.inputDigest,
      outcome: "blocked",
      artifactIds: [],
      evidenceIds: [],
      summary: "Logical node iteration budget exhausted",
    }
  );
}
