import { open, readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { statePaths, loadConfig } from "../state.js";
import { replay, RunStore } from "../storage/run-store.js";
import { deleteSession } from "../storage/session-deletion.js";
import { collectRoutingHistory } from "../gateway/history.js";
import { wilsonLower } from "../gateway/metrics.js";
import { aggregateUsage } from "../gateway/metrics.js";
import { sessionCost } from "../gateway/session-cost.js";
import { submitCommand, type RunCommand } from "../runtime/commands.js";
import { RalphError, sleep } from "../util.js";
import { createAdapter } from "../providers/index.js";
import { providerAllowsModel } from "../providers/models.js";
import { probeProvider } from "../gateway/capabilities.js";
import { catalogVersionLabel, loadCatalog } from "../catalog.js";
import { readExplanationItems, type DashboardExplanations } from "./explanations.js";
import type { PlaybookId, PlaybookUsage } from "../playbooks.js";
import { readPlan, readQuestion, runDecision } from "./decisions.js";
import { runReview } from "./run-review.js";
import { submitResponse } from "../interaction/responses.js";
import { gitHead, gitStatus } from "../git.js";
export const controlToken = randomUUID();
const launching = new Set<string>();

async function launchDecision(root: string, store: RunStore, command: string, args: string[]) {
  const log = await open(join(store.directory, "runner.log"), "a", 0o600);
  try {
    const child = spawn(process.execPath, [
      fileURLToPath(new URL("../cli.js", import.meta.url)), command, "--project", root, store.runId, ...args,
    ], { detached: true, stdio: ["ignore", log.fd, log.fd], windowsHide: true });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
    return child;
  } finally {
    await log.close();
  }
}
function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(value));
}
async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64_000)
      throw new RalphError("Request too large", "invalid_request", 4);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function listGraphRuns(projectRoot: string) {
  const paths = await statePaths(projectRoot);
  const names = await readdir(paths.runs).catch(() => []);
  const rows = [];
  for (const name of names) {
    try {
      const store = new RunStore(paths.root, name);
      const plan = await readPlan(store);
      const state = await store.state();
      let goal = plan?.contract.goal;
      if (!plan && state.seq) {
        const question = await readQuestion(store);
        if (question || ["planning", "awaiting_input"].includes(state.status)) {
          const context = JSON.parse(await readFile(join(store.directory, "context.json"), "utf8")) as { request?: string };
          goal = context.request;
        }
      }
      if (!goal) {
        const old = await readFile(join(paths.runs, name, "state.json"), "utf8").then((value) => JSON.parse(value)).catch(() => undefined);
        if (old)
          rows.push({ ...old, runId: old.id, goal: old.taskType, legacy: true, projectRoot, projectName: basename(projectRoot) });
        continue;
      }
      rows.push({
        ...state,
        goal,
        mode: plan?.mode,
        legacy: false,
        projectRoot,
        projectName: basename(projectRoot),
      });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      // A draft or a session being removed may temporarily have no displayable state.
    }
  }
  return rows.sort(newestRunFirst);
}

function newestRunFirst(a: { startedAt?: string; updatedAt?: string }, b: typeof a) {
  return (b.startedAt ?? b.updatedAt ?? "").localeCompare(
    a.startedAt ?? a.updatedAt ?? "",
  );
}

