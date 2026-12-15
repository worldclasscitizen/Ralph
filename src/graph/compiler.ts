import { checkAgreements } from "./agreements.js";
import { isAbsolute } from "node:path";
import { RalphError } from "../util.js";
import { BASELINE_NODE, CONVENTION_NODE } from "../playbooks.js";
import {
  validateGraph,
  validateGraphProposal,
  type GraphRevision,
  type NodeSpec,
  type RunBudget,
} from "./schema.js";

export interface GraphEnvelope {
  readPaths: string[];
  writePaths: string[];
  exclude: string[];
  verifierIds: string[];
  budget: RunBudget;
  capabilities?: string[];
  minWorkers?: number;
}
export function normalizePattern(path: string): string {
  const p = path.replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    !p ||
    isAbsolute(p) ||
    /^[A-Za-z]:/.test(p) ||
    p
      .split("/")
      .some(
        (x) => x === ".." || x.toLowerCase() === ".git" || x.includes(":"),
      ) ||
    /[\0\r\n]/.test(p)
  )
    throw new RalphError(
      `Unsafe workspace path: ${path}`,
      "scope_violation",
      4,
    );
  return p;
}
export function matches(path: string, pattern: string): boolean {
  const p = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
  const regex = p
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("**", "\0")
    .replaceAll("*", "[^/]*")
    .replaceAll("\0", ".*");
  return new RegExp(
    "^" + regex + "$",
    process.platform === "win32" ? "i" : "",
  ).test(path.replaceAll("\\", "/"));
}
export function covered(path: string, allowed: string[]): boolean {
  return allowed.some(
    (p) =>
      p === "**" ||
      p === path ||
      (!path.includes("*") && matches(path, p)) ||
      (p.endsWith("/**") && path.startsWith(p.slice(0, -2))),
  );
}
export function overlap(a: string, b: string): boolean {
  if (process.platform === "win32") {
    a = a.toLowerCase();
    b = b.toLowerCase();
  }
  if (a === b || a === "**" || b === "**") return true;
  const prefix = (x: string) => x.split("*")[0]!;
  return (
    prefix(a).startsWith(prefix(b)) ||
    prefix(b).startsWith(prefix(a)) ||
    matches(a, b) ||
    matches(b, a)
  );
}
export function writeConflict(left: NodeSpec, right: NodeSpec): boolean {
  return left.writePaths.some((path) => right.writePaths.some((other) => {
    if (!left.flow || !right.flow || path.includes("*") || other.includes("*"))
      return overlap(path, other);
    const a = normalizePattern(path).toLowerCase();
    const b = normalizePattern(other).toLowerCase();
    return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
  }));
}

export function resourceConflict(left: NodeSpec, right: NodeSpec): boolean {
  return (left.flow?.resources ?? []).some((resource) =>
    right.flow?.resources.some((other) =>
      resource.id === other.id && (resource.access === "write" || other.access === "write")));
}

