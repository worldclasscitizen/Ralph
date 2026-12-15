import { protectedCheckInputs } from "./check-inputs.js";
import type { ExecutionPlan } from "../interaction/approval.js";
import type { CriticAssessment, EvaluationResult } from "../types.js";
import type { VerifierResult } from "../verifier.js";
import { digest } from "../graph/schema.js";
import { covered, matches } from "../graph/compiler.js";
import { git } from "../workspace/manager.js";

export interface ValidationEvidence {
  assessment: CriticAssessment;
  evaluation: EvaluationResult;
  verifier: VerifierResult & { failedChecks?: string[] };
}

export function findingIdentity(finding: CriticAssessment["findings"][number]) {
  return digest({
    category: finding.category,
    paths: [...new Set(finding.paths ?? [])].sort(),
    summary: finding.summary.trim().replace(/\s+/g, " "),
  });
}

export function issueSummary({ assessment, evaluation, verifier }: ValidationEvidence) {
  const problems = assessment.findings.filter((f) => evaluation.hardGateFailures.includes("finding:" + f.category) ||
    (f.severity === "critical" && f.category !== "evidence_gap"));
  const paths = problems.length && problems.every((item) => item.paths?.length)
    ? [...new Set(problems.flatMap((item) => item.paths))].sort() : [];
  const checks = [
    ...verifier.commands.filter((row) => row.exitCode !== 0).map((row) => row.command),
    ...verifier.gates.filter((row) => row.status === "fail").map((row) => row.id),
    ...(verifier.failedChecks ?? []),
  ].sort();
  // Keep distinct symptoms in the same file separate.
  const signature = digest({ paths, checks, defects: problems.map(findingIdentity).sort(), failures: [...evaluation.hardGateFailures].sort() });
  return { paths, signature, checks, problems };
}

export async function eligibleRepairs(root: string, plan: ExecutionPlan, head: string, protectedPaths: string[]) {
  const changed = (await git(root, [
    "diff", "--name-only", "--no-renames", "-z", plan.baseHead, head, "--",
  ])).split("\0").filter(Boolean);
  const protectedFiles = [
    ...protectedPaths, ...(plan.contract.playbookProof?.inputs ?? []),
    ...(plan.config.verification?.frozenInvariants ?? []),
    ...(plan.conventions?.sources ?? []).filter((source) => source.kind === "document").map((source) => source.path),
  ];
  const commands = [...plan.envelope.verifierIds, plan.contract.premiseProbe?.command ?? ""];
  const checkInputs = await protectedCheckInputs(root, [plan.baseHead, head], commands);
  if (!checkInputs) return new Set<string>();
  return new Set(changed.filter((path) => covered(path, plan.envelope.writePaths) &&
    !covered(path, plan.envelope.exclude) && !path.includes("\\") &&
    !protectedFiles.some((pattern) => matches(path, pattern)) &&
    !checkInputs.some((pattern) => matches(path, pattern))));
}
