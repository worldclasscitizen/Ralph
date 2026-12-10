import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { sessionCost } from "../gateway/session-cost.js";
import type { EventEnvelope, GraphRevision, GraphRunState, NodeResult } from "../graph/schema.js";
import type { ExecutionPlan } from "../interaction/approval.js";
import type { RunStore } from "../storage/run-store.js";
import { RalphError, redact } from "../util.js";
import { git } from "../workspace/manager.js";
import type { ActivityKind, ArenaReview, ReviewActivity, ReviewCall, ReviewEvidence, RunReview } from "./review-result.js";

type Finished = Extract<EventEnvelope, { type: "invocation.finished" }>;
type Started = Extract<EventEnvelope, { type: "invocation.started" }>;
const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const id = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
const head = (value: unknown) => typeof value === "string" && /^[a-f0-9]{7,64}$/.test(value) ? value : undefined;

function display(value: unknown, max = 2400) {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return redact(value.trim())
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+)\b/g, "[REDACTED]")
    .slice(0, max);
}

async function artifact(store: RunStore, value: string) {
  try {
    return obj(await store.artifact(value));
  } catch (error) {
    if (["ENOENT", "artifact_corrupt"].includes(String((error as NodeJS.ErrnoException).code))) return {};
    throw error;
  }
}

export async function reviewArena(store: RunStore, raw: unknown): Promise<ArenaReview | undefined> {
  const { selected, reason, design, candidates, evidenceId, maxModelAttempts } = obj(raw);
  if (selected !== "a" && selected !== "b") return;
  const evidence = id(evidenceId);
  const packet = evidence ? await artifact(store, evidence) : {};
  const judge = obj(packet.judge ?? obj(packet.evidence).judge);
  return {
    selected, reason: display(reason), design: display(design), evidenceId: evidence,
    maxModelAttempts: number(maxModelAttempts), judge: display(judge.modelId, 160),
    candidates: await Promise.all(list(candidates).filter((entry) => {
      const candidate = obj(entry);
      return (candidate.id === "a" || candidate.id === "b") && typeof candidate.valid === "boolean";
    }).slice(0, 2).map(async (entry) => {
      const candidate = obj(entry);
      const proof = id(candidate.evidenceId);
      const evidence = proof ? await artifact(store, proof) : {};
      const details = obj(evidence.evidence ?? evidence);
      return { id: String(candidate.id), valid: candidate.valid === true, evidenceId: proof,
        design: display(details.design), error: display(details.error) };
    })),
  };
}

function callKind(role: string | undefined, nodeId: string, graph?: GraphRevision): ActivityKind {
  if (nodeId.startsWith("arena") || nodeId === "graph-planner" || nodeId === "contract-planner") return "plan";
  const kind = graph?.nodes.find((node) => node.nodeId === nodeId)?.kind;
  if (kind === "validate") return "verification";
  if (role === "critic" || role === "adjudicator") return "review";
  if (!kind && role === "contractPlanner" && nodeId !== "answer") return "plan";
  return "implementation";
}

function reviewCalls(events: EventEnvelope[], graph?: GraphRevision) {
  const attempts = new Map<string, { started?: Started; finished?: Finished; reconciled?: string }>();
  for (const event of events) {
    if (event.type !== "invocation.started" && event.type !== "invocation.finished" && event.type !== "invocation.reconciled") continue;
    const key = event.payload.attemptId;
    const attempt = attempts.get(key) ?? {};
    if (event.type === "invocation.started") attempt.started ??= event;
    if (event.type === "invocation.finished") attempt.finished ??= event;
    if (event.type === "invocation.reconciled") attempt.reconciled ??= event.timestamp;
    attempts.set(key, attempt);
  }
  const calls: ReviewCall[] = [];
  const activity: ReviewActivity[] = [];
  const failedByPhase = new Map<string, ReviewCall>();
  for (const [id, { started, finished, reconciled }] of attempts) {
    const base = started ?? finished;
    const payload = finished?.payload ?? started?.payload;
    if (!base || !payload) continue;
    const role = started?.payload.role;
    const kind = callKind(role, payload.nodeId, graph);
    const error = display(finished?.payload.error);
    const reconciledMs = reconciled && started ? Date.parse(reconciled) - Date.parse(started.timestamp) : undefined;
    const call: ReviewCall = {
      id, at: base.timestamp, nodeId: payload.nodeId, generation: payload.generation ?? started?.generation, kind, role,
      modelId: display(payload.modelId, 200) ?? "", connectionId: display(payload.connectionId, 200) ?? "",
      state: finished ? error ? "failed" : "completed" : reconciled ? "interrupted" : "running",
      durationMs: number(finished?.payload.durationMs ?? reconciledMs),
      tokens: number(finished?.payload.usage?.totalTokens),
      usd: finished ? sessionCost([finished]).usd : null,
      error,
    };
    calls.push(call);
    const phase = JSON.stringify([call.nodeId, call.generation, payload.iteration, role]);
    const prior = failedByPhase.get(phase);
    if (started && prior && (prior.modelId !== call.modelId || prior.connectionId !== call.connectionId)) {
      activity.push({
        id: `${id}-fallback`, at: call.at, kind: "fallback", action: "route.changed", nodeId: call.nodeId,
        modelId: call.modelId, detail: prior.error ? `${prior.modelId} → ${call.modelId} · ${prior.error}` : `${prior.modelId} → ${call.modelId}`,
      });
    }
    if (call.state === "failed") failedByPhase.set(phase, call);
    else failedByPhase.delete(phase);
    if (started) activity.push({ id: started.eventId, at: started.timestamp, kind, action: "call.started", nodeId: call.nodeId, modelId: call.modelId });
    if (finished || reconciled) activity.push({
      id: finished?.eventId ?? `${id}-interrupted`, at: finished?.timestamp ?? reconciled!,
      kind, action: "call.finished", nodeId: call.nodeId, modelId: call.modelId, status: call.state,
      durationMs: call.durationMs, detail: call.error,
    });
  }
  return { calls, activity };
}

