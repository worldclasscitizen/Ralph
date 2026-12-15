import { runProofCommand, verificationEnvironment } from "../verifier.js";
import type { VerifierResult } from "../verifier.js";
import type { TaskContract } from "../types.js";
import { BASELINE_NODE } from "../playbooks.js";
import { RalphError, redact } from "../util.js";
import type { RunStore } from "../storage/run-store.js";
import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../util.js";
import { digest } from "../graph/schema.js";
import { hashProjectFile } from "./prerequisites.js";

type CommandResult = VerifierResult["commands"][number];
const TODO_BROWSER = fileURLToPath(new URL("../../assets/benchmarks/todo-browser-check.mjs", import.meta.url));
export const TODO_BROWSER_V4 = fileURLToPath(new URL("../../assets/benchmarks/todo-browser-v4.mjs", import.meta.url));
export const TODO_BROWSER_V3 = fileURLToPath(new URL("../../assets/benchmarks/todo-browser-scenarios.mjs", import.meta.url));

export async function preflightTodoBrowser(version?: 3 | 4) {
  const script = version === 4 ? TODO_BROWSER_V4 : version === 3 ? TODO_BROWSER_V3 : TODO_BROWSER;
  const result = await runCommand(process.execPath, [script, "--preflight"], { timeoutMs: 15_000 });
  if (result.exitCode !== 0) throw new RalphError(
    "The Todo benchmark needs Playwright and Chromium available to Ralph. Use the Ralph source checkout with its development dependencies and run npx playwright install chromium.",
    "benchmark_browser_unavailable", 4,
  );
  return result.stdout.trim() || undefined;
}

export async function verifyTodoBrowser(store: RunStore, root: string, head: string, signal: AbortSignal, version?: 2 | 3 | 4) {
  const output = await mkdtemp(join(store.directory, "browser-evidence-"));
  const script = version === 4 ? TODO_BROWSER_V4 : version === 3 ? TODO_BROWSER_V3 : TODO_BROWSER;
  const result = await runCommand(process.execPath, [script, root, output, ...(version === 4 ? ["--design-captures"] : version === 2 ? ["--v2"] : [])],
    { cwd: root, signal, timeoutMs: 45_000 }).catch((error) => {
      signal.throwIfAborted();
      throw new RalphError(redact(String(error)), "browser_evidence_unavailable", 10);
    });
  const report = result.stdout.trim() || result.stderr.trim();
  let images: string[] | undefined;
  let failedChecks: string[] | undefined;
  if (version === 4) {
    try {
      const { checks } = JSON.parse(report) as { checks: { name: string; pass: boolean }[] };
      if (!Array.isArray(checks) || checks.length !== 8 ||
          checks.some((row) => typeof row.name !== "string" || typeof row.pass !== "boolean"))
        throw new Error("Incomplete browser observations");
      failedChecks = checks.filter((check) => !check.pass).map((check) => check.name);
      if ((failedChecks.length === 0) !== (result.exitCode === 0)) throw new Error("Inconsistent browser exit");
      if (result.exitCode === 0) images = await verifiedFrames(output, report);
    } catch (error) {
      throw new RalphError(redact(String(error)).slice(0, 400) + " · " + output, "browser_evidence_unavailable", 10);
    }
  }
  return {
    ok: result.exitCode === 0, images, failedChecks,
    summary: `Todo integrated Chromium verification (exit ${result.exitCode}, commit ${head}):\n${report}\nEvidence directory: ${output}`,
  };
}

function metric(result: CommandResult) {
  const value = /^\s*RALPH_METRIC=(-?\d+(?:\.\d+)?)(?:\s|$)/m.exec(result.stdout)?.[1];
  return value === undefined ? undefined : Number(value);
}

export async function proofConditions(root: string, contract: TaskContract) {
  const environment = verificationEnvironment();
  const inputs = await Promise.all((contract.playbookProof?.inputs ?? []).map(async (path) => {
    try {
      return await hashProjectFile(root, path);
    } catch {
      throw new RalphError(`재현용 입력 파일을 확인할 수 없습니다: ${path}`, "playbook_evidence_missing", 10);
    }
  }));
  return { environment, inputs };
}

export async function captureBaseline(root: string, contract: TaskContract, signal: AbortSignal) {
  const proof = contract.playbookProof;
  if (!proof || !contract.verifierCommands.includes(proof.command))
    throw new RalphError("변경 전 결과를 확인할 승인된 명령이 없습니다.", "playbook_evidence_missing", 10);
  const conditions = await proofConditions(root, contract);
  const result = { ...await runProofCommand(root, proof.command, signal), conditions };
  await assertProofInputsUnchanged(root, contract, conditions);
  const expected = contract.playbook === "bugfix"
    ? result.exitCode !== 0 && !!proof.failureMarker && (result.stdout + result.stderr).includes(proof.failureMarker)
    : result.exitCode === 0 && Number.isFinite(metric(result));
  return { result, expected };
}

export async function assertProofInputsUnchanged(root: string, contract: TaskContract, conditions: Awaited<ReturnType<typeof proofConditions>>) {
  if (conditions.inputs.length && digest(conditions.inputs) !== digest((await proofConditions(root, contract)).inputs))
    throw new RalphError("검증 중 고정 재현 입력이 변경됐습니다.", "playbook_evidence_missing", 10);
}

export async function comparePlaybookProof(store: RunStore, contract: TaskContract, result: VerifierResult, conditions?: Awaited<ReturnType<typeof proofConditions>>) {
  if (!["bugfix", "performance"].includes(contract.playbook ?? "")) return;
  const id = (await store.state()).nodes[BASELINE_NODE]?.result?.evidenceIds[0];
  const before = id ? await store.artifact(id) as CommandResult & { conditions?: typeof conditions } : undefined;
  const proof = contract.playbookProof;
  const after = result.commands.find((row) => row.command === proof?.command);
  if (!proof || !before || before.command !== proof.command || !after || after.exitCode !== 0)
    throw new RalphError("같은 명령의 변경 전후 검증 결과가 모두 필요합니다.", "playbook_evidence_missing", 10);
  if ((!before.conditions && proof.inputs?.length) ||
      (before.conditions && (!conditions || digest(before.conditions) !== digest(conditions))))
    throw new RalphError("변경 전후 재현 입력 또는 실행 환경이 달라졌습니다.", "playbook_evidence_missing", 10);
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

// Restrict image inputs to the expected frames from the controlled browser runner.
export async function verifiedFrames(directory: string, report: string) {
  const expected = new Set(["desktop-empty", "desktop-populated", "desktop-edit", "desktop-completed",
    "desktop-undo", "mobile-invalid", "mobile-corrected", "mobile-long-title", "mobile-full-title"].map(s => s + ".png"));
  const images: string[] = [];
  for (const { file, sha256 } of JSON.parse(report).screenshots) {
    if (!expected.delete(file)) throw new Error("Unexpected or duplicate browser evidence");
    const path = join(directory, file);
    if (createHash("sha256").update(await readFile(path)).digest("hex") !== sha256)
      throw new Error("Browser evidence changed");
    images.push(path);
  }
  if (expected.size) throw new Error("Missing browser evidence");
  return images;
}
