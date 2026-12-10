import type { ArenaReview } from "./review-result.js";
import type { ClarificationRequest } from "../interaction/clarification.js";

export type Decision =
  | { kind: "question"; question: ClarificationRequest }
  | { kind: "plan"; token: string; workers: number; scope: string[]; checks: string[]; models: string[]; arena?: ArenaReview }
  | { kind: "final"; token: string; checks: number; files: { status: string; path: string }[]; diff?: string };
