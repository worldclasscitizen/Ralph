import { runProofCommand } from "../verifier.js";
import type { VerifierResult } from "../verifier.js";
import type { TaskContract } from "../types.js";
import { BASELINE_NODE } from "../playbooks.js";
import { RalphError } from "../util.js";
import type { RunStore } from "../storage/run-store.js";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../util.js";

type CommandResult = VerifierResult["commands"][number];
const TODO_BROWSER = fileURLToPath(new URL("../../assets/benchmarks/todo-browser-check.mjs", import.meta.url));

export async function preflightTodoBrowser() {
  const result = await runCommand(process.execPath, [TODO_BROWSER, "--preflight"], { timeoutMs: 15_000 });
  if (result.exitCode !== 0) throw new RalphError(
    "The Todo benchmark needs Playwright and Chromium available to Ralph. Use the Ralph source checkout with its development dependencies and run npx playwright install chromium.",
    "benchmark_browser_unavailable", 4,
  );
}

export async function verifyTodoBrowser(store: RunStore, root: string, head: string, signal: AbortSignal, version?: 2) {
  const output = await mkdtemp(join(store.directory, "browser-evidence-"));
  const result = await runCommand(process.execPath, [TODO_BROWSER, root, output, ...(version === 2 ? ["--v2"] : [])], { cwd: root, signal, timeoutMs: 45_000 });
  const report = result.stdout.trim() || result.stderr.trim();
  return {
    ok: result.exitCode === 0,
    summary: `Todo integrated Chromium verification (exit ${result.exitCode}, commit ${head}):\n${report}\nEvidence directory: ${output}`,
  };
}

function metric(result: CommandResult) {
  const value = /^\s*RALPH_METRIC=(-?\d+(?:\.\d+)?)(?:\s|$)/m.exec(result.stdout)?.[1];
  return value === undefined ? undefined : Number(value);
}

export async function captureBaseline(root: string, contract: TaskContract, signal: AbortSignal) {
  const proof = contract.playbookProof;
  if (!proof || !contract.verifierCommands.includes(proof.command))
    throw new RalphError("변경 전 결과를 확인할 승인된 명령이 없습니다.", "playbook_evidence_missing", 10);
  const result = await runProofCommand(root, proof.command, signal);
  const expected = contract.playbook === "bugfix"
    ? result.exitCode !== 0 && !!proof.failureMarker && (result.stdout + result.stderr).includes(proof.failureMarker)
    : result.exitCode === 0 && Number.isFinite(metric(result));
  return { result, expected };
}

export async function comparePlaybookProof(store: RunStore, contract: TaskContract, result: VerifierResult) {
  if (!["bugfix", "performance"].includes(contract.playbook ?? "")) return;
  const id = (await store.state()).nodes[BASELINE_NODE]?.result?.evidenceIds[0];
  const before = id ? await store.artifact(id) as CommandResult : undefined;
  const proof = contract.playbookProof;
  const after = result.commands.find((row) => row.command === proof?.command);
  if (!proof || !before || before.command !== proof.command || !after || after.exitCode !== 0)
    throw new RalphError("같은 명령의 변경 전후 검증 결과가 모두 필요합니다.", "playbook_evidence_missing", 10);
  if (contract.playbook === "bugfix") {
    if (!proof.failureMarker || (after.stdout + after.stderr).includes(proof.failureMarker))
      throw new RalphError("동일한 재현 명령에서 기존 증상이 남아 있습니다.", "playbook_evidence_missing", 10);
    return "수정 전에는 재현됐고, 수정 후 같은 명령에서 증상이 사라졌습니다.";
  }
  const baseline = metric(before);
  const changed = metric(after);
  if (baseline === undefined || changed === undefined ||
    (proof.direction === "lower" ? changed >= baseline : changed <= baseline))
    throw new RalphError("같은 측정 명령에서 요청한 방향의 성능 개선이 확인되지 않았습니다.", "playbook_evidence_missing", 10);
  return "같은 명령으로 측정한 변경 전후 값: " + baseline + " → " + changed;
}