function journalActivity(events: EventEnvelope[], plan: ExecutionPlan | undefined, graph: GraphRevision | undefined) {
  const activity: ReviewActivity[] = [];
  for (const event of events) {
    const base = { id: event.eventId, at: event.timestamp };
    switch (event.type) {
      case "planning.checked":
        activity.push({ ...base, kind: "plan", action: "plan.checked", status: event.payload.accepted ? "completed" : "failed", detail: display(event.payload.reason) });
        break;
      case "question.created":
        activity.push({ ...base, kind: "approval", action: "question.created", status: "awaiting_input" });
        break;
      case "graph.revised": {
        const { direction, recovery } = event.payload;
        if (direction) activity.push({ ...base, kind: "direction", action: "direction.applied", nodeId: direction.nodeId, detail: display(direction.rerun.join(", ")) });
        else if (recovery) activity.push({ ...base, kind: "recovery", action: recovery.action, nodeId: recovery.nodeId, detail: display(recovery.diagnosis), evidenceId: id(recovery.evidenceId) });
        else activity.push({ ...base, kind: "plan", action: "graph.revised", detail: String(event.payload.graph.revision) });
        break;
      }
      case "run.status":
        activity.push({
          ...base, kind: ["ready", "awaiting_input"].includes(event.payload.status) ? "approval" : "status",
          action: "run.status", status: event.payload.status, detail: display(event.payload.message),
        });
        break;
      case "node.status": {
        const { nodeId, status, error, result } = event.payload;
        const kind = graph?.nodes.find((node) => node.nodeId === nodeId)?.kind;
        if (error || ["pending", "retry_wait", "blocked", "failed", "interrupted"].includes(status) ||
          (kind === "integrate" && ["running", "completed"].includes(status)))
          activity.push({ ...base, kind: status === "retry_wait" ? "recovery" : "implementation",
            action: "node.status", nodeId, status, detail: display(error ?? result?.summary) });
        break;
      }
      case "evidence.saved":
        activity.push({ ...base, kind: "evidence", action: "evidence.saved", nodeId: event.payload.nodeId,
          evidenceId: id(event.payload.artifactId), detail: display(event.payload.summary) });
        break;
      case "command.applied":
        if (event.payload.commandId.startsWith("final-") && obj(event.payload.result).accepted === true)
          activity.push({ ...base, kind: "approval", action: "result.approved", status: "completed" });
        break;
    }
  }
  if (plan?.approvedAt && plan.approvedHash && plan.approvedAt <= (events.at(-1)?.timestamp ?? ""))
    activity.push({ id: "plan-approved", at: plan.approvedAt, kind: "approval", action: "plan.approved", status: "completed" });
  return activity;
}

async function evidenceView(store: RunStore, key: string, summary?: string): Promise<ReviewEvidence> {
  const data = await artifact(store, key);
  const verifier = obj(data.verifier);
  const assessment = obj(data.evaluation);
  return {
    id: key, summary: display(summary ?? data.summary), score: number(assessment.score), verdict: display(assessment.verdict, 40),
    reviewer: display(obj(data.reviewer).modelId, 160),
    checks: list(verifier.commands).slice(0, 64).flatMap((item) => {
      const raw = obj(item);
      const command = display(raw.command, 300);
      return command ? [{ command, exitCode: number(raw.exitCode) ?? null }] : [];
    }),
    gates: list(verifier.gates).slice(0, 32).flatMap((item) => {
      const raw = obj(item);
      const identifier = display(raw.id, 100);
      const status = display(raw.status, 50);
      return identifier && status ? [{ id: identifier, status }] : [];
    }),
  };
}