function verifyFlow(graph: GraphRevision, node: NodeSpec, envelope: GraphEnvelope): void {
  const { flow } = node;
  if (!flow) return;
  const invalid = (reason: string) => new RalphError(`${node.nodeId}: ${reason}`, "invalid_graph", 4);
  const exactPath = (path: string) =>
    normalizePattern(path) === path && path.split("/").every((part) => part && part !== ".") && !path.includes("*");
  if (node.kind !== "worker") throw invalid("File flow and resources are declared on workers");
  if (new Set(flow.outputs).size !== flow.outputs.length ||
      new Set(flow.resources.map((resource) => resource.id)).size !== flow.resources.length ||
      new Set(flow.inputs.map((input) => input.path)).size !== flow.inputs.length)
    throw invalid("Duplicate output, input path, or shared resource");
  for (const path of flow.outputs) {
    if (!exactPath(path) || !covered(path, node.writePaths) || covered(path, envelope.exclude))
      throw invalid(`Output is outside its write scope: ${path}`);
  }
  for (const { from, path } of flow.inputs) {
    const producer = graph.nodes.find((entry) => entry.nodeId === from);
    if (!exactPath(path) || !covered(path, node.readPaths) || from === node.nodeId ||
        !producer?.flow?.outputs.includes(path))
      throw invalid(`Input ${path} must name an in-scope file declared by producer ${from}`);
    const edge = graph.edges.find((entry) => entry.from === from && entry.to === node.nodeId);
    if (edge) edge.kind = "artifact";
    else graph.edges.push({ from, to: node.nodeId, kind: "artifact" });
  }
}
export function topological(graph: GraphRevision): string[] {
  const degree = new Map(graph.nodes.map((n) => [n.nodeId, 0]));
  for (const e of graph.edges) degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
  const ready = graph.nodes
    .filter((n) => degree.get(n.nodeId) === 0)
    .map((n) => n.nodeId);
  const result: string[] = [];
  while (ready.length) {
    const id = ready.shift()!;
    result.push(id);
    for (const e of graph.edges.filter((e) => e.from === id)) {
      degree.set(e.to, degree.get(e.to)! - 1);
      if (degree.get(e.to) === 0) ready.push(e.to);
    }
  }
  if (result.length !== graph.nodes.length)
    throw new RalphError("Graph contains a cycle", "invalid_graph", 4);
  return result;
}
export function descendants(graph: GraphRevision, id: string): Set<string> {
  const found = new Set<string>();
  const visit = (x: string) => {
    for (const e of graph.edges.filter((e) => e.from === x))
      if (!found.has(e.to)) {
        found.add(e.to);
        visit(e.to);
      }
  };
  visit(id);
  return found;
}
export function artifactAncestors(
  graph: GraphRevision,
  nodeId: string,
): Set<string> {
  const found = new Set<string>();
  const visit = (id: string) => {
    for (const e of graph.edges.filter(
      (e) => e.to === id && e.kind === "artifact",
    ))
      if (!found.has(e.from)) {
        found.add(e.from);
        visit(e.from);
      }
  };
  visit(nodeId);
  return found;
}
export function compileGraph(
  input: unknown,
  envelope: GraphEnvelope,
): GraphRevision {
  const graph = structuredClone(validateGraph(input));
  if (
    graph.revision > envelope.budget.maxRevisions ||
    graph.nodes.length > envelope.budget.maxTotalNodes
  )
    throw new RalphError("Graph budget exceeded", "budget_exhausted", 10);
  if (
    graph.reason !== "repair" &&
    graph.nodes.some((n) => n.nodeId === "repair")
  )
    throw new RalphError(
      "Node ID repair is reserved for runtime repair",
      "invalid_graph",
      4,
    );
  const ids = new Set(graph.nodes.map((n) => n.nodeId));
  if (!graph.nodes.length)
    throw new RalphError("Graph is empty", "invalid_graph", 4);
  if (ids.size !== graph.nodes.length)
    throw new RalphError("Duplicate node ID", "invalid_graph", 4);
  if (graph.nodes.length > envelope.budget.maxNodes)
    throw new RalphError("Graph node budget exceeded", "budget_exhausted", 10);
  const edges = new Set<string>();
  for (const e of graph.edges) {
    if (!ids.has(e.from) || !ids.has(e.to))
      throw new RalphError("Unknown dependency", "invalid_graph", 4);
    const key = `${e.from}:${e.to}`;
    if (edges.has(key))
      throw new RalphError("Duplicate dependency", "invalid_graph", 4);
    edges.add(key);
  }
  topological(graph);
  for (const n of graph.nodes) {
    for (const p of n.readPaths)
      if (!covered(normalizePattern(p), envelope.readPaths))
        throw new RalphError(
          `Read outside approval: ${p}`,
          "scope_violation",
          4,
        );
    for (const p of n.writePaths) {
      normalizePattern(p);
      if (!covered(p, envelope.writePaths))
        throw new RalphError(
          `Write outside approval: ${p}`,
          "scope_violation",
          4,
        );
      if (envelope.exclude.some((x) => covered(p, [x])))
        throw new RalphError(`Excluded write: ${p}`, "scope_violation", 4);
    }
    if (n.kind === "read" && n.writePaths.length)
      throw new RalphError("Read nodes cannot write", "scope_violation", 4);
    for (const prerequisite of n.prerequisites ?? []) {
      if (n.kind !== "worker")
        throw new RalphError("Only workers can declare prerequisites", "invalid_graph", 4);
      if (prerequisite.kind === "file" && (
        normalizePattern(prerequisite.path) !== prerequisite.path ||
        prerequisite.path.split("/").some((part) => !part || part === ".") ||
        /[*?]/.test(prerequisite.path) || !covered(prerequisite.path, n.readPaths)
      )) throw new RalphError(`Prerequisite is outside the worker's read scope: ${prerequisite.path}`, "scope_violation", 4);
    }
    if (n.title !== undefined && !n.title.trim())
      throw new RalphError("Node title cannot be blank", "invalid_graph", 4);
    if (n.inputArtifacts.length)
      throw new RalphError(
        "Initial graph artifact references must come from dependency edges",
        "invalid_graph",
        4,
      );
    if (n.verifierIds.some((x) => !envelope.verifierIds.includes(x)))
      throw new RalphError("Unknown verifier", "invalid_graph", 4);
    if (n.kind === "worker" && !n.verifierIds.length)
      throw new RalphError("Worker requires verification", "invalid_graph", 4);
    if (
      n.requiredCapabilities.some(
        (x) => !(envelope.capabilities ?? []).includes(x),
      )
    )
      throw new RalphError(
        "Required capability unavailable",
        "capability_gap",
        10,
      );
  }
  for (const node of graph.nodes) verifyFlow(graph, node, envelope);
  checkAgreements(graph);
  topological(graph);
  const writers = graph.nodes.filter((n) => n.kind === "worker");
  if (writers.length < (envelope.minWorkers ?? 0))
    throw new RalphError(`The approved task requires at least ${envelope.minWorkers} workers`, "invalid_graph", 4);
  if (writers.length) {
    const integrators = graph.nodes.filter((n) => n.kind === "integrate"),
      validators = graph.nodes.filter((n) => n.kind === "validate");
    if (
      integrators.length !== 1 ||
      validators.length !== 1 ||
      !graph.edges.some(
        (e) =>
          e.from === integrators[0]!.nodeId && e.to === validators[0]!.nodeId,
      ) ||
      writers.some(
        (n) => !artifactAncestors(graph, integrators[0]!.nodeId).has(n.nodeId),
      )
    )
      throw new RalphError(
        "Every worker must reach one integration and final validation node",
        "invalid_graph",
        4,
      );
  }
  for (let a = 0; a < writers.length; a++)
    for (let b = a + 1; b < writers.length; b++) {
      const x = writers[a]!,
        y = writers[b]!;
      if (!writeConflict(x, y)) continue;
      if (x.flow && y.flow) {
        if (!artifactAncestors(graph, x.nodeId).has(y.nodeId) &&
            !artifactAncestors(graph, y.nodeId).has(x.nodeId))
          throw new RalphError(
            `${x.nodeId} and ${y.nodeId} write overlapping paths. Separate their ownership or pass the earlier change by artifact dependency.`,
            "invalid_graph", 4,
          );
      } else if (!descendants(graph, x.nodeId).has(y.nodeId) &&
                 !descendants(graph, y.nodeId).has(x.nodeId))
        graph.edges.push({ from: x.nodeId, to: y.nodeId, kind: "artifact" });
    }
  topological(graph);
  for (const node of writers) {
    for (const { from, path } of node.flow?.inputs ?? []) {
      const beforeProducer = artifactAncestors(graph, from);
      const inputs = artifactAncestors(graph, node.nodeId);
      if (writers.some((writer) => writer.nodeId !== from && inputs.has(writer.nodeId) &&
          !beforeProducer.has(writer.nodeId) && covered(path, writer.writePaths)))
        throw new RalphError(
          `${node.nodeId} must take ${path} from the latest upstream writer, not ${from}`,
          "invalid_graph", 4,
        );
    }
  }
  for (const n of writers)
    if (
      ![...descendants(graph, n.nodeId)].some(
        (id) => graph.nodes.find((x) => x.nodeId === id)?.kind === "validate",
      )
    )
      throw new RalphError(
        `Worker ${n.nodeId} does not reach final validation`,
        "invalid_graph",
        4,
      );
  return graph;
}
export function singleGraph(
  runId: string,
  task: Omit<NodeSpec, "nodeId" | "kind" | "generation">,
): GraphRevision {
  const { flow, prerequisites, ...step } = task;
  return {
    schemaVersion: 1,
    runId,
    revision: 1,
    reason: "initial",
    nodes: [
      { ...task, nodeId: "work", generation: 0, kind: "worker" },
      {
        ...step,
        title: "작업 결과 통합",
        nodeId: "integrate",
        generation: 0,
        kind: "integrate",
        writePaths: [],
      },
      {
        ...step,
        title: "최종 결과 검증",
        nodeId: "validate",
        generation: 0,
        kind: "validate",
        writePaths: [],
      },
    ],
    edges: [
      { from: "work", to: "integrate", kind: "artifact" },
      { from: "integrate", to: "validate", kind: "artifact" },
    ],
  };
}

