import type { CriticAssessment, EvaluationResult } from "../types.js";
import type { NodeResult } from "../graph/schema.js";
import type { RunStore } from "../storage/run-store.js";
import type { VerifierResult } from "../verifier.js";

// The integration reviewer sees the actual recorded checks, separate from
// each worker's self-report. Never forward raw tool output or the environment.
export async function workerReviewEvidence(store: RunStore, result: NodeResult) {
  const reports = [];
  for (const id of result.evidenceIds) {
    const record = await store.artifact(id) as {
      nodeId?: string; generation?: number; inputHead?: string;
      verifier?: VerifierResult; summary?: string;
    };
    if (record?.nodeId !== result.nodeId || record.generation !== result.generation ||
        record.inputHead !== result.inputHead || !record.verifier) continue;
    reports.push({
      id,
      report: record.summary?.slice(0, 1200),
      checks: record.verifier.commands.map(({ command, exitCode }) => ({ command, exitCode })),
      ok: record.verifier.ok,
    });
  }
  return {
    nodeId: result.nodeId, outcome: result.outcome, evidenceIds: result.evidenceIds,
    inputHead: result.inputHead, outputHead: result.outputHead, reports,
  };
}

interface Review {
  assessment: CriticAssessment;
  evaluation: EvaluationResult;
}

export async function reviewIntegration(
  ask: (recheck?: Pick<CriticAssessment, "findings" | "hardGates">) => Promise<Review>,
): Promise<Review & { initialReview?: Review }> {
  const first = await ask();
  if (first.evaluation.verdict !== "needs_operator") return first;
  const second = await ask({
    findings: first.assessment.findings,
    hardGates: first.assessment.hardGates.filter(({ status }) => status === "unknown"),
  });
  return { ...second, initialReview: first };
}
