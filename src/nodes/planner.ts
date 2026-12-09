import { collectRoutingHistory } from "../gateway/history.js";
import { attachQualityNodes, defaultPlaybooks, isPlaybook, type PlaybookId } from "../playbooks.js";
import { collectConventions } from "../conventions.js";
import { classifyRisk, roleRoutes } from "../policy.js";
import { planArena, type ArenaDecision } from "./arena.js";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { collectContext, type ContextSnapshot } from "../context/snapshot.js";
import { gitBranch } from "../git.js";
import { loadConfig, statePaths } from "../state.js";
import { ProviderGateway } from "../gateway/gateway.js";
import { routesFor } from "../gateway/routing.js";
import { BudgetCounter } from "../runtime/budget.js";
import {
  DEFAULT_BUDGET, GraphProposalOutputSchema, TodoDesignProposalOutputSchema, validateTodoDesignProposal,
  type GraphRevision, type TodoDesignPlan,
} from "../graph/schema.js";
import {
  singleGraph,
  compileGraph,
  compileGraphProposal,
  type GraphEnvelope,
} from "../graph/compiler.js";
import {
  validateAssessedContractDraft,
  validateContract,
} from "../contracts.js";
import {
  contractPlannerPrompt,
  contractCriticPrompt,
  graphPlannerPrompt,
  requestPlannerPrompt,
} from "../prompts.js";
import { parseJsonObject, RalphError, redact } from "../util.js";
import { RunStore } from "../storage/run-store.js";
import { providerHistoryWriter } from "../storage/provider-history.js";
import { durableWrite } from "../storage/journal.js";
import type { ExecutionPlan, PreparedAnswer } from "../interaction/approval.js";
import {
  parseContractReview,
  parseRequestDraft,
  PlanningQuestion,
} from "../interaction/request-planning.js";
import type { TaskContract, ProjectConfig } from "../types.js";

async function draftRequest(
  projectRoot: string,
  request: string,
  config: ProjectConfig,
  gateway: ProviderGateway,
  runId: string,
  signal: AbortSignal,
  options: {
    automatic?: boolean;
    references?: ContextSnapshot["sources"];
  } = {},
): Promise<
  | { intent: "answer"; answer: PreparedAnswer }
  | { intent: "research"; steps: string[]; playbook: PlaybookId }
  | { intent: "plan" | "change"; contract: TaskContract }
> {
  const routes = roleRoutes(config, "contractPlanner");
  const hardPin = Boolean(config.routePolicies?.contractPlanner?.hardPin);
  const prompt = options.automatic
    ? requestPlannerPrompt(request, projectRoot, options.references)
    : contractPlannerPrompt(request, projectRoot, options.references);
  const parseDraft = (text: string) =>
    options.automatic
      ? parseRequestDraft(text)
      : {
          intent: "change" as const,
          contract: validateAssessedContractDraft(
            parseJsonObject(text),
            projectRoot,
          ),
        };
  let feedback = "";
  for (let i = 0; i < 3; i++) {
    const outcome = await gateway.invoke(
      routes,
      {
        runId,
        nodeId: "contract-planner",
        role: "contractPlanner",
        projectRoot,
        prompt: prompt + feedback,
      },
      signal,
      parseDraft,
      hardPin,
    );
    const draft = parseDraft(outcome.result.text);
    if (draft.intent === "answer")
      return {
        intent: "answer",
        answer: {
          text: redact(draft.answer.trim()),
          connectionId: outcome.route.connectionId,
          modelId: outcome.result.rawModelId ?? outcome.route.modelId,
        },
      };
    if (draft.intent === "clarify")
      throw new PlanningQuestion(redact(draft.question.trim()), draft.options?.map((option) => redact(option.trim())));
    if (draft.intent === "research")
      return {
        intent: draft.intent,
        steps: [...new Set(draft.steps.map((step) => redact(step.trim())))],
        playbook: isPlaybook(draft.playbook) ? draft.playbook : "investigation",
      };
    const contract = validateContract(draft.contract, projectRoot);
    const r = routesFor(config, contract, "critic");
    const alternatives = r.routes.filter(
      (x) => x.provider !== outcome.route.provider,
    );
    const review = await gateway.invoke(
      alternatives.length && !r.hardPin ? alternatives : r.routes,
      {
        runId,
        nodeId: "contract-critic",
        role: "critic",
        projectRoot,
        prompt: contractCriticPrompt(
          contract,
          request,
          options.references,
          draft.intent,
        ),
      },
      signal,
      parseContractReview,
      r.hardPin,
    );
    const assessment = parseContractReview(review.result.text);
    if (assessment.status === "pass") {
      const risk =
        assessment.riskTier > draft.contract.riskTier
          ? assessment
          : draft.contract;
      return {
        intent: draft.intent,
        contract: {
          ...contract,
          riskTier: risk.riskTier,
          riskReason: redact(risk.riskReason.trim()),
        },
      };
    }
    feedback = `\nCorrect these contract defects: ${JSON.stringify(assessment.issues)}`;
  }
  throw new RalphError(
    "Contract needs clarification after three reviews",
    "input_required",
    10,
  );
}

