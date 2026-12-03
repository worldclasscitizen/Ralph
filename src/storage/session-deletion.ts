import { lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { deleteRun, loadConfig, statePaths } from "../state.js";
import { WorkspaceManager } from "../workspace/manager.js";
import { RalphError } from "../util.js";
import { RunStore } from "./run-store.js";
import { deleteProviderHistory } from "./provider-history.js";
import type { ExecutionPlan } from "../interaction/approval.js";
import type { SessionDeletion } from "../dashboard/session-deletion-result.js";

export async function deleteSession(projectRoot: string, runId: string): Promise<SessionDeletion> {
  const paths = await statePaths(projectRoot);
  const store = new RunStore(paths.root, runId);
  const release = await store.claimDeletion();
  try {
    const info = await lstat(store.directory);
    if (!info.isDirectory())
      throw new RalphError("Run not found", "run_not_found", 2);
    const plan = await readFile(join(store.directory, "plan.json"), "utf8")
      .then((data) => JSON.parse(data) as ExecutionPlan, (error) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
    if (!plan) {
      const old = JSON.parse(await readFile(join(store.directory, "state.json"), "utf8"));
      if (old.id !== runId) throw new RalphError("Run not found", "run_not_found", 2);
      await deleteRun(projectRoot, runId);
      return { local: "deleted", providers: [{ connectionId: "legacy", status: "unverified" }] };
    }
    if (plan.runId !== runId || plan.projectRoot !== projectRoot)
      throw new RalphError("Run identity mismatch", "run_conflict", 4);
    const events = await store.readAfter();
    const state = await store.project(events);
    if (["planning", "running", "stopping"].includes(state.status))
      throw new RalphError("Pause the session and wait for it to stop before deleting it", "run_conflict", 4);
    const config = await loadConfig(projectRoot).catch(() => undefined);
    const providers = await deleteProviderHistory(projectRoot, store.directory, events, plan.config, config);
    await new WorkspaceManager(projectRoot, store, plan.baseHead).discard();
    await rm(join(paths.sessions, runId), { recursive: true, force: true });
    await rm(store.directory, { recursive: true });
    return { local: "deleted", providers };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new RalphError("Run not found", "run_not_found", 2);
    throw error;
  } finally {
    await release();
  }
}
