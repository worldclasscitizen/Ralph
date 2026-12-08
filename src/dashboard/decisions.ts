import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { candidateRoutes, classifyRisk } from "../policy.js";
import { FINAL_CONFIRMATION } from "../runtime/commands.js";
import { safeId, digest, type GraphRunState } from "../graph/schema.js";
import { planHash, type ExecutionPlan } from "../interaction/approval.js";
import type { ClarificationRequest } from "../interaction/clarification.js";
import type { RunStore } from "../storage/run-store.js";
import { git } from "../workspace/manager.js";
import { redact } from "../util.js";
import type { Decision } from "./decision-result.js";
import { reviewArena } from "./run-review.js";

async function saved<T>(store: RunStore, name: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(join(store.directory, name), "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export const readPlan = (store: RunStore) => saved<ExecutionPlan>(store, "plan.json");
export const readQuestion = (store: RunStore) => saved<ClarificationRequest>(store, "question.json");

export async function runDecision(store: RunStore, state: GraphRunState, showDiff = false): Promise<Decision | null> {
  if (!["ready", "awaiting_input"].includes(state.status)) return null;
  const question = await readQuestion(store);
  if (question?.runId === store.runId && state.status === "awaiting_input") {
    safeId(question.id);
    return { kind: "question", question };
  }
  const plan = await readPlan(store);
  if (!plan) return null;
  if (!plan.approvedHash && plan.graph.revision === state.revision &&
      Object.values(state.nodes).every((node) => node.status === "pending" && !node.startedAt)) {
    const workers = plan.graph.nodes.filter((node) => node.kind === "worker");
    const models = workers.flatMap((node) =>
      candidateRoutes(plan.config, { ...plan.contract, taskType: node.taskType }).map((route) => route.modelId));
    return { kind: "plan", token: planHash(plan), scope: plan.contract.include,
      workers: workers.length, checks: plan.envelope.verifierIds, models: [...new Set(models)],
      arena: await reviewArena(store, (plan as ExecutionPlan & { arena?: unknown }).arena) };
  }
  if (state.message !== FINAL_CONFIRMATION || !plan.approvedHash || classifyRisk(plan.contract) !== "T3")
    return null;
  const graph = await store.graph();
  const id = graph.nodes.find((node) => node.kind === "validate")?.nodeId;
  const result = id && state.nodes[id]?.result;
  if (!result || result.outcome !== "completed" || !result.workspace || !result.outputHead)
    return null;
  const evidence = await store.artifact(result.evidenceIds[0]!) as {
    verifier: { commands: { exitCode: number }[] }; diff: string;
  };
  const changed = (await git(result.workspace, [
    "diff", "--name-status", "--no-renames", "-z", plan.baseHead, result.outputHead, "--",
  ])).split("\0");
  const files = [];
  for (let i = 0; i + 1 < changed.length; i += 2)
    files.push({ status: changed[i]!, path: redact(changed[i+1]!) });
  return {
    kind: "final", token: digest({ revision: state.revision, result: result.outputHead, evidence: result.evidenceIds }),
    checks: evidence.verifier.commands.filter((check) => check.exitCode === 0).length, files,
    ...(showDiff ? { diff: redact(evidence.diff) } : {}),
  };
}
