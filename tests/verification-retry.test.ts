import { it, expect, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frameDigest, reusableEvidence, requireRunnableChecks, runBrowserChecks, type IntegratedResult } from "../src/runtime/verification-retry.js";
import { RalphError } from "../src/util.js";
import type { RunStore } from "../src/storage/run-store.js";

it("refuses to reuse failed, incomplete, modified or missing captures", async () => {
  const root = await mkdtemp(join(tmpdir(), "ralph-frames-"));
  const frame = join(root, "screen.png");
  try {
    await writeFile(frame, "original");
    const result = { ok: true, images: [frame] } as IntegratedResult;
    expect(await reusableEvidence(result)).toBe(false);
    result.imageDigest = await frameDigest([frame]);
    expect(await reusableEvidence(result)).toBe(true);
    expect(await reusableEvidence({ ...result, ok: false })).toBe(false);
    await writeFile(frame, "changed");
    expect(await reusableEvidence(result)).toBe(false);
    await rm(frame);
    expect(await reusableEvidence(result)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("retains the checker failure and bounds the extra browser attempt", async () => {
  const controller = new AbortController();
  const run = vi.fn().mockRejectedValue(new RalphError("no report", "browser_evidence_unavailable", 10));
  const note = vi.fn();
  await expect(runBrowserChecks(run, note, controller.signal)).rejects.toMatchObject({ code: "prerequisite_unavailable" });
  expect(run).toHaveBeenCalledTimes(2);
  expect(note).toHaveBeenCalledTimes(2);
  run.mockRejectedValueOnce(new Error("unexpected"));
  await expect(runBrowserChecks(run, note, controller.signal)).rejects.toThrow("unexpected");
  controller.abort();
  await expect(runBrowserChecks(run, note, controller.signal)).rejects.toThrow();
  expect(run).toHaveBeenCalledTimes(3);
});

it("keeps a missing executable separate from a failed assertion", async () => {
  const store = { recordEvidence: vi.fn() } as unknown as RunStore;
  const check = (exitCode: number, stderr: string) => requireRunnableChecks(store, "work", 1, {
    ok: false, exitCode, summary: "", riskTier: "T1", gates: [],
    commands: [{ command: "run-check", exitCode, stderr, stdout: "" }],
  });
  await expect(check(1, "value not found")).resolves.toBeUndefined();
  await expect(check(127, "run-check: command not found")).rejects.toMatchObject({ code: "prerequisite_unavailable" });
  await expect(check(1, "run-check is not recognized as an internal or external command")).rejects.toMatchObject({ code: "prerequisite_unavailable" });
  expect(store.recordEvidence).toHaveBeenCalledTimes(2);
});

it("treats a failed browser scenario as a real result and rejects interrupted reports", async () => {
  const { verifyTodoBrowser } = await import("../src/runtime/quality.js");
  const util = await import("../src/util.js");
  const root = await mkdtemp(join(tmpdir(), "ralph-report-"));
  const store = { directory: root } as RunStore;
  const checks = Array.from({ length: 8 }, (_, i) => ({ name: "scenario " + i, pass: i !== 0 }));
  const run = vi.spyOn(util, "runCommand")
    .mockResolvedValueOnce({ exitCode: 1, stdout: JSON.stringify({ checks }), stderr: "" })
    .mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "browser closed" })
    .mockResolvedValueOnce({ exitCode: 0, stdout: JSON.stringify({ checks }), stderr: "" })
    .mockRejectedValueOnce(new Error("Command timed out"));
  const evaluate = () => verifyTodoBrowser(store, root, "a", new AbortController().signal, 4);
  try {
    await expect(evaluate()).resolves.toMatchObject({ ok: false, failedChecks: ["scenario 0"] });
    for (let i = 0; i < 3; i++)
      await expect(evaluate()).rejects.toMatchObject({ code: "browser_evidence_unavailable" });
  } finally {
    run.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps distinct defects in one file separate without depending on path order", async () => {
  const { findingIdentity } = await import("../src/runtime/repair-scope.js");
  const a = { category: "behavior", paths: ["b", "a"], severity: "low", summary: "Save fails", evidence: ["test"] } as const;
  const id = findingIdentity({ ...a, paths: [...a.paths], evidence: [...a.evidence] });
  const next = { ...a, paths: ["a", "b"], evidence: ["test"] };
  expect(findingIdentity({ ...next, summary: "  Save   fails  " })).toBe(id);
  expect(findingIdentity({ ...next, summary: "Restore fails" })).not.toBe(id);
});

it("protects quoted and escaped paths, npm lifecycle scripts and nested checks from both commits", async () => {
  const { protectedCheckInputs } = await import("../src/runtime/check-inputs.js");
  const { git } = await import("../src/workspace/manager.js");
  const root = await mkdtemp(join(tmpdir(), "ralph-command-"));
  try {
    await git(root, ["init", "-b", "main"]);
    await git(root, ["config", "user.email", "test@example.org"]);
    await git(root, ["config", "user.name", "Test"]);
    const commit = async (file: string) => {
      await writeFile(join(root, "package.json"), JSON.stringify({ scripts: {
        test: "npm run verify", pretest: "node checks/setup.mjs", posttest: "node checks/clean.mjs",
        verify: "node " + file + " && npm run test",
      } }));
      await git(root, ["add", "package.json"]);
      await git(root, ["commit", "-m", "fixture"]);
      return git(root, ["rev-parse", "HEAD"]);
    };
    const heads = [await commit("checks/base.mjs"), await commit("checks/run.mjs")];
    for (const command of ["npm test", "npm run test"]) {
      const files = await protectedCheckInputs(root, heads, [command, 'node "checks/verify result.mjs"',
        "node checks/verify\\ escaped.mjs", "node 'checks/a=b.mjs'", 'node --config="./checks/eq=cfg.json"']);
      expect(files).toEqual(expect.arrayContaining(["checks/verify result.mjs", "checks/verify escaped.mjs",
        "checks/a=b.mjs", "checks/eq=cfg.json", "checks/clean.mjs", "checks/setup.mjs", "package.json",
        "checks/base.mjs", "checks/run.mjs"]));
    }
    expect(await protectedCheckInputs(root, heads, ['node "oops'])).toBeUndefined();
    expect(await protectedCheckInputs(root, heads, ["npm run missing"])).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
