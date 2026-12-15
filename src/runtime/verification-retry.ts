import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { digest } from "../graph/schema.js";
import type { RunStore } from "../storage/run-store.js";
import { RalphError, redact } from "../util.js";
import type { VerifierResult } from "../verifier.js";

export interface IntegratedResult extends VerifierResult {
  failedChecks?: string[];
  images?: string[];
  imageDigest?: string;
}

export async function frameDigest(paths: string[]) {
  return digest(await Promise.all(paths.map(async (path) =>
    createHash("sha256").update(await readFile(path)).digest("hex"))));
}

export async function reusableEvidence(result: IntegratedResult) {
  if (!result.ok) return false;
  if (result.commands?.some((row) => row.command.trim() === "git diff --check") &&
      !result.gates.some((gate) => gate.id === "snapshot_diff_check" && gate.status === "pass")) return false;
  if (!result.images) return !result.imageDigest;
  if (!result.images.length) return false;
  try {
    return !!result.imageDigest && result.imageDigest === await frameDigest(result.images);
  } catch {
    return false;
  }
}

export async function requireRunnableChecks(
  store: RunStore, nodeId: string, revision: number, result: VerifierResult,
) {
  const blocked = result.commands.find((command) =>
    ([126, 127].includes(command.exitCode) && /permission denied|not found|cannot execute/i.test(command.stderr)) ||
    (command.exitCode !== 0 && /is not recognized as an internal or external command/i.test(command.stderr)));
  if (!blocked) return;
  const reason = "검사 도구를 실행할 수 없습니다. " + redact(blocked.command);
  await store.recordEvidence(nodeId, revision, reason, { blocked });
  throw new RalphError(reason, "prerequisite_unavailable", 10);
}

interface BrowserCheck {
  ok: boolean;
  summary: string;
  images?: string[];
  failedChecks?: string[];
}

// Only infrastructure failures are eligible. A failing interaction is a
// completed check and must stay failed. Never retry after cancellation or drift.
export async function runBrowserChecks(
  run: () => Promise<BrowserCheck>,
  onInterrupted: (message: string) => Promise<void>,
  signal: AbortSignal,
): Promise<BrowserCheck> {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await run();
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof RalphError && error.code === "browser_evidence_unavailable")) throw error;
      await onInterrupted(error.message);
      if (attempt === 2) throw new RalphError("브라우저 검사 기록을 수집하지 못했습니다. " + error.message, "prerequisite_unavailable", 10);
    }
  }
}
