import { describe, expect, it } from "vitest";
import { todoBenchmarkRouting, todoCrossReviewRoutes } from "../src/gateway/benchmark-routing.js";
import { attachQualityNodes, BASELINE_NODE, CONVENTION_NODE } from "../src/playbooks.js";
import { DEFAULT_BUDGET } from "../src/graph/schema.js";
import { singleGraph, compileGraph } from "../src/graph/compiler.js";
import { loadRubric } from "../src/evaluator.js";
import type { ConnectionConfig, ProjectConfig, TaskContract } from "../src/types.js";

const settings = [
  ["openai:codex-login", "openai", "codex-builtin", "builtin", "gpt-6.2-sol"],
  ["anthropic:claude-login", "anthropic", "claude-code-builtin", "builtin", "claude-opus-5-5"],
  ["google:antigravity-login", "google", "antigravity-builtin", "builtin", "gemini-4-neon-high"],
  ["zai:general", "zai", "zai-general-api", "api", "glm-5.3"],
  ["deepseek:api", "deepseek", "deepseek-api", "api", "deepseek-flash"],
] as const;
const connections: ConnectionConfig[] = settings.map(([id,provider,adapter,mode,modelId]) =>
  ({ id, provider, adapter, mode, models:[modelId], enabled:true }));
const cfg = (items = connections) => todoBenchmarkRouting({ connections: items, routes:{} } as ProjectConfig);
const values = (routes: Array<{ modelId: string }>) => routes.map((decision) => decision.modelId);

describe("Todo model policy", () => {
  it("uses the subscription chain then the approved API fallbacks", () => {
    expect(values(cfg().routes.worker)).toEqual(settings.map((setting) => setting[4]));
    const inactive = connections.map((entry, index) => index === 0 ? { ...entry, enabled: false } :
      index === 1 ? { ...entry, mode: "api" as const } :
      index === 2 ? { ...entry, models: ["gemini-4-hydrogen-low"] } : entry);
    expect(values(cfg(inactive).routes.contractPlanner)).toEqual(["glm-5.3", "deepseek-flash"]);
  });

  it("tries later providers before falling back to the implementing provider", () => {
    expect(values(todoCrossReviewRoutes(cfg(), [{ connectionId: connections[0]!.id }]))).toEqual([
      "claude-opus-5-5", "gemini-4-neon-high", "glm-5.3", "deepseek-flash", "gpt-6.2-sol",
    ]);
    expect(values(todoCrossReviewRoutes(cfg(), [{ connectionId: connections[2]!.id }]))).toEqual([
      "glm-5.3", "deepseek-flash", "gemini-4-neon-high",
    ]);
    expect(values(todoCrossReviewRoutes(cfg(), [{ connectionId: connections[3]!.id }]))).toEqual(["deepseek-flash", "glm-5.3"]);
    expect(values(todoCrossReviewRoutes(cfg(), [{ connectionId: connections[4]!.id }]))).toEqual(["deepseek-flash"]);
    expect(values(todoCrossReviewRoutes(cfg(), [connections[0]!, connections[2]!].map(({ id }) => ({ connectionId: id }))))).toEqual([
      "glm-5.3", "deepseek-flash", "gpt-6.2-sol", "gemini-4-neon-high",
    ]);
  });

  it.each(connections)("keeps $provider usable with just one connection", (connection) => {
    expect(values(todoCrossReviewRoutes(cfg([connection]), [{ connectionId: connection.id }])))
      .toEqual(connection.models);
  });
});

it("requires browser evidence at integration instead of an isolated Todo worker", async () => {
  const worker = await loadRubric("frontend_visual", undefined, true);
  const integrated = await loadRubric("frontend_visual", "feature");
  expect(worker.task.hardGates.map(({ id }) => id)).not.toContain("required_ui_evidence_missing");
  expect(integrated.task.hardGates.map(({ id }) => id)).toContain("required_ui_evidence_missing");
  expect(worker.task.criteria).toEqual(integrated.task.criteria);
});

it("places real baseline and convention review at the boundaries they enforce", () => {
  const work = {
    taskType:"backend_core", goal:"Fix the bug", readPaths:["**"], writePaths:["src/**"],
    acceptanceCriteria:["Prove the fix"], requiredCapabilities:[], inputArtifacts:[],
    verifierIds:["node --test"], budget:{maxIterations:2},
  };
  const source = singleGraph("run-fixture",work);
  const planned = attachQualityNodes(source,{playbook:"bugfix"} as TaskContract,true);
  expect(compileGraph(planned,{readPaths:["**"],writePaths:["src/**"],exclude:[],verifierIds:["node --test"],budget:DEFAULT_BUDGET}).edges)
    .toEqual(expect.arrayContaining([
      {from:BASELINE_NODE,to:"work",kind:"order"},
      {from:"integrate",to:CONVENTION_NODE,kind:"artifact"},
      {from:CONVENTION_NODE,to:"validate",kind:"order"},
    ]));
  expect(attachQualityNodes(source,{playbook:"feature"} as TaskContract,false)).toEqual(source);
});