export async function draftTask(
  projectRoot: string,
  request: string,
  config: ProjectConfig,
  gateway: ProviderGateway,
  runId: string,
  signal: AbortSignal,
): Promise<TaskContract> {
  const draft = await draftRequest(
    projectRoot,
    request,
    config,
    gateway,
    runId,
    signal,
  );
  if (draft.intent === "change") return draft.contract;
  throw new RalphError("Expected a change contract", "schema_error");
}

export async function planRun(
  projectRoot: string,
  request: string,
  options: {
    contract?: TaskContract;
    graph?: GraphRevision;
    mode?: "answer" | "single" | "graph";
    host?: { summary: string };
    runId?: string;
    config?: ProjectConfig;
    signal?: AbortSignal;
    budget?: import("../graph/schema.js").RunBudget;
    originRunId?: string;
    arena?: boolean;
  } = {},
): Promise<ExecutionPlan> {
  const runId = options.runId ?? `run-${randomUUID()}`;
  const root = (await statePaths(projectRoot)).root;
  const store = new RunStore(root, runId);
  await store.acquire();
  const planningStarted = Date.now();
  try {
    const initial = await store.state();
    if (Object.values(initial.nodes).some((n) => n.startedAt))
      throw new RalphError(
        "This execution has started; use a repair revision or create a new run",
        "revision_conflict",
        10,
      );
    const context = await collectContext(projectRoot, request, options.host);
    if (options.mode) context.requestedMode = options.mode;
    if (options.arena) context.requestedArena = true;
    await durableWrite(
      join(store.directory, "context.json"),
      JSON.stringify(context),
    );
    const config = structuredClone(
      options.config ?? (await loadConfig(projectRoot)),
    );
    config.operationalMeasurements = await collectRoutingHistory(projectRoot);
    const budget = { ...(options.budget ?? DEFAULT_BUDGET) };
    const state = await store.state();
    const gateway = new ProviderGateway(
      config,
      new BudgetCounter(budget, state.attempts),
      (event) => store.append(event, 1),
      undefined,
      providerHistoryWriter(store.directory),
    );
    const signal = options.signal ?? new AbortController().signal;
    const drafted =
      options.contract || options.mode === "answer"
        ? undefined
        : await draftRequest(
            projectRoot,
            request,
            config,
            gateway,
            runId,
            signal,
            {
              automatic: !options.mode && !options.graph,
              references: context.sources,
            },
          );
    const preparedAnswer =
      drafted?.intent === "answer" ? drafted.answer : undefined;
    const research = drafted?.intent === "research" ? drafted.steps : undefined;
    const mode = options.mode ?? (preparedAnswer || research ? "answer" : "graph");
    const contract =
      options.contract ??
      (drafted?.intent === "plan" || drafted?.intent === "change"
        ? drafted.contract
        : validateContract(
            {
              taskType: "planning_architecture",
              goal: request,
              include: [],
              exclude: [],
              acceptanceCriteria: ["Provide an evidence-based answer"],
              executionProfile: "balanced",
              riskTier: "T0",
            },
            projectRoot,
          ));
    if (drafted && (drafted.intent === "plan" || drafted.intent === "change") && !contract.playbook) {
      contract.playbook = defaultPlaybooks[contract.taskType];
      contract.playbookVersion = 1;
    }
    if (drafted?.intent === "research") {
      contract.playbook = drafted.playbook;
      contract.playbookVersion = 1;
    }
    const conventions = mode !== "answer"
      ? await collectConventions(projectRoot, contract, config.verification?.conventions)
      : undefined;
    const envelope: GraphEnvelope = {
      readPaths: ["**"],
      writePaths: mode === "answer" ? [] : contract.include,
      exclude: contract.exclude,
      verifierIds:
        mode === "answer"
          ? []
          : contract.verifierCommands.length
            ? contract.verifierCommands
            : config.verifierCommands,
      budget,
      ...(mode !== "answer" && contract.minWorkers !== undefined ? { minWorkers: contract.minWorkers } : {}),
    };
    const task = {
      taskType: contract.taskType,
      title: "요청 변경 구현",
      goal: contract.goal,
      readPaths: ["**"],
      writePaths: contract.include,
      acceptanceCriteria: contract.acceptanceCriteria,
      requiredCapabilities: [],
      inputArtifacts: [],
      verifierIds: envelope.verifierIds,
      budget: { maxIterations: 6 },
    };
    let graph = options.graph
      ? { ...options.graph, runId }
      : singleGraph(runId, task);
    let designPlan: TodoDesignPlan | undefined;
    let arena: ArenaDecision | undefined;
    const risk = classifyRisk(contract);
    if (options.arena && (mode !== "graph" || options.graph || config.todoBenchmarkVersion || !["T2", "T3"].includes(risk)))
      throw new RalphError("Arena is available for a new T2 or T3 change plan", "input_required", 10);
    const smallChange = Boolean(drafted && mode === "graph" && !options.mode && !options.graph && !options.arena &&
      !contract.minWorkers && !config.todoBenchmarkVersion && ["T0", "T1"].includes(risk) &&
      contract.include.length === 1 && !/[*?]/.test(contract.include[0]!) &&
      (contract.playbook === "documentation" || ["fast", "budget"].includes(contract.executionProfile)));
    if (mode === "answer") {
      const answerNode = {
        ...task,
        nodeId: "answer",
        title: research ? "조사 결과 정리" : "질문 답변",
        generation: 0,
        kind: "read" as const,
        writePaths: [],
        verifierIds: [],
      };
      const lookups = research && research.length > 1
        ? research.map((goal, index) => ({
            ...answerNode,
            nodeId: `research-${index + 1}`,
            title: `조사 항목 ${index + 1} 확인`,
            goal,
            acceptanceCriteria: ["Report checked findings and supporting sources."],
          }))
        : [];
      graph = {
        schemaVersion: 1,
        runId,
        revision: 1,
        reason: "initial",
        nodes: [...lookups, {
          ...answerNode,
          goal: research?.length === 1 ? research[0]! : answerNode.goal,
        }],
        edges: lookups.map((node) => ({
          from: node.nodeId,
          to: answerNode.nodeId,
          kind: "artifact",
        })),
      };
    } else if (options.arena) {
      const selected = await planArena({ contract, context, task, envelope,
        independentConventions: !!conventions?.independent, config, gateway, store, signal });
      graph = selected.graph;
      arena = selected.decision;
    } else if (smallChange) {
      await store.recordEvidence("work", 1, "범위가 작은 변경이라 기존 단일 작업자 계획을 사용합니다.", { scope: contract.include, risk });
    } else if (!options.graph && mode !== "single") {
      let feedback = "";
      const design = config.todoBenchmarkVersion !== undefined;
      for (let i = 0; i < 3; i++) {
        try {
          const r = routesFor(config, contract, "contractPlanner");
          const answer = await gateway.invoke(
            r.routes,
            {
              runId,
              nodeId: "graph-planner",
              role: "contractPlanner",
              projectRoot,
              outputSchema: design ? TodoDesignProposalOutputSchema : GraphProposalOutputSchema,
              prompt: graphPlannerPrompt(contract, runId, envelope, feedback, design),
            },
            signal,
          );
          const proposal = parseJsonObject(answer.result.text);
          if (design) {
            const { designPlan: proposedDesign, ...workers } = validateTodoDesignProposal(proposal);
            graph = compileGraphProposal(workers, runId, task, envelope);
            if (!workers.workers.some((node) => node.taskType === "frontend_visual"))
              throw new RalphError("The design plan needs a frontend_visual worker", "invalid_graph", 4);
            designPlan = proposedDesign;
          } else graph = compileGraphProposal(proposal, runId, task, envelope);
          await store.append({ type: "planning.checked", payload: { attempt: i + 1, accepted: true } }, 1);
          feedback = "";
          break;
        } catch (e) {
          feedback = redact(String(e)).slice(0, 2000);
          await store.append({ type: "planning.checked", payload: { attempt: i + 1, accepted: false, reason: feedback } }, 1);
          if (
            e instanceof RalphError &&
            ["authentication", "policy_denial", "budget_exhausted"].includes(
              e.code,
            )
          )
            throw e;
          graph = singleGraph(runId, task);
        }
      }
      if (feedback && contract.minWorkers)
        throw new PlanningQuestion(`요청하신 작업 분할을 안전하게 구성하지 못했습니다. ${redact(feedback)}`);
      if (design && !designPlan)
        throw new RalphError(`Todo UI 설계에 실패했습니다. ${feedback}`, "invalid_graph", 4);
    }
    if (mode !== "answer" && !options.graph && !arena)
      graph = attachQualityNodes(graph, contract, !!conventions?.independent);
    graph = compileGraph(graph, envelope);
    if (Object.keys(state.nodes).length) {
      graph = {
        ...graph,
        revision: state.revision + 1,
        parentRevision: state.revision,
        reason: "expansion",
      };
    }
    for (const node of graph.nodes.filter((n) => n.kind === "worker"))
      routesFor(config, { ...contract, taskType: node.taskType }, "worker");
    const plan: ExecutionPlan = {
      schemaVersion: 2,
      ...(options.originRunId ? { originRunId: options.originRunId } : {}),
      ...(drafted?.intent === "plan" ? ({ planOnly: true } as const) : {}),
      ...(preparedAnswer ? { preparedAnswer } : {}),
      ...(research ? { research: true as const } : {}),
      ...(conventions ? { conventions } : {}),
      ...(designPlan ? { designPlan } : {}),
      ...(arena ? { arena } : {}),
      runId,
      mode:
        mode === "answer"
          ? "answer"
          : graph.nodes.filter((n) => n.kind === "worker").length === 1
            ? "single"
            : "graph",
      projectRoot,
      baseHead: context.baseHead,
      baseBranch: await gitBranch(projectRoot),
      context,
      contract,
      config,
      graph,
      envelope,
      budget,
    };
    await durableWrite(
      join(store.directory, "plan.json"),
      JSON.stringify(plan),
    );
    await durableWrite(
      join(store.directory, "context.json"),
      JSON.stringify(context),
    );
    await store.append(
      { type: "graph.revised", payload: { graph } },
      graph.revision,
    );
    await store.append(
      {
        type: "run.status",
        payload: {
          status: plan.planOnly ? "ready" : "awaiting_input",
          message: plan.planOnly
            ? "Plan saved. Review and approve it before starting execution."
            : "Review the execution plan before approval",
        },
      },
      1,
    );
    await store.saveSnapshot();
    return plan;
  } catch (error) {
    if (Object.values((await store.state()).nodes).some((n) => n.startedAt))
      throw error;
    const question = {
      id: randomUUID(),
      runId,
      reason: "ambiguous_goal",
      questions: [
        {
          id: "clarify",
          prompt:
            error instanceof PlanningQuestion
              ? error.message
              : "Specify the target files, expected behavior, and completion checks. " +
                String(error),
          required: true,
          ...(error instanceof PlanningQuestion && error.options ? { options: error.options } : {}),
        },
      ],
      blocksExecution: true,
    };
    await durableWrite(
      join(store.directory, "question.json"),
      JSON.stringify(question),
    );
    await store.append({ type: "question.created", payload: { question } }, 1);
    await store.append(
      {
        type: "run.status",
        payload: { status: "awaiting_input", message: String(error) },
      },
      1,
    );
    throw Object.assign(
      error instanceof Error ? error : new Error(String(error)),
      { runId, question },
    );
  } finally {
    try {
      await store.append(
        {
          type: "runtime.elapsed",
          payload: { ms: Date.now() - planningStarted },
        },
        (await store.state()).revision,
      );
    } finally {
      await store.release();
    }
  }
}