async function collectEvidence(store: RunStore, events: EventEnvelope[], ids: string[], nodeId?: string, generation?: number) {
  const summaries = new Map<string, string>();
  for (const event of events) {
    if (event.type !== "evidence.saved" || (nodeId && event.payload.nodeId !== nodeId) ||
        (generation !== undefined && event.generation !== undefined && generation !== event.generation)) continue;
    const key = id(event.payload.artifactId);
    if (key) summaries.set(key, event.payload.summary);
  }
  const keys = [...new Set([...ids, ...[...summaries.keys()].reverse()])].filter((value) => id(value)).slice(0, 8);
  return Promise.all(keys.map((key) => evidenceView(store, key, summaries.get(key))));
}

function outputFiles(results: (NodeResult | undefined)[]) {
  return [...new Set(results.flatMap((result) => result?.outputPaths ?? []).flatMap((path) => display(path, 320) ?? []))].slice(0, 200);
}

async function appliedPaths(root: string, base: string, result: string) {
  try {
    const changes = await git(root, ["diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", base, result, "--"]);
    return [...new Set(changes.split("\0").flatMap((path) => display(path, 320) ?? []))].slice(0, 200);
  } catch (error) {
    // An archived run may outlive the Git objects that it originally verified.
    if (error instanceof RalphError && error.code === "git_failure") return undefined;
    throw error;
  }
}

export async function runReview(root: string, store: RunStore, rows: EventEnvelope[], state: GraphRunState, plan: ExecutionPlan | undefined, nodeId?: string, historical = false): Promise<RunReview> {
  const latestGraph = rows.findLast((event) => event.type === "graph.revised")?.payload.graph;
  const context = plan?.context ?? await readFile(join(store.directory, "context.json"), "utf8")
    .then((raw) => obj(JSON.parse(raw))).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return {};
    });
  const terminal = ["completed", "failed", "cancelled"].includes(state.status);
  const endedAt = terminal ? rows.findLast((event) => event.type === "run.status" && event.payload.status === state.status)?.timestamp ?? state.updatedAt : undefined;
  const { calls, activity } = reviewCalls(rows, latestGraph);
  const validation = latestGraph?.nodes.find((node) => node.kind === "validate");
  const answer = latestGraph?.nodes.length === 1 && latestGraph.nodes[0]?.kind === "read" ? latestGraph.nodes[0] : undefined;
  const finalId = validation?.nodeId ?? answer?.nodeId;
  const finalState = finalId ? state.nodes[finalId] : undefined;
  const node = nodeId ? state.nodes[nodeId] : undefined;
  const base = head(plan?.baseHead);
  const resultHead = head(state.resultHead ?? finalState?.result?.outputHead);
  const applied = !historical && state.status === "completed" && plan?.approvedHash && base && resultHead
    ? appliedPaths(root, base, resultHead) : undefined;
  const [proof, nodeProof, arena, changes] = await Promise.all([
    finalId ? collectEvidence(store, rows, finalState?.result?.evidenceIds ?? [], finalId, finalState?.generation) : [],
    node && nodeId ? collectEvidence(store, rows, node.result?.evidenceIds ?? [], nodeId, node.generation) : [],
    historical && plan && plan.graph.revision > state.revision ? undefined : reviewArena(store, obj(plan).arena),
    applied,
  ]);
  const { calls: callCount, pricedCalls, inFlight, usd } = sessionCost(rows);
  return {
    request: display(obj(context).request ?? plan?.contract.goal, 24000),
    startedAt: state.startedAt, endedAt, activeMs: state.activeMs,
    calls, cost: { calls: callCount, pricedCalls, inFlight, usd },
    activity: [...activity, ...journalActivity(rows, plan, latestGraph)].sort((a, b) => a.at.localeCompare(b.at)),
    result: {
      status: state.status, summary: display(state.message ?? finalState?.result?.summary),
      outputHead: resultHead,
      files: changes ?? outputFiles(Object.values(state.nodes).map((entry) => entry.result)),
      fileBasis: changes ? "git" : "recorded",
      evidence: proof,
    },
    node: node && nodeId ? {
      id: nodeId, generation: node.generation, status: node.status, summary: display(node.error ?? node.result?.summary),
      outputHead: head(node.result?.outputHead), files: outputFiles([node.result]), evidence: nodeProof,
    } : undefined,
    arena,
  };
}
