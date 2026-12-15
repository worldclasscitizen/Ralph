import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { assessmentReader, evaluateAssessment, loadRubric, needsBoundaryAdjudication } from "../src/evaluator.js";
import type { CriticAssessment, TaskType } from "../src/types.js";

interface Profile {
  id: string;
  criterionLevel: "absent" | "partial" | "verified" | "complete";
  taskGateStatus: "pass" | "fail" | "unknown";
  finding: { severity: "high"; kind: string } | null;
  expectedDecision: string;
  expectedBoundaryAdjudication: boolean;
}

describe("critic synthetic unit fixtures", () => {
  it("matches all 24 synthetic scoring cases", async () => {
    const fixture = JSON.parse(await readFile(resolve("assets/evals/critic-synthetic-unit-cases.json"), "utf8")) as { tasks: TaskType[]; profiles: Profile[] };
    let count = 0;
    for (const task of fixture.tasks) {
      const rubric = await loadRubric(task);
      for (const profile of fixture.profiles) {
        const assessment: CriticAssessment = {
          criteria: [...rubric.base.criteria, ...rubric.task.criteria].map((item) => ({ id: item.id, level: profile.criterionLevel, evidence: ["fixed fixture"] })),
          hardGates: [...rubric.base.hardGates, ...rubric.task.hardGates].map((item, index, rows) => ({ id: item.id, status: index === rows.length - 1 ? profile.taskGateStatus : "pass", evidence: ["fixed fixture"] })),
          findings: profile.finding ? [{ category: profile.finding.kind === "environment" ? "evidence_gap" : "behavior", paths: [], severity: profile.finding.severity, summary: profile.finding.kind, evidence: ["fixed fixture"] }] : [],
        };
        const result = await evaluateAssessment(task, assessment, { workerOk: true, verifierOk: true, threshold: 85 });
        expect(result.verdict, `${task}/${profile.id}`).toBe(profile.expectedDecision);
        expect(needsBoundaryAdjudication(result), `${task}/${profile.id} boundary`).toBe(profile.expectedBoundaryAdjudication);
        count += 1;
      }
    }
    expect(count).toBe(24);
  });

  it("rejects missing criterion evidence rows", async () => {
    const rubric = await loadRubric("backend_core");
    const assessment: CriticAssessment = {
      criteria: [...rubric.base.criteria, ...rubric.task.criteria].slice(1).map((item) => ({ id: item.id, level: "complete", evidence: ["x"] })),
      hardGates: [...rubric.base.hardGates, ...rubric.task.hardGates].map((item) => ({ id: item.id, status: "pass", evidence: ["x"] })),
      findings: [],
    };
    await expect(evaluateAssessment("backend_core", assessment)).rejects.toThrow("criterion ID");
  });
});

async function fullCredit(): Promise<CriticAssessment> {
  const { base, task } = await loadRubric("backend_core");
  return {
    criteria: [...base.criteria, ...task.criteria].map(({ id }) => ({ id, level: "complete", evidence: ["check"] })),
    hardGates: [...base.hardGates, ...task.hardGates].map(({ id }) => ({ id, status: "pass", evidence: ["check"] })),
    findings: [{ severity: "low", category: "integrity", summary: "복원 시 같은 값이 두 번 저장됩니다.",
      evidence: ["한 항목을 삭제하고 같은 이름을 다시 만든 뒤 복원하면 두 항목이 남습니다."], paths: ["store.mjs"] }],
  };
}

it.each(["requirement", "behavior", "integrity"] as const)("blocks a confirmed low-severity %s failure even at 100", async (category) => {
  const assessment = await fullCredit();
  assessment.findings[0]!.category = category;
  const result = await evaluateAssessment("backend_core", assessment);
  expect(result).toMatchObject({ score: 100, hardGateFailures: ["finding:" + category], verdict: "retry" });
  expect(needsBoundaryAdjudication(result)).toBe(false);
  assessment.hardGates[0]!.status = "unknown";
  expect(needsBoundaryAdjudication(await evaluateAssessment("backend_core", assessment))).toBe(false);
});

it("keeps optional improvements score-based, requires evidence and preserves failed checks", async () => {
  const assessment = await fullCredit();
  const finding = assessment.findings[0]!;
  finding.category = "polish";
  expect((await evaluateAssessment("backend_core", assessment)).verdict).toBe("pass");
  finding.severity = "critical";
  expect((await evaluateAssessment("backend_core", assessment)).verdict).toBe("retry");
  finding.severity = "medium";
  finding.category = "evidence_gap";
  const unknown = await evaluateAssessment("backend_core", assessment);
  expect(unknown).toMatchObject({ verdict: "needs_operator", hardGateUnknown: ["finding:evidence_gap"] });
  expect(needsBoundaryAdjudication(unknown)).toBe(true);
  const failed = await evaluateAssessment("backend_core", assessment, { workerOk: true, verifierOk: false });
  expect(failed.hardGateFailures).toContain("deterministic_verifier_failed");
  expect(needsBoundaryAdjudication(failed)).toBe(false);
});

it("rejects ambiguous findings before providers can supply a verdict", async () => {
  const read = await assessmentReader("backend_core");
  const assessment = await fullCredit();
  expect(read(JSON.stringify(assessment))).toEqual(assessment);
  for (const invalid of [{ category: undefined }, { category: "maybe" }, { paths: "store.mjs" }, { evidence: [] }]) {
    const findings = [{ ...assessment.findings[0], ...invalid }];
    expect(() => read(JSON.stringify({ ...assessment, findings }))).toThrow("Invalid critic assessment");
  }
});

it("requires reviewers to locate missing mandatory evidence in the rubric", async () => {
  const read = await assessmentReader("backend_core");
  const assessment = await fullCredit();
  const issue = assessment.findings[0]!;
  issue.category = "evidence_gap";
  assessment.criteria[0]!.level = "verified";
  expect(() => read(JSON.stringify(assessment))).toThrow("missing mandatory observation");
  assessment.criteria[0]!.level = "partial";
  expect((await evaluateAssessment("backend_core", read(JSON.stringify(assessment)))).verdict).toBe("needs_operator");
  assessment.criteria[0]!.level = "complete";
  assessment.hardGates[0]!.status = "unknown";
  expect((await evaluateAssessment("backend_core", read(JSON.stringify(assessment)))).verdict).toBe("needs_operator");
});
