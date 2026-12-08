export type ActivityKind = "plan" | "implementation" | "review" | "verification" | "fallback" | "recovery" | "direction" | "approval" | "evidence" | "status";
export type ReviewActivity = {
  id: string; at: string; kind: ActivityKind; action: string;
  nodeId?: string; modelId?: string; durationMs?: number; status?: string; detail?: string; evidenceId?: string;
};
export type ReviewCall = {
  id: string; at: string; nodeId: string; generation?: number; kind: ActivityKind; role?: string;
  modelId: string; connectionId: string; state: "running" | "completed" | "failed" | "interrupted";
  durationMs?: number; tokens?: number; usd: number | null; error?: string;
};
export type ReviewEvidence = {
  id: string; summary?: string; score?: number; verdict?: string; reviewer?: string;
  checks: { command: string; exitCode: number | null }[];
  gates: { id: string; status: string }[];
};
export type ArenaReview = {
  selected: string; reason?: string; design?: string; evidenceId?: string; maxModelAttempts?: number;
  judge?: string;
  candidates: { id: string; valid: boolean; evidenceId?: string; design?: string; error?: string }[];
};
export type ReviewResult = {
  status: string; summary?: string; outputHead?: string; files: string[]; fileBasis?: "git" | "recorded"; evidence: ReviewEvidence[];
};
export type RunReview = {
  request?: string; startedAt: string; endedAt?: string; activeMs: number;
  activity: ReviewActivity[]; calls: ReviewCall[]; cost: { calls: number; pricedCalls: number; inFlight: number; usd: number | null };
  result: ReviewResult; node?: ReviewResult & { id: string; generation: number };
  arena?: ArenaReview;
};
