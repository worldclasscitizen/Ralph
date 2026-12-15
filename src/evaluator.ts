import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FINDING_CATEGORIES, type CriticAssessment, type EvaluationResult, type TaskType } from "./types.js";
import { PLAYBOOKS, type PlaybookId } from "./playbooks.js";
import { parseJsonObject } from "./util.js";
import { Type } from "@sinclair/typebox";

const ASSET_ROOT = fileURLToPath(new URL("../assets", import.meta.url));
const FACTORS = { absent: 0, partial: 0.5, verified: 0.8, complete: 1 } as const;

interface Rubric {
  criteria: Array<{ id: string; label: string; weight: number; guidance: string; anchors?: Record<"absent" | "partial" | "verified" | "complete", string> }>;
  hardGates: Array<{ id: string; label: string; guidance: string }>;
}

export async function loadRubric(task: TaskType, playbook?: PlaybookId, deferUiEvidence = false): Promise<{ base: Rubric; task: Rubric }> {
  const [base, taskRubric] = await Promise.all([
    readFile(join(ASSET_ROOT, "rubrics", "base.json"), "utf8"),
    readFile(join(ASSET_ROOT, "rubrics", `${task}.json`), "utf8"),
  ]);
  const addAnchors = (rubric: Rubric): Rubric => ({
    ...rubric,
    criteria: rubric.criteria.map((criterion) => ({
      ...criterion,
      anchors: criterion.anchors ?? {
        absent: `${criterion.label}을 뒷받침하는 구현 또는 증거가 없거나 증거와 모순됩니다.`,
        partial: `${criterion.label}의 일부가 구현됐지만 핵심 경로 또는 결정적 증거가 부족합니다.`,
        verified: `${criterion.label}의 핵심 경로가 결정적 증거로 확인됐고 경미한 부족만 남았습니다.`,
        complete: `${criterion.label}이 승인 범위·경계 조건·재현 가능한 증거까지 완전히 충족됩니다.`,
      },
    })),
  });
  const specific = addAnchors(JSON.parse(taskRubric) as Rubric);
  if (deferUiEvidence)
    specific.hardGates = specific.hardGates.filter(({ id }) => id !== "required_ui_evidence_missing");
  if (playbook) specific.hardGates.push({
    id: "playbook_evidence",
    label: "플레이북에서 요구하는 완료 증거",
    guidance: PLAYBOOKS[playbook] + " Require concrete recorded evidence for this contract. Mark unknown when it cannot be confirmed.",
  });
  return { base: addAnchors(JSON.parse(base) as Rubric), task: specific };
}

export async function evaluateAssessment(
  task: TaskType,
  assessment: CriticAssessment,
  options: { workerOk: boolean; verifierOk: boolean; threshold?: number; playbook?: PlaybookId; deferUiEvidence?: boolean } = { workerOk: true, verifierOk: true },
): Promise<EvaluationResult> {
  const rubric = await loadRubric(task, options.playbook, options.deferUiEvidence);
  const criteria = [...rubric.base.criteria, ...rubric.task.criteria];
  const expectedCriterionIds = criteria.map((item) => item.id).sort();
  const actualCriterionIds = assessment.criteria.map((item) => item.id).sort();
  if (JSON.stringify(expectedCriterionIds) !== JSON.stringify(actualCriterionIds)) {
    throw new Error(`Critic criterion ID가 rubric과 일치하지 않습니다. expected=${expectedCriterionIds.join(",")}`);
  }
  const criterionScores: Record<string, number> = {};
  let score = 0;
  for (const criterion of criteria) {
    const row = assessment.criteria.find((item) => item.id === criterion.id);
    const value = row ? criterion.weight * FACTORS[row.level] : 0;
    criterionScores[criterion.id] = value;
    score += value;
  }
  const expectedGates = [...rubric.base.hardGates, ...rubric.task.hardGates];
  const expectedGateIds = expectedGates.map((item) => item.id).sort();
  const actualGateIds = assessment.hardGates.map((item) => item.id).sort();
  if (JSON.stringify(expectedGateIds) !== JSON.stringify(actualGateIds)) {
    throw new Error(`Critic Hard Gate ID가 rubric과 일치하지 않습니다. expected=${expectedGateIds.join(",")}`);
  }
  const hardGateFailures: string[] = [];
  const hardGateUnknown: string[] = [];
  for (const gate of expectedGates) {
    const row = assessment.hardGates.find((item) => item.id === gate.id);
    if (!row || row.status === "unknown") hardGateUnknown.push(gate.id);
    else if (row.status === "fail") hardGateFailures.push(gate.id);
  }
  if (!options.workerOk) hardGateFailures.push("worker_execution_failed");
  if (!options.verifierOk) hardGateFailures.push("deterministic_verifier_failed");
  for (const finding of assessment.findings) {
    if (finding.category === "evidence_gap") hardGateUnknown.push("finding:evidence_gap");
    else if (finding.category && finding.category !== "polish") hardGateFailures.push("finding:" + finding.category);
    else if (finding.severity === "critical") hardGateFailures.push("finding:critical");
  }
  const threshold = options.threshold ?? 85;
  let verdict: EvaluationResult["verdict"] = "retry";
  let reason = `점수 ${score.toFixed(1)}점으로 통과선 ${threshold}점에 미달했습니다.`;
  if (hardGateFailures.length) {
    const defect = assessment.findings.find((item) => hardGateFailures.includes("finding:" + item.category) || item.severity === "critical");
    reason = defect ? "필수 수정 사항이 있습니다. " + defect.summary :
      "필수 검사를 통과하지 못했습니다. " + hardGateFailures.join(", ");
  } else if (hardGateUnknown.length) {
    verdict = "needs_operator";
    reason = "확인이 필요한 근거가 남았습니다. " + (assessment.findings.find((item) => item.category === "evidence_gap")?.summary ?? hardGateUnknown.join(", "));
  } else if (score >= threshold) {
    verdict = "pass";
    reason = `모든 Hard Gate와 결정적 검증을 통과했고 점수 ${score.toFixed(1)}점입니다.`;
  }
  return { score: Number(score.toFixed(1)), verdict, hardGateFailures: [...new Set(hardGateFailures)], hardGateUnknown: [...new Set(hardGateUnknown)], criterionScores, reason };
}

