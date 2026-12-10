import type { GraphRevision, NodeSpec } from "./graph/schema.js";
import type { TaskContract, TaskType } from "./types.js";

export const PLAYBOOKS = {
  investigation: "Cite the code, logs, or history checked. Separate observations from unresolved assumptions.",
  design: "Compare alternatives against the goal. Record compatibility, constraints, and evidence for high-impact assumptions.",
  prototype: "Record the hypothesis, test conditions, and observed behavior of the prototype.",
  feature: "Show that the requested behavior works at its public boundary. Use the actual user flow when it matters.",
  bugfix: "Use the same reproduction on the approved starting revision and the result. Show that the original symptom disappeared.",
  refactor: "Verify that existing public behavior and compatibility are preserved after changing the structure.",
  upgrade: "Verify the effective dependency versions, compatible callers, and existing behavior.",
  migration: "Validate source and destination data and document a migration rehearsal and restoration path.",
  performance: "Measure the same workload before and after the change and show the result and units.",
  tests: "Show that tests pass on working behavior and catch the specific regression they claim to cover.",
  review: "Tie findings to exact locations and reproducible evidence or clearly label an unresolved concern.",
  security_review: "Verify relevant authorization and data-handling rules against expected behavior in the approved scope.",
  ui_verification: "Check the visible UI at the affected viewport and interaction states and capture observations.",
  environment: "Run the documented setup and representative command from a clean supported environment.",
  ci: "Reproduce the affected workflow or run its approved checks and record results.",
  documentation: "Check instructions and examples against the actual interface and source.",
  release: "Check artifacts, version and readiness against the approved release checklist.",
  incident: "Record the observed impact, restoration evidence and remaining uncertainties within the approved scope.",
  postmortem: "Use a sourced incident timeline, verified causes, and concrete prevention items.",
} as const;

export type PlaybookId = keyof typeof PLAYBOOKS;
export type PlaybookUse = {
  id: PlaybookId;
  phase: "implementation" | "review" | "research";
};
export type PlaybookUsage = {
  id: PlaybookId;
  total: number;
  phases: Partial<Record<PlaybookUse["phase"], number>>;
};
export const isPlaybook = (value: unknown): value is PlaybookId =>
  typeof value === "string" && Object.hasOwn(PLAYBOOKS, value);
export const defaultPlaybooks: Record<TaskType, PlaybookId> = {
  planning_architecture: "design",
  frontend_visual: "feature",
  backend_core: "feature",
  tdd_debugging: "tests",
  static_review: "review",
  delivery_evidence: "release",
};
export type PlaybookProof = { command: string; failureMarker?: string; direction?: "lower" | "higher"; inputs?: string[] };
export type PremiseProbe = { assumption: string; command: string; confirms: string; refutes: string };
export const BASELINE_NODE = "ralph-playbook-baseline";
export const CONVENTION_NODE = "ralph-convention-review";

export function attachQualityNodes(graph: GraphRevision, contract: TaskContract, independentConventions: boolean): GraphRevision {
  const validate = graph.nodes.find((node) => node.kind === "validate");
  const integrate = graph.nodes.find((node) => node.kind === "integrate");
  if (!integrate || !validate) return graph;
  const nodes = [...graph.nodes];
  const edges = [...graph.edges];
  const read = (id: string, goal: string): NodeSpec => ({
    ...validate, nodeId: id, kind: "read", title: goal, goal, writePaths: [], verifierIds: [],
    budget: { maxIterations: 1 },
  });
  if (contract.playbook === "bugfix" || contract.playbook === "performance") {
    nodes.push(read(BASELINE_NODE, "변경 전 동작과 기준값 확인"));
    for (const target of graph.nodes.filter((node) => node.kind === "worker"))
      edges.push({ from: BASELINE_NODE, to: target.nodeId, kind: "order" });
  }
  if (independentConventions) {
    nodes.push(read(CONVENTION_NODE, "코드 일관성 검토"));
    edges.push({ from: integrate.nodeId, to: CONVENTION_NODE, kind: "artifact" });
    edges.push({ from: CONVENTION_NODE, to: validate.nodeId, kind: "order" });
  }
  return { ...graph, nodes, edges };
}