export function compileGraphProposal(
  input: unknown,
  runId: string,
  task: Omit<Parameters<typeof singleGraph>[1], "inputArtifacts">,
  envelope: GraphEnvelope,
): GraphRevision {
  const { workers, orderDependencies, agreements } = validateGraphProposal(input);
  if (workers.length > 1 && !agreements)
    throw new RalphError("Review the shared interfaces and provide agreements (use [] for independent workers)", "invalid_graph", 4);
  const runtime = singleGraph(runId, { ...task, inputArtifacts: [] });
  const workerIds = new Set(workers.map((node) => node.nodeId));
  if ([BASELINE_NODE, CONVENTION_NODE, ...runtime.nodes.slice(1).map((node) => node.nodeId)]
    .some((id) => workerIds.has(id)) ||
    orderDependencies.some(({ from, to }) => !workerIds.has(from) || !workerIds.has(to)))
    throw new RalphError("A planned dependency must refer to proposed workers with distinct IDs", "invalid_graph", 4);
  const order = new Map(orderDependencies.map(({ from, to }) =>
    [from + ":" + to, { from, to, kind: "order" as const }]));
  return compileGraph({
    ...runtime,
    agreements: agreements ?? [],
    nodes: [
      ...workers.map((node) => ({ ...node, kind: "worker", generation: 0, inputArtifacts: [] })),
      ...runtime.nodes.slice(1),
    ],
    edges: [
      ...order.values(),
      ...workers.map((node) => ({ from: node.nodeId, to: "integrate", kind: "artifact" })),
      runtime.edges[1],
    ],
  }, envelope);
}
