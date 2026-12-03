import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { approveContract, validateContract } from "../src/contracts.js";
import { legacyPlanInput, migrateGraphState } from "../src/migration/graph.js";
import { ensureState, saveContract } from "../src/state.js";
import { git } from "../src/workspace/manager.js";

let root: string;
let paths: Awaited<ReturnType<typeof ensureState>>;
let contract: ReturnType<typeof approveContract>;
const config = JSON.stringify({
  connections: [{ id: "test:legacy", apiKeyEnv: "RALPH_FIXTURE_KEY" }],
  routePolicies: {
    worker: {
      hardPin: { connectionId: "test:legacy", modelId: "fixture-model" },
    },
  },
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ralph-migration-"));
  await git(root, ["init"]);
  paths = await ensureState(root);
  await writeFile(paths.config, config);
  contract = approveContract(
    validateContract(
      {
        taskType: "backend_core",
        goal: "Preserve the verified artifact",
        include: ["output.txt"],
        acceptanceCriteria: ["The artifact is present"],
        verifierCommands: ["git diff --check"],
      },
      root,
    ),
  );
  await saveContract(root, contract);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function record(runId: string, status: string) {
  const folder = join(paths.runs, runId);
  await mkdir(folder, { recursive: true });
  const state = JSON.stringify({
    contractId: contract.id,
    status,
    lastCheckpoint: "retained-checkpoint",
  });
  await writeFile(join(folder, "state.json"), state);
  await writeFile(join(folder, "evidence.json"), '{"tests":"passed"}');
  return state;
}

it("previews, backs up, and repeats migration while preserving original legacy state", async () => {
  const finished = await record("old-finished", "pass");
  const interrupted = await record("old-interrupted", "interrupted_partial");
  const preview = await migrateGraphState(root);
  expect(preview).toMatchObject({ dryRun: true, sourceDeleted: false });
  expect(preview.runs).toHaveLength(2);
  expect(preview.runs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        runId: "old-finished",
        action: "read_only_history",
      }),
      expect.objectContaining({
        runId: "old-interrupted",
        action: "new_plan_required",
        lastCheckpoint: "retained-checkpoint",
      }),
    ]),
  );
  const folder = join(paths.root, "migration", "v0.3", preview.id);
  await expect(access(folder)).rejects.toMatchObject({ code: "ENOENT" });
  const written = await migrateGraphState(root, false);
  expect(written).toEqual({ ...preview, dryRun: false });
  expect(await migrateGraphState(root, false)).toEqual(written);
  expect(await readFile(join(folder, "config-v1.json"), "utf8")).toBe(config);
  expect(
    JSON.parse(
      await readFile(join(folder, "contracts", contract.id + ".json"), "utf8"),
    ),
  ).toEqual(contract);
  for (const [id, state] of [
    ["old-finished", finished],
    ["old-interrupted", interrupted],
  ]) {
    expect(await readFile(join(folder, "runs", id, "state.json"), "utf8")).toBe(
      state,
    );
    expect(
      await readFile(join(folder, "runs", id, "evidence.json"), "utf8"),
    ).toBe('{"tests":"passed"}');
    expect(await readFile(join(paths.runs, id, "state.json"), "utf8")).toBe(
      state,
    );
  }
  expect(await readFile(paths.config, "utf8")).toBe(config);
});

it("keeps the legacy origin but requires fresh approval and rejects a running legacy session", async () => {
  await record("old-paused", "interrupted_partial");
  await record("old-active", "running");
  const input = await legacyPlanInput(root, "old-paused");
  expect(input.originRunId).toBe("old-paused");
  expect(input.contract.acceptanceCriteria).toEqual(
    contract.acceptanceCriteria,
  );
  expect(input.request).toContain("Revalidate all acceptance criteria");
  expect(input.contract).not.toHaveProperty("approvedHash");
  expect(input.contract).not.toHaveProperty("approvedAt");
  await expect(legacyPlanInput(root, "old-active")).rejects.toMatchObject({
    code: "migration_required",
  });
});
