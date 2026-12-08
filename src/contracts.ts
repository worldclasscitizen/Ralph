import { randomUUID } from "node:crypto";
import type { ExecutionProfile, TaskContract, TaskType } from "./types.js";
import { RISK_TIERS, TASK_TYPES } from "./types.js";
import { RalphError, sha256 } from "./util.js";
import { Type, type Static } from "@sinclair/typebox";
import Ajv from "ajv";
import { isPlaybook, PLAYBOOKS } from "./playbooks.js";
import { normalizePattern } from "./graph/compiler.js";

const probeField = Type.String({ pattern: "\\S", maxLength: 400 });

export const RiskAssessmentFields = {
  riskTier: Type.Union(RISK_TIERS.map((tier) => Type.Literal(tier))),
  riskReason: Type.String({ pattern: "\\S", maxLength: 600 }),
};

export const TaskContractDraftSchema = Type.Object(
  {
    taskType: Type.Union(TASK_TYPES.map((value) => Type.Literal(value))),
    playbook: Type.Optional(Type.Union(Object.keys(PLAYBOOKS).map((key) => Type.Literal(key)))),
    conventionReview: Type.Optional(Type.Literal(true)),
    minWorkers: Type.Optional(Type.Integer({ minimum: 2, maximum: 32 })),
    playbookProof: Type.Optional(Type.Object({
      command: Type.String({ minLength: 1, maxLength: 2000 }),
      failureMarker: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
      direction: Type.Optional(Type.Union([Type.Literal("lower"), Type.Literal("higher")])),
      inputs: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 12, uniqueItems: true })),
    }, { additionalProperties: false })),
    premiseProbe: Type.Optional(Type.Object({ assumption: probeField, command: Type.String({ pattern: "\\S", maxLength: 2000 }), confirms: probeField, refutes: probeField }, { additionalProperties: false })),
    goal: Type.String({
      minLength: 1,
      description:
        "One explicit task goal; the field is named goal, not objective.",
    }),
    include: Type.Array(Type.String(), {
      description: "Allowed file write paths",
    }),
    exclude: Type.Array(Type.String(), {
      description: "Paths that must never change",
    }),
    acceptanceCriteria: Type.Array(Type.String({ minLength: 1 }), {
      minItems: 1,
    }),
    verifierCommands: Type.Array(Type.String()),
    requiredArtifacts: Type.Array(Type.String()),
    executionProfile: Type.Union(
      ["balanced", "quality", "fast", "budget"].map((value) =>
        Type.Literal(value),
      ),
    ),
    riskTier: Type.Optional(RiskAssessmentFields.riskTier),
    riskReason: Type.Optional(RiskAssessmentFields.riskReason),
    requirements: Type.Optional(Type.Array(Type.String())),
    attachments: Type.Optional(Type.Array(Type.String())),
    constraints: Type.Optional(Type.Array(Type.String())),
  },
  { additionalProperties: false },
);
export type TaskContractDraft = Static<typeof TaskContractDraftSchema>;

/** Natural-language planning requires an assessment in its model output. */
export const AssessedTaskContractDraftSchema = Type.Object(
  { ...TaskContractDraftSchema.properties, ...RiskAssessmentFields },
  { additionalProperties: false },
);
type AssessedTaskContractDraft = Static<typeof AssessedTaskContractDraftSchema>;

const draftAjv = new Ajv.default({ allErrors: true, strict: false });
const validateDraft = draftAjv.compile(TaskContractDraftSchema);
const validateAssessedDraft = draftAjv.compile<AssessedTaskContractDraft>(
  AssessedTaskContractDraftSchema,
);

export function validateContractDraft(
  input: unknown,
  projectRoot: string,
): TaskContract {
  if (!validateDraft(input))
    throw new RalphError(
      `TaskContract JSON schema: ${draftAjv.errorsText(validateDraft.errors)}`,
      "schema_error",
    );
  return validateContract(input, projectRoot);
}

export function validateAssessedContractDraft(
  input: unknown,
  projectRoot: string,
): TaskContract & Pick<AssessedTaskContractDraft, "riskTier" | "riskReason"> {
  if (!validateAssessedDraft(input))
    throw new RalphError(
      `TaskContract JSON schema: ${draftAjv.errorsText(validateAssessedDraft.errors)}`,
      "schema_error",
    );
  return {
    ...validateContract(input, projectRoot),
    riskTier: input.riskTier,
    riskReason: input.riskReason.trim(),
  };
}

