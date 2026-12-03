import { mkdir, open, readFile, readdir, link, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { safeId, digest } from "../graph/schema.js";
import type { PauseSource } from "../graph/schema.js";
import { RalphError, redact } from "../util.js";
import type { RunStore } from "../storage/run-store.js";
export const FINAL_CONFIRMATION = "T3 final confirmation required";
export interface RunCommand {
  commandId: string;
  expectedRevision: number;
  type:
    | "stop"
    | "pause"
    | "cancel"
    | "approve_final"
    | "note"
    | "resume"
    | "steer"
    | "discard";
  nodeId?: string;
  instruction?: string;
  note?: string;
  source?: PauseSource;
}
export async function submitCommand(
  store: RunStore,
  command: RunCommand,
): Promise<{ created: boolean }> {
  safeId(command.commandId);
  if (
    ![
      "stop",
      "pause",
      "cancel",
      "approve_final",
      "note",
      "resume",
      "steer",
      "discard",
    ].includes(command.type) ||
    !Number.isInteger(command.expectedRevision) ||
    command.expectedRevision < 1 ||
    (command.source !== undefined &&
      (command.type !== "pause" || !["dashboard", "chat", "cli"].includes(command.source))) ||
    (command.note !== undefined && typeof command.note !== "string") ||
    (command.type === "steer"
      ? typeof command.nodeId !== "string" ||
        typeof command.instruction !== "string" ||
        !command.instruction.trim() ||
        command.instruction.length > 4000
      : command.nodeId !== undefined || command.instruction !== undefined) ||
    Object.keys(command).some(
      (key) =>
        ![
          "commandId",
          "expectedRevision",
          "type",
          "note",
          "nodeId",
          "instruction",
          "source",
        ].includes(key),
    )
  )
    throw new RalphError("Invalid command", "invalid_command", 4);
  if (command.type === "steer") {
    safeId(command.nodeId!);
    command = { ...command, instruction: redact(command.instruction!.trim()) };
  }
  const dir = join(store.directory, "commands"),
    path = join(dir, `${command.commandId}.json`);
  const existing = async () => {
    try {
      const saved = JSON.parse(await readFile(path, "utf8"));
      if (digest(saved) !== digest(command))
        throw new RalphError(
          "Command ID reused with different payload",
          "command_conflict",
          4,
        );
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw e;
    }
  };
  if (await existing()) return { created: false };
  const state = await store.state();
  if (state.revision !== command.expectedRevision)
    throw new RalphError("Graph revision changed", "revision_conflict", 4);
  if (command.type === "pause" && state.status !== "running")
    throw new RalphError("Only a running session can be paused", "run_conflict", 4);
  if (command.type === "resume" && !["paused", "failed", "awaiting_input"].includes(state.status))
    throw new RalphError("This session cannot be resumed", "run_conflict", 4);
  if (command.type === "steer" || command.type === "discard") {
    if (state.status !== "running")
      throw new RalphError(
        "This action requires an active run",
        "run_conflict",
        4,
      );
    const graph = await store.graph();
    if (
      !graph.nodes.some(
        (node) =>
          node.kind === "worker" &&
          (command.type === "discard" || node.nodeId === command.nodeId),
      )
    )
      throw new RalphError(
        "This action requires a worker in the current graph",
        "run_conflict",
        4,
      );
  }
  try {
    await mkdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const temporary = join(dir, `${command.commandId}.${randomUUID()}.tmp`);
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(command));
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    await link(temporary, path);
    return { created: true };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    await existing();
    return { created: false };
  } finally {
    await unlink(temporary);
  }
}

export async function pendingCommands(
  store: RunStore,
  state?: Awaited<ReturnType<RunStore["state"]>>,
): Promise<RunCommand[]> {
  state ??= await store.state();
  let files: string[];
  try {
    files = await readdir(join(store.directory, "commands"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const result: RunCommand[] = [];
  for (const file of files.filter((x) => x.endsWith(".json")).sort()) {
    const c: RunCommand = JSON.parse(
      await readFile(join(store.directory, "commands", file), "utf8"),
    );
    if (!Object.hasOwn(state.commands, c.commandId)) result.push(c);
  }
  return result;
}