export async function handleGraphApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  root: string,
  explanations: DashboardExplanations,
  allRunProjects?: string[],
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/v2/")) return false;
  try {
    const expected = `http://${req.headers.host}`;
    if (req.headers.origin && req.headers.origin !== expected) {
      json(res, 403, { error: "Origin not allowed" });
      return true;
    }
    if (url.pathname === "/api/v2/session") {
      json(res, 200, { controlToken });
      return true;
    }
    if (req.method !== "GET" && req.headers["x-ralph-token"] !== controlToken) {
      json(res, 403, { error: "Control token required" });
      return true;
    }
    if (url.pathname === "/api/v2/runs") {
      const projects = allRunProjects ?? [root];
      const projectRuns = await Promise.all(
        projects.map(async (project) => {
          try {
            return await listGraphRuns(project);
          } catch (error) {
            // A registered repository may have been moved or deleted.
            const code = (error as NodeJS.ErrnoException).code;
            if (project !== root && (code === "git_path_failed" || code === "ENOENT")) return [];
            throw error;
          }
        }),
      );
      const runs = projectRuns.flat().sort(newestRunFirst);
      const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
      const limit = Math.min(
        100,
        Math.max(1, Number(url.searchParams.get("limit")) || 30),
      );
      json(res, 200, {
        runs: url.searchParams.get("view") === "sidebar"
          ? runs
          : runs.slice(offset, offset + limit),
        total: runs.length,
        projectName: basename(root),
        projectRoot: root,
      });
      return true;
    }
    const paths = await statePaths(root);
    if (url.pathname === "/api/v2/providers") {
      const [config, catalog] = await Promise.all([
        loadConfig(root),
        loadCatalog(),
      ]);
      const now = Date.now();
      const routes = [
        ...Object.values(config.routes).flat(),
        ...Object.values(config.routePolicies ?? {}).flatMap(
          (policy) => policy?.candidates ?? [],
        ),
      ];
      json(
        res,
        200,
        await Promise.all(
          config.connections.map(async (connection) => {
            const adapter = createAdapter(connection, config);
            const liveModels =
              connection.adapter === "antigravity-builtin" && connection.enabled
                ? adapter.listModels().catch(() => [])
                : [];
            const byModel = new Map(
              routes
                .filter(
                  (route) =>
                    route.connectionId === connection.id &&
                    providerAllowsModel(connection.adapter, route.modelId),
                )
                .map((route) => [route.modelId, route]),
            );
            const catalogModels = new Map(
              catalog.models
                .filter(
                  (model) =>
                    model.adapter === connection.adapter &&
                    Date.parse(model.expiresAt) >= now &&
                    providerAllowsModel(connection.adapter, model.modelId),
                )
                .map((model) => [model.modelId, model]),
            );
            const models = [
              ...Array.from(
                catalogModels.values(),
                ({ modelId, displayName }) => ({
                  modelId,
                  displayName,
                  inRoute: connection.enabled && byModel.has(modelId),
                  manual: false,
                }),
              ),
              ...Array.from(byModel.values())
                .filter(
                  (route) =>
                    route.source === "override" && !catalogModels.has(route.modelId),
                )
                .map(({ modelId, displayName }) => ({
                  modelId,
                  displayName,
                  inRoute: connection.enabled,
                  manual: true,
                })),
              ...(await liveModels)
                .filter(({ modelId }) => !catalogModels.has(modelId) && !byModel.has(modelId))
                .map(({ modelId, displayName }) => ({
                  modelId,
                  displayName: displayName ?? modelId,
                  inRoute: false,
                  manual: false,
                  offered: true,
                })),
            ];
            return {
              id: connection.id,
              provider: connection.provider,
              mode: connection.mode,
              enabled: connection.enabled,
              catalogVersion: catalog.version,
              catalogVersionLabel: catalogVersionLabel(catalog),
              routingCatalogVersion: config.catalogVersion,
              models,
              routableModels: models.filter((model) => model.inRoute).length,
              ...(await probeProvider(connection, adapter)),
            };
          }),
        ),
      );
      return true;
    }
    if (url.pathname === "/api/v2/metrics") {
      const events = [];
      for (const run of await listGraphRuns(root))
        if (!run.legacy)
          events.push(
            ...(await new RunStore(paths.root, run.runId).readAfter()),
          );
      const measurements = await collectRoutingHistory(root);
      json(
        res,
        200,
        aggregateUsage(events).map((row) => ({
          ...row,
          quality: measurements
            .filter(
              (m) =>
                m.connectionId === row.connectionId &&
                m.modelId === row.modelId,
            )
            .map((m) => ({
              ...m,
              lowerBound: wilsonLower(m.qualifiedSuccesses, m.attempts),
              dataStatus: m.attempts >= 20 ? "comparable" : "insufficient_data",
            })),
        })),
      );
      return true;
    }
    const parts = url.pathname.split("/");
    if (parts[3] !== "runs" || !parts[4]) {
      json(res, 404, { error: "Not found" });
      return true;
    }
    const store = new RunStore(paths.root, parts[4]);
    const reviewRequest = parts.length === 6 && parts[5] === "review";
    if (reviewRequest && (req.method !== "GET" || req.headers["x-ralph-token"] !== controlToken)) {
      json(res, req.method === "GET" ? 403 : 405, { error: req.method === "GET" ? "Control token required" : "Method not allowed" });
      return true;
    }
    if (parts.length === 5 && req.method === "DELETE") {
      const result = await deleteSession(root, store.runId);
      explanations.forget(root, store.runId);
      json(res, 200, result);
      return true;
    }
    const revision = Number(url.searchParams.get("revision"));
    let rows = await store.readAfter();
    if (revision) {
      if (
        !rows.some(
          (e) =>
            e.type === "graph.revised" && e.payload.graph.revision === revision,
        )
      ) {
        json(res, 404, { error: "Revision not found" });
        return true;
      }
      const end = rows.findIndex(
        (e) =>
          e.type === "graph.revised" && e.payload.graph.revision > revision,
      );
      if (end >= 0) rows = rows.slice(0, end);
    }
    const state = revision ? replay(store.runId, rows) : await store.project(rows);

    if (state.seq === 0) {
      json(res, 404, { error: "Run not found" });
      return true;
    }
    if (parts.length === 5) {
      json(res, 200, { ...state, sessionCost: sessionCost(rows) });
      return true;
    }
    if (reviewRequest) {
      const nodeId = url.searchParams.get("node") ?? undefined;
      if (nodeId && !Object.hasOwn(state.nodes, nodeId)) {
        json(res, 404, { error: "Node not found" });
        return true;
      }
      json(res, 200, await runReview(root, store, rows, state, await readPlan(store), nodeId, Boolean(revision)));
      return true;
    }
    if (parts[5] === "cost") {
      json(res, 200, sessionCost(rows));
      return true;
    }
    if (parts[5] === "decision" && parts.length === 6) {
      if (req.method === "GET") {
        json(res, 200, await runDecision(store, state, url.searchParams.get("changes") === "1"));
        return true;
      }
      if (req.method === "POST") {
        const body = await readBody(req) as { kind?: string; token?: string; questionId?: string; answers?: Record<string, string> } | null;
        if (body?.kind === "question" && typeof body.questionId === "string" && body.answers) {
          try {
            await submitResponse(root, store.runId, body.questionId, body.answers);
          } catch (error) {
            // A subsequent clarification is a successful transition to a new decision.
            if (!(error instanceof Error && "question" in error)) throw error;
          }
          json(res, 200, await runDecision(store, await store.state()));
          return true;
        }
        const decision = await runDecision(store, await store.state());
        if (!decision || decision.kind === "question" || body?.kind !== decision.kind || body.token !== decision.token)
          throw new RalphError("The confirmation changed. Review the latest request.", "decision_conflict", 4);
        const launchKey = store.directory;
        if (launching.has(launchKey))
          throw new RalphError("This session is already starting", "run_conflict", 4);
        launching.add(launchKey);
        try {
          const until = Date.now() + 1500;
          while (await store.liveOwner()) {
            if (Date.now() >= until)
              throw new RalphError("Wait for the current execution to stop", "run_conflict", 4);
            await sleep(30);
          }
          const latest = await store.state();
          const current = await runDecision(store, latest);
          if (!current || current.kind !== decision.kind || current.token !== decision.token)
            throw new RalphError("The confirmation changed. Review the latest request.", "decision_conflict", 4);
          if (decision.kind === "plan") {
            const plan = await readPlan(store);
            if (!plan || await gitHead(root) !== plan.baseHead)
              throw new RalphError("The project changed after planning. Prepare a new plan.", "approval_required", 10);
            if ((await gitStatus(root)).trim())
              throw new RalphError("Save or commit the existing changes before starting.", "dirty_worktree", 4);
          } else {
            await submitCommand(store, {
              commandId: `final-${decision.token}`, expectedRevision: latest.revision, type: "approve_final",
            });
          }
          const child = await launchDecision(root, store,
            decision.kind === "plan" ? "__graph-approve" : "__graph-resume",
            decision.kind === "plan" ? ["--expected", decision.token] : []);
          const deadline = Date.now() + 10000;
          while (Date.now() < deadline && (await store.state()).seq <= latest.seq &&
              child.exitCode === null && child.signalCode === null) await sleep(30);
          if ((await store.state()).seq <= latest.seq)
            throw new RalphError("The runner did not start. Check the session and try again.", "run_conflict", 4);
          json(res, 202, { accepted: true });
        } finally {
          launching.delete(launchKey);
        }
        return true;
      }
    }
    if (parts[5] === "graph") {
      const revision = Number(url.searchParams.get("revision"));
      if (revision) {
        const event = (await store.readAfter()).find(
          (e) =>
            e.type === "graph.revised" && e.payload.graph.revision === revision,
        );
        json(
          res,
          event ? 200 : 404,
          event?.type === "graph.revised"
            ? event.payload.graph
            : { error: "Revision not found" },
        );
      } else json(res, 200, Object.keys(state.nodes).length ? await store.graph() : {
        schemaVersion: 1, revision: state.revision, runId: store.runId, reason: "initial", nodes: [], edges: [],
      });
      return true;
    }
    if (parts[5] === "nodes") {
      const nodeId = parts[6]!;
      const events = rows.filter((e) => "nodeId" in e.payload && e.payload.nodeId === nodeId);
      const playbooks = new Map<PlaybookId, PlaybookUsage>();
      const attempts = new Set<string>();
      for (const event of events) {
        if (event.type !== "invocation.started" || !event.payload.playbook || attempts.has(event.payload.attemptId)) continue;
        attempts.add(event.payload.attemptId);
        const { id, phase } = event.payload.playbook;
        const usage: PlaybookUsage = playbooks.get(id) ?? { id, total: 0, phases: {} };
        usage.total++;
        usage.phases[phase] = (usage.phases[phase] ?? 0) + 1;
        playbooks.set(id, usage);
      }
      json(res, 200, {
        ...state.nodes[nodeId],
        events,
        playbookUsage: [...playbooks.values()],
      });
      return true;
    }
    if (parts[5] === "artifacts") {
      json(res, 200, await store.artifact(parts[6]!));
      return true;
    }
    if (parts[5] === "events") {
      let after = Number(
        req.headers["last-event-id"] ?? url.searchParams.get("after") ?? 0,
      );
      if (!Number.isSafeInteger(after) || after < 0) {
        json(res, 400, { error: "Invalid event cursor" });
        return true;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      let closed = false;
      let busy = false;
      const push = async () => {
        if (closed || busy) return;
        busy = true;
        try {
          for (const event of await store.readAfter(after)) {
            if (closed) break;
            after = event.seq;
            if (
              !res.write(
                `id: ${event.seq}\nevent: ralph\ndata: ${JSON.stringify(event)}\n\n`,
              )
            ) {
              res.end();
              closed = true;
              break;
            }
          }
        } catch {
          res.end();
          closed = true;
        } finally {
          busy = false;
        }
      };
      await push();
      const timer = setInterval(() => void push(), 300);
      req.on("close", () => {
        closed = true;
        clearInterval(timer);
      });
      return true;
    }
    if (parts[5] === "explanations" && parts.length === 6 && req.method === "POST") {
      const items = readExplanationItems(await readBody(req));
      json(res, 200, await explanations.request(root, items, store.runId));
      return true;
    }
    if (parts[5] === "commands" && req.method === "POST") {
      const command = await readBody(req) as RunCommand;
      if (command.type === "resume") {
        const until = Date.now() + 1_500;
        for (;;) {
          const owner = await store.liveOwner();
          if (!owner) break;
          if (owner !== store.runId || Date.now() >= until || state.status === "running")
            throw new RalphError("Wait for the current execution to stop before resuming", "run_conflict", 4);
          // The paused status may arrive just before the supervisor releases its lock.
          await sleep(30);
        }
      }
      const submitted = await submitCommand(store, command);
      if (command.type === "resume" && submitted.created) {
        const child = spawn(
          process.execPath,
          [
            fileURLToPath(new URL("../cli.js", import.meta.url)),
            "__graph-resume",
            "--project",
            root,
            store.runId,
          ],
          { detached: true, stdio: "ignore", windowsHide: true },
        );
        child.unref();
      }
      json(res, 202, { accepted: true, commandId: command.commandId });
      return true;
    }
    json(res, 404, { error: "Not found" });
    return true;
  } catch (e) {
    json(
      res,
      e instanceof RalphError && e.code === "run_not_found" ? 404 :
        e instanceof RalphError && e.code.includes("conflict") ? 409 : 400,
      { error: e instanceof Error ? e.message : String(e) },
    );
    return true;
  }
}