export function validateContract(
  input: unknown,
  projectRoot: string,
): TaskContract {
  if (!input || typeof input !== "object")
    throw new RalphError("작업 계약이 JSON 객체가 아닙니다.", "schema_error");
  const row = input as Record<string, unknown>;
  if (!TASK_TYPES.includes(row.taskType as TaskType))
    throw new RalphError("taskType이 올바르지 않습니다.", "schema_error");
  const profiles: ExecutionProfile[] = [
    "balanced",
    "quality",
    "fast",
    "budget",
  ];
  const list = (key: string): string[] => {
    if (row[key] === undefined) return [];
    if (
      !Array.isArray(row[key]) ||
      !(row[key] as unknown[]).every((value) => typeof value === "string")
    )
      throw new RalphError(
        `${key}는 문자열 배열이어야 합니다.`,
        "schema_error",
      );
    return row[key] as string[];
  };
  if (typeof row.goal !== "string" || !row.goal.trim())
    throw new RalphError("작업 목표가 비어 있습니다.", "schema_error");
  const minWorkers = row.minWorkers as number | undefined;
  if (minWorkers !== undefined && (!Number.isInteger(minWorkers) || minWorkers < 2 || minWorkers > 32))
    throw new RalphError("최소 작업 노드 수는 2부터 32까지 지정할 수 있습니다.", "schema_error", 4);
  const riskTier = RISK_TIERS.find((tier) => tier === row.riskTier);
  if (row.riskTier !== undefined && !riskTier)
    throw new RalphError(
      "위험도는 T0부터 T3까지 지정할 수 있습니다.",
      "schema_error",
    );
  const profile = profiles.includes(row.executionProfile as ExecutionProfile)
    ? (row.executionProfile as ExecutionProfile)
    : "balanced";
  const contract: TaskContract = {
    ...(minWorkers !== undefined ? { minWorkers } : {}),
    ...(isPlaybook(row.playbook) ? { playbook: row.playbook, playbookVersion: 1 as const } : {}),
    ...(row.conventionReview === true ? { conventionReview: true as const } : {}),
    id: typeof row.id === "string" && row.id ? row.id : randomUUID(),
    taskType: row.taskType as TaskType,
    goal: row.goal.trim(),
    include: list("include"),
    exclude: list("exclude"),
    requirements: list("requirements"),
    acceptanceCriteria: list("acceptanceCriteria"),
    verifierCommands: list("verifierCommands"),
    requiredArtifacts: list("requiredArtifacts"),
    attachments: list("attachments"),
    constraints: list("constraints"),
    executionProfile: profile,
    projectRoot,
    ...(riskTier ? { riskTier } : {}),
    ...(typeof row.riskReason === "string" && row.riskReason.trim()
      ? { riskReason: row.riskReason.trim() }
      : {}),
    ...(typeof row.modelOverride === "string" && row.modelOverride.trim()
      ? { modelOverride: row.modelOverride.trim() }
      : {}),
  };
  if (!contract.acceptanceCriteria.length)
    throw new RalphError("최소 하나의 완료 기준이 필요합니다.", "schema_error");
  const proof = row.playbookProof as TaskContract["playbookProof"];
  if (proof !== undefined) {
    if (!proof || typeof proof.command !== "string" || !contract.verifierCommands.includes(proof.command) ||
        (contract.playbook === "bugfix" ? typeof proof.failureMarker !== "string" || !proof.failureMarker.trim()
          : contract.playbook === "performance" ? !["lower", "higher"].includes(proof.direction ?? "") : true))
      throw new RalphError("Playbook proof must match an approved command and completion rule", "schema_error", 4);
    if (proof.inputs !== undefined && (!Array.isArray(proof.inputs) || proof.inputs.length > 12 ||
        new Set(proof.inputs).size !== proof.inputs.length || proof.inputs.some((path) => typeof path !== "string" ||
          path.length > 500 || normalizePattern(path) !== path || /[*?]/.test(path) ||
          path.split("/").some((part) => !part || part === "."))))
      throw new RalphError("Proof inputs must be exact workspace files", "schema_error", 4);
    contract.playbookProof = { command: proof.command, ...(proof.inputs?.length ? { inputs: proof.inputs } : {}),
      ...(contract.playbook === "bugfix" ? { failureMarker: proof.failureMarker } : { direction: proof.direction }) };
  }
  const probe = row.premiseProbe as TaskContract["premiseProbe"];
  if (probe !== undefined) contract.premiseProbe = validatePremiseProbe(probe, contract.verifierCommands);
  return contract;
}

export function validatePremiseProbe(probe: unknown, approvedCommands: string[]): NonNullable<TaskContract["premiseProbe"]> {
  const value = probe as NonNullable<TaskContract["premiseProbe"]> | undefined;
  if (!value || typeof value !== "object" || typeof value.command !== "string" || !approvedCommands.includes(value.command) ||
      ![value.assumption, value.confirms, value.refutes].every((field) => typeof field === "string" && field.trim() && field.length <= 400) ||
      value.confirms.includes(value.refutes) || value.refutes.includes(value.confirms))
    throw new RalphError("A premise probe needs an approved command and distinct observable markers", "schema_error", 4);
  return { assumption: value.assumption, command: value.command, confirms: value.confirms, refutes: value.refutes };
}

export function contractHash(contract: TaskContract): string {
  const { approvedHash: _hash, approvedAt: _at, ...unsigned } = contract;
  return sha256(JSON.stringify(unsigned));
}

export function approveContract(contract: TaskContract): TaskContract {
  const approvedAt = new Date().toISOString();
  const approvedHash = contractHash(contract);
  return { ...contract, approvedHash, approvedAt };
}

export function assertApproved(contract: TaskContract): void {
  if (
    !contract.approvedHash ||
    contract.approvedHash !== contractHash(contract)
  )
    throw new RalphError(
      "승인된 작업 계약의 hash가 일치하지 않습니다.",
      "contract_tampered",
      4,
    );
}
