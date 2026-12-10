import { Type, type Static } from "@sinclair/typebox";
import Ajv from "ajv";
import {
  AssessedTaskContractDraftSchema,
  RiskAssessmentFields,
} from "../contracts.js";
import { parseJsonObject, RalphError } from "../util.js";

const strict = { additionalProperties: false } as const;

export const RequestDraftSchema = Type.Union([
  Type.Object(
    {
      intent: Type.Literal("answer"),
      answer: Type.String({ pattern: "\\S", maxLength: 24_000 }),
    },
    strict,
  ),
  Type.Object(
    {
      intent: Type.Literal("research"),
      playbook: Type.Optional(Type.Union(["investigation", "design", "review", "security_review", "ui_verification", "postmortem"].map((id) => Type.Literal(id)))),
      steps: Type.Array(Type.String({ pattern: "\\S", maxLength: 2_000 }), {
        minItems: 1,
        maxItems: 4,
      }),
    },
    strict,
  ),
  Type.Object(
    {
      intent: Type.Union([Type.Literal("plan"), Type.Literal("change")]),
      contract: AssessedTaskContractDraftSchema,
    },
    strict,
  ),
  Type.Object(
    {
      intent: Type.Literal("clarify"),
      question: Type.String({ pattern: "\\S", maxLength: 1_000 }),
      options: Type.Optional(Type.Array(Type.String({ pattern: "\\S", maxLength: 250 }), {
        minItems: 2, maxItems: 5, uniqueItems: true,
      })),
    },
    strict,
  ),
]);

export const ContractReviewSchema = Type.Object(
  {
    status: Type.Union([Type.Literal("pass"), Type.Literal("revise")]),
    issues: Type.Array(Type.String({ pattern: "\\S", maxLength: 1_000 }), {
      maxItems: 10,
    }),
    ...RiskAssessmentFields,
  },
  strict,
);

const ajv = new Ajv.default({ allErrors: true, strict: false });
const validateRequest =
  ajv.compile<Static<typeof RequestDraftSchema>>(RequestDraftSchema);
const validateReview =
  ajv.compile<Static<typeof ContractReviewSchema>>(ContractReviewSchema);

export function parseRequestDraft(text: string) {
  const result = parseJsonObject<unknown>(text);
  if (!validateRequest(result))
    throw new RalphError(
      `Request draft schema: ${ajv.errorsText(validateRequest.errors)}`,
      "schema_error",
    );
  return result;
}

export function parseContractReview(text: string) {
  const result = parseJsonObject<unknown>(text);
  if (!validateReview(result))
    throw new RalphError(
      `Contract review schema: ${ajv.errorsText(validateReview.errors)}`,
      "schema_error",
    );
  if ((result.status === "pass") !== (result.issues.length === 0))
    throw new RalphError(
      "A passed review needs no issues; a revision needs at least one issue.",
      "schema_error",
    );
  return result;
}

export class PlanningQuestion extends RalphError {
  constructor(prompt: string, readonly options?: string[]) {
    super(prompt, "input_required", 10);
  }
}
