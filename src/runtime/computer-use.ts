import { randomUUID } from "node:crypto";
import { link, readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { digest, safeId, type NodeSpec } from "../graph/schema.js";
import { durableWrite } from "../storage/journal.js";
import type { RunStore } from "../storage/run-store.js";
import { RalphError, redact } from "../util.js";

export interface ComputerUseNeed {
  reason: string;
  progress: string;
}

interface ComputerUseRequest extends ComputerUseNeed {
  id: string;
  nodeId: string;
  generation: number;
  userRequest: string;
  goal: string;
}

type Checkpoint = ComputerUseRequest & { active: boolean };
type HostResult =
  | { status: "completed"; summary: string; modelId?: string }
  | { status: "unavailable"; reason: string };

async function readOptional<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function directory(store: RunStore) {
  return join(store.directory, "computer-use");
}

function checkpointPath(store: RunStore, node: Pick<NodeSpec, "nodeId" | "generation">) {
  return join(directory(store), `node-${safeId(node.nodeId)}-${node.generation}.json`);
}

function resultPath(store: RunStore, id: string) {
  return join(directory(store), `result-${safeId(id)}.json`);
}

export async function pendingComputerUse(store: RunStore): Promise<ComputerUseRequest[]> {
  const state = await store.state();
  if (state.status !== "running") return [];
  const files = await readdir(directory(store)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const pending: ComputerUseRequest[] = [];
  for (const name of files.filter((name) => /^node-.+\.json$/.test(name))) {
    const checkpoint = await readOptional<Checkpoint>(join(directory(store), name));
    if (!checkpoint?.active) continue;
    const node = state.nodes[checkpoint.nodeId];
    if (node?.status !== "running" || node.generation !== checkpoint.generation) continue;
    if (await readOptional<HostResult>(resultPath(store, checkpoint.id))) continue;
    const { active: _active, ...request } = checkpoint;
    pending.push(request);
  }
  return pending;
}

function nonBlank(value: unknown, max: number): value is string {
  return typeof value === "string" && Boolean(value.trim()) && value.length <= max;
}

export async function submitComputerUse(
  store: RunStore,
  id: string,
  input: unknown,
): Promise<void> {
  const path = resultPath(store, id);
  const body = input as Partial<Record<"status" | "summary" | "reason" | "modelId", unknown>> | null;
  let result: HostResult;
  if (body?.status === "completed" && nonBlank(body.summary, 24_000) &&
    (body.modelId === undefined || nonBlank(body.modelId, 128))) {
    result = {
      status: "completed",
      summary: redact(body.summary.trim()),
      ...(body.modelId ? { modelId: redact(body.modelId.trim()) } : {}),
    };
  } else if (body?.status === "unavailable" && nonBlank(body.reason, 2_000)) {
    result = { status: "unavailable", reason: redact(body.reason.trim()) };
  } else {
    throw new RalphError("Invalid Computer Use result", "invalid_argument", 2);
  }
  const previous = await readOptional<HostResult>(path);
  if (previous && digest(previous) === digest(result)) return;
  if (previous || !(await pendingComputerUse(store)).some((request) => request.id === id))
    throw new RalphError("Computer Use request is no longer pending", "revision_conflict", 4);
  const temporary = join(directory(store), `${randomUUID()}.tmp`);
  await durableWrite(temporary, JSON.stringify(result));
  try {
    await link(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (digest(await readOptional<HostResult>(path)) !== digest(result))
      throw new RalphError("Computer Use result was already submitted", "revision_conflict", 4);
  } finally {
    await unlink(temporary);
  }
}

export function readComputerUseCheckpoint(store: RunStore, node: NodeSpec) {
  return readOptional<Checkpoint>(checkpointPath(store, node));
}

export async function continueWithComputerUse(options: {
  store: RunStore;
  node: NodeSpec;
  revision: number;
  userRequest: string;
  hostAvailable: boolean;
  signal: AbortSignal;
  need: ComputerUseNeed;
}): Promise<string> {
  const { store, node, revision, signal, hostAvailable, need } = options;
  const path = checkpointPath(store, node);
  const previous = await readComputerUseCheckpoint(store, node);
  const priorResult = previous && await readOptional<HostResult>(resultPath(store, previous.id));
  let result: HostResult | undefined = priorResult?.status === "completed" ? priorResult : undefined;
  if (!result) {
    signal.throwIfAborted();
    // A resumed supervisor issues a new ID. Replies for an older turn cannot be
    // mistaken for answers from the newly connected host.
    const request: Checkpoint = {
      id: randomUUID(),
      nodeId: node.nodeId,
      generation: node.generation,
      userRequest: redact(options.userRequest),
      goal: redact(node.goal),
      reason: redact(need.reason),
      progress: redact(need.progress),
      active: hostAvailable,
    };
    await durableWrite(path, JSON.stringify(request));
    if (!hostAvailable)
      throw new RalphError(
        `Computer Use 연결이 필요합니다. ${request.reason}`,
        "computer_use_unavailable",
        10,
      );
    try {
      const artifactId = await store.putArtifact({ capability: "computer_use", reason: request.reason });
      await store.append({
        type: "evidence.saved",
        payload: { nodeId: node.nodeId, artifactId, summary: "Codex 앱에 화면 확인을 요청했습니다." },
      }, revision);
      while (!result) {
        signal.throwIfAborted();
        result = await readOptional<HostResult>(resultPath(store, request.id));
        if (!result) await delay(250, undefined, { signal });
      }
    } finally {
      await durableWrite(path, JSON.stringify({ ...request, active: false }));
    }
  }
  if (result.status === "unavailable")
    throw new RalphError(
      `Computer Use를 사용할 수 없습니다. ${result.reason}`,
      "computer_use_unavailable",
      10,
    );
  signal.throwIfAborted();
  await store.append({
    type: "route.selected",
    payload: {
      nodeId: node.nodeId,
      connectionId: "codex:desktop",
      modelId: result.modelId ?? "Codex",
      reason: "Codex 앱의 Computer Use로 화면을 확인했습니다.",
    },
  }, revision);
  return result.summary;
}
