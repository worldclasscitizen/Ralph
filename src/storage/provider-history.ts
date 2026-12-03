import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { EventEnvelope } from "../graph/schema.js";
import { createAdapter } from "../providers/index.js";
import type { ProjectConfig } from "../types.js";
import { durableWrite } from "./journal.js";
import type { ProviderDeletion } from "../dashboard/session-deletion-result.js";

export interface ProviderAttempt {
  attemptId: string;
  connectionId: string;
  adapter: string;
  workspace: string;
  transient: boolean;
  complete?: boolean;
  ids: string[];
}

export function providerHistoryWriter(directory: string) {
  return (attempt: ProviderAttempt) => durableWrite(
    join(directory, "provider-history", `${attempt.attemptId}.json`),
    JSON.stringify(attempt),
  );
}

/** Only the provider IDs emitted by this run are eligible for removal. */
export async function deleteProviderHistory(
  root: string,
  directory: string,
  events: EventEnvelope[],
  savedConfig?: ProjectConfig,
  config?: ProjectConfig,
): Promise<ProviderDeletion[]> {
  const groups = new Map<string, string[]>();
  for (const event of events) {
    if (event.type !== "invocation.started") continue;
    const { connectionId, attemptId } = event.payload;
    const attempts = groups.get(connectionId) ?? [];
    attempts.push(attemptId);
    groups.set(connectionId, attempts);
  }
  return Promise.all([...groups].map(async ([connectionId, attemptIds]) => {
    const saved = savedConfig?.connections.find((connection) => connection.id === connectionId);
    const current = config?.connections.find((connection) => connection.id === connectionId);
    const records = await Promise.all(attemptIds.map(async (id): Promise<ProviderAttempt | undefined> => {
      if (!/^[a-f0-9-]{36}$/i.test(id)) return undefined;
      try {
        const record = JSON.parse(await readFile(join(directory, "provider-history", `${id}.json`), "utf8")) as ProviderAttempt;
        if (record.attemptId === id && record.connectionId === connectionId &&
          typeof record.workspace === "string" && Array.isArray(record.ids)) return record;
      } catch (error) {
        // Older versions did not save provider history IDs.
      }
      return undefined;
    }));
    const adapter = records.find((record) => record)?.adapter ?? saved?.adapter ?? current?.adapter;
    const result = (status: ProviderDeletion["status"]): ProviderDeletion => ({ connectionId, adapter, status });
    if (records.every((record) => record?.transient)) return result("transient");
    if (!adapter || !["codex-builtin", "gemini-cli-builtin", "openai-api"].includes(adapter))
      return result(adapter ? "provider_required" : "unverified");

    const connection = current ?? saved;
    if (!connection || connection.adapter !== adapter ||
      (adapter === "openai-api" && (!current || !saved || current.baseUrl !== saved.baseUrl)))
      return result("unverified");
    const providerConfig = config ?? savedConfig;
    if (!providerConfig) return result("unverified");
    const client = createAdapter(connection, providerConfig);
    if (!client.deleteHistory) return result("unverified");
    const workspaces = new Map<string, Set<string>>();
    let complete = true;
    for (const record of records) {
      if (record?.transient) continue;
      if (record?.adapter !== adapter || !record.ids.length) {
        complete = false;
        continue;
      }
      if (adapter === "openai-api" && !record.complete) complete = false;
      const fromWorkspaceDir = relative(join(directory, "workspaces"), record.workspace);
      if (record.workspace !== root &&
        (!isAbsolute(record.workspace) || !fromWorkspaceDir || fromWorkspaceDir === ".." || fromWorkspaceDir.startsWith(`..${sep}`) ||
          isAbsolute(fromWorkspaceDir))) {
        complete = false;
        continue;
      }
      // Codex thread IDs and Responses API IDs are independent of worktree paths.
      const workspace = adapter === "gemini-cli-builtin" ? record.workspace : root;
      const ids = workspaces.get(workspace) ?? new Set<string>();
      for (const id of record.ids) if (typeof id === "string") ids.add(id);
      workspaces.set(workspace, ids);
    }
    for (const [workspace, ids] of workspaces) {
      const deleted = await client.deleteHistory([...ids], workspace).catch(() => false);
      complete = deleted && complete;
    }
    return result(complete && workspaces.size ? "deleted" : "unverified");
  }));
}