export function validateAssessment(value: unknown): value is CriticAssessment {
  if (!value || typeof value !== "object") return false;
  const input = value as Partial<CriticAssessment>;
  if (!Array.isArray(input.criteria) || !Array.isArray(input.hardGates) || !Array.isArray(input.findings)) return false;
  const evidence = (items: unknown): items is string[] => Array.isArray(items) && items.length > 0 && items.every((item) => typeof item === "string" && item.trim().length > 0);
  return input.criteria.every((item) => item && typeof item.id === "string" && ["absent", "partial", "verified", "complete"].includes(item.level) && evidence(item.evidence))
    && input.hardGates.every((item) => item && typeof item.id === "string" && ["pass", "fail", "unknown"].includes(item.status) && evidence(item.evidence))
    && input.findings.every((item) => item && FINDING_CATEGORIES.includes(item.category)
      && Array.isArray(item.paths) && item.paths.every((path) => typeof path === "string" && path.trim().length > 0)
      && ["low", "medium", "high", "critical"].includes(item.severity) && typeof item.summary === "string" && item.summary.trim().length > 0 && evidence(item.evidence));
}

export function readAssessment(text: string): CriticAssessment {
  const value = parseJsonObject<Record<string, unknown> | null>(text);
  if (value && typeof value === "object") {
    for (const key of ["criteria", "hardGates"] as const) {
      const entries = value[key];
      if (entries && typeof entries === "object" && !Array.isArray(entries))
        value[key] = Object.entries(entries).map(([id, row]) => ({
          ...(row && typeof row === "object" ? row : {}), id,
        }));
    }
  }
  // Some providers emit a single evidence citation as a string. A citation
  // can be normalized without inventing a missing finding, verdict, or gate.
  if (value && typeof value === "object") {
    for (const entries of [value.criteria, value.hardGates, value.findings])
      if (Array.isArray(entries))
        for (const row of entries)
          if (row && typeof row.evidence === "string") row.evidence = [row.evidence];
  }
  if (!validateAssessment(value))
    throw new Error("Invalid critic assessment: criteria, hardGates, and findings must follow the supplied JSON schema");
  return value;
}

export async function assessmentReader(task: TaskType, playbook?: PlaybookId, deferUiEvidence = false) {
  const rubric = await loadRubric(task, playbook, deferUiEvidence);
  const criteria = [...rubric.base.criteria, ...rubric.task.criteria].map((row) => row.id).sort();
  const gates = [...rubric.base.hardGates, ...rubric.task.hardGates].map((row) => row.id).sort();
  const read = (text: string) => {
    const assessment = readAssessment(text);
    const ids = (rows: Array<{ id: string }>) => JSON.stringify(rows.map((row) => row.id).sort());
    if (ids(assessment.criteria) !== JSON.stringify(criteria) || ids(assessment.hardGates) !== JSON.stringify(gates))
      throw new Error("Use each criterion and hard gate exactly once. Criteria: " + criteria.join(", ") +
        ". Hard gates: " + gates.join(", ") + ".");
    if (assessment.findings.some((finding) => finding.category === "evidence_gap") &&
        !assessment.hardGates.some((gate) => gate.status === "unknown") &&
        !assessment.criteria.some((criterion) => criterion.level === "absent" || criterion.level === "partial"))
      throw new Error("An evidence_gap requires a missing mandatory observation. Identify its unknown gate or absent/partial criterion. If verified but extra tests would help, use polish and reflect that limitation in the criterion level.");
    return assessment;
  };
  const literals = (values: string[]) => Type.String({ enum: values });
  const object = { additionalProperties: false } as const;
  const evidence = Type.Array(Type.String());
  const score = Type.Object({ level: literals(["absent", "partial", "verified", "complete"]), evidence }, object);
  const gate = Type.Object({ status: literals(["pass", "fail", "unknown"]), evidence }, object);
  const schema = Type.Object({
    criteria: Type.Object(Object.fromEntries(criteria.map((id) => [id, score])), object),
    hardGates: Type.Object(Object.fromEntries(gates.map((id) => [id, gate])), object),
    findings: Type.Array(Type.Object({
      category: literals([...FINDING_CATEGORIES]),
      paths: Type.Array(Type.String()),
      severity: literals(["low", "medium", "high", "critical"]),
      summary: Type.String(), evidence,
    }, object)),
  }, object);
  return Object.assign(read, { schema });
}

export function needsBoundaryAdjudication(result: EvaluationResult): boolean {
  if (result.hardGateFailures.length) return false;
  return result.hardGateUnknown.length > 0 || (result.score >= 80 && result.score <= 90);
}
