import { it, expect, vi } from "vitest";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import {
  WorkspaceManager,
  IntegrationConflict,
  git,
} from "../src/workspace/manager.js";
import { saveConfig } from "../src/state.js";
import { validateContract } from "../src/contracts.js";
import { planRun } from "../src/nodes/planner.js";
import { approvePlan } from "../src/interaction/approval.js";
import { startRun, resumeGraphRun } from "../src/runtime/supervisor.js";
import type { ProjectConfig, RouteEntry } from "../src/types.js";
import { singleGraph } from "../src/graph/compiler.js";
import { storeFor } from "../src/runtime/supervisor.js";
import { workerContract } from "../src/loop/runner.js";
import { criticPrompt } from "../src/prompts.js";
import { ProviderGateway } from "../src/gateway/gateway.js";
import { loadRubric } from "../src/evaluator.js";
import { DEFAULT_BUDGET } from "../src/graph/schema.js";
import { RalphError } from "../src/util.js";
import { BASELINE_NODE, CONVENTION_NODE } from "../src/playbooks.js";
import * as verifierModule from "../src/verifier.js";
import * as qualityModule from "../src/runtime/quality.js";
export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "ralph-graph-e2e-"));
  await git(root, ["init"]);
  await git(root, ["config", "user.email", "test@example.invalid"]);
  await git(root, ["config", "user.name", "Test"]);
  await writeFile(join(root, "README.md"), "baseline\n");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "baseline"]);
  const route: RouteEntry = {
    connectionId: "mock:process",
    provider: "mock",
    modelId: "mock-1",
    displayName: "Mock",
    reasoningEffort: "high",
    score: 100,
    source: "override",
  };
  const routes = Object.fromEntries(
    [
      "planning_architecture",
      "frontend_visual",
      "backend_core",
      "tdd_debugging",
      "static_review",
      "delivery_evidence",
      "contractPlanner",
      "router",
      "critic",
      "metaPrompter",
      "worker",
      "adjudicator",
    ].map((key) => [key, [route]]),
  ) as ProjectConfig["routes"];
  const config: ProjectConfig = {
    schemaVersion: 1,
    projectRoot: root,
    preset: "balanced",
    initializedAt: new Date().toISOString(),
    connections: [
      {
        id: route.connectionId,
        adapter: "generic-process",
        provider: "mock",
        enabled: true,
        mode: "process",
        command: [process.execPath, resolve("tests/fixtures/mock-agent.mjs")],
      },
    ],
    routes,
    overrides: {},
    verifierCommands: [
      `node -e "require('node:fs').accessSync('ralph-smoke.txt')"`,
      "git diff --check",
    ],
    catalogVersion: 2,
  };
  await saveConfig(root, config);
  const contract = validateContract(
    {
      taskType: "backend_core",
      goal: "Create smoke artifact",
      include: ["ralph-smoke.txt"],
      exclude: [".git/**"],
      acceptanceCriteria: ["Artifact exists"],
      verifierCommands: config.verifierCommands,
      requiredArtifacts: ["ralph-smoke.txt"],
    },
    root,
  );
  return { root, config, contract };
}
it("executes the real graph loop in isolated workspaces and delivers once", async () => {
  const { root, contract: baseContract } = await fixture();
  const contract = validateContract({ ...baseContract, playbook: "feature" }, root);
  const plan = await planRun(root, contract.goal, { contract, mode: "single" });
  await expect(startRun(plan)).rejects.toThrow(/approve/);
  const state = await startRun(approvePlan(plan), { initialApproval: true });
  expect(state.message).toBeUndefined();
  expect(state.status).toBe("completed");
  const store = await storeFor(root, plan.runId);
  const worker = plan.graph.nodes.find((n) => n.kind === "worker")!;
  const validation = plan.graph.nodes.find((n) => n.kind === "validate")!;
  const tagged = (await store.readAfter()).flatMap((e) => e.type === "invocation.started" && e.payload.playbook
    ? [{ node: e.payload.nodeId, ...e.payload.playbook }] : []);
  expect(tagged).toEqual([
    { node: worker.nodeId, id: "feature", phase: "implementation" },
    { node: worker.nodeId, id: "feature", phase: "review" },
    { node: validation.nodeId, id: "feature", phase: "review" },
  ]);
  const workerEvidence = await store.artifact(state.nodes[worker.nodeId]!.result!.evidenceIds[0]!) as any;
  expect(workerEvidence.scope.stage).toBe("worker");
  expect(workerEvidence.execution).toMatchObject({ exitCode: 0, connectionId: "mock:process", modelId: "mock-1" });
  const finalEvidence = await store.artifact(state.nodes[validation.nodeId]!.result!.evidenceIds[0]!) as any;
  expect(finalEvidence.scope).toMatchObject({ stage: "integration", completedWorkers: [{ nodeId: worker.nodeId, outcome: "completed", evidenceIds: state.nodes[worker.nodeId]!.result!.evidenceIds }] });
  const completed = finalEvidence.scope.completedWorkers[0];
  expect(completed).toMatchObject({
    inputHead: workerEvidence.inputHead, outputHead: state.nodes[worker.nodeId]!.result!.outputHead,
    reports: [{
      ok: true, id: completed.evidenceIds[0], report: workerEvidence.summary,
      checks: workerEvidence.verifier.commands.map(({ command, exitCode }: any) => ({ command, exitCode })),
    }],
  });
  expect(completed.reports[0].checks[0]).not.toHaveProperty("stdout");
  expect(finalEvidence.verifier.commands.map((c: any) => c.command)).toEqual(expect.arrayContaining(plan.envelope.verifierIds));
  expect(
    (await readFile(join(root, "ralph-smoke.txt"), "utf8")).replaceAll(
      "\r\n",
      "\n",
    ),
  ).toBe("ok\n");
  const head = await git(root, ["rev-parse", "HEAD"]);
  expect((await resumeGraphRun(root, plan.runId)).status).toBe("completed");
  expect(await git(root, ["rev-parse", "HEAD"])).toBe(head);
}, 30000);

it("resumes the same approved run when a missing executable becomes available", async () => {
  const { root, contract } = await fixture();
  const graph = singleGraph("planned", {
    taskType: contract.taskType, goal: contract.goal, readPaths: ["**"], writePaths: contract.include,
    acceptanceCriteria: contract.acceptanceCriteria, requiredCapabilities: [], inputArtifacts: [],
    prerequisites: [{ kind: "file", path: "README.md" }, { kind: "tool", name: "ralph-fixture-unavailable-tool" }],
    verifierIds: contract.verifierCommands, budget: { maxIterations: 1 },
  });
  const plan = approvePlan(await planRun(root, contract.goal, { contract, graph }));
  const state = await startRun(plan);
  expect(state).toMatchObject({ status: "awaiting_input", nodes: {
    work: { status: "blocked", failure: { code: "prerequisite_unavailable" } },
  } });
  expect(state.message).toContain("ralph-fixture-unavailable-tool");
  const events = await (await storeFor(root, plan.runId)).readAfter();
  expect(events.some((event) => event.type === "invocation.started")).toBe(false);
  const tools = await mkdtemp(join(tmpdir(), "ralph-prerequisite-bin-"));
  const windows = process.platform === "win32";
  try {
    await writeFile(join(tools, `ralph-fixture-unavailable-tool${windows ? ".cmd" : ""}`),
      windows ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    vi.stubEnv("PATH", tools + delimiter + (process.env.PATH ?? ""));
    const resumed = await resumeGraphRun(root, plan.runId);
    expect(resumed).toMatchObject({ runId: plan.runId, status: "completed", revision: 1, nodes: {
      work: { status: "completed", generation: 0, iteration: 1 },
    } });
    const resumedEvents = await (await storeFor(root, plan.runId)).readAfter();
    expect(resumedEvents.filter((event) => event.type === "invocation.started" && event.payload.role === "worker")).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
    await rm(tools, { recursive: true, force: true });
  }
});

it("reassesses a refuted premise with no repairs left and preserves the result on resume", async () => {
  const { root, contract: base, config } = await fixture();
  const probe = `node -e "console.log('assumption-refuted')"`;
  const failedCheck = `node -e "process.exit(1)"`;
  const contract = validateContract({ ...base, verifierCommands: [failedCheck, probe],
    premiseProbe: { assumption: "The fixture is still loaded", command: probe, confirms: "assumption-confirmed", refutes: "assumption-refuted" },
  }, root);
  const plan = approvePlan(await planRun(root, contract.goal, { contract, config, mode: "single", budget: { ...DEFAULT_BUDGET, maxRepairs: 0 } }));
  const state = await startRun(plan);
  expect(state.status, state.message).toBe("awaiting_input");
  expect(state.message).toContain("반증");
  const store = await storeFor(root, plan.runId);
  const events = await store.readAfter();
  expect(events.filter((event) => event.type === "invocation.started" && event.payload.role === "worker")).toHaveLength(2);
  const refuted = events.find((event) => event.type === "evidence.saved" && event.payload.summary.includes("반증됐습니다"));
  expect(refuted?.type).toBe("evidence.saved");
  if (refuted?.type === "evidence.saved") expect(await store.artifact(refuted.payload.artifactId)).toMatchObject({
    outcome: "refuted", result: { exitCode: 0, command: probe }, sourceEvidenceId: state.nodes.work?.result?.evidenceIds[0],
  });
  expect(await resumeGraphRun(root, plan.runId)).toMatchObject({ status: "awaiting_input", message: state.message });
  const replayed = await store.readAfter();
  expect(replayed.filter((event) => event.type === "evidence.saved" && event.payload.summary.includes("반증됐습니다"))).toHaveLength(1);
  expect(replayed.filter((event) => event.type === "invocation.started")).toHaveLength(events.filter((event) => event.type === "invocation.started").length);
}, 30000);

it.each(["tracked", "missing", "ignored"])("consumes verified file handoffs and runs unrelated work (%s output)", async (kind) => {
  const { root, config } = await fixture();
  const output = kind === "missing" ? "missing.txt" : "left.txt";
  if (kind === "ignored") {
    await writeFile(join(root, ".gitignore"), "left.txt\n");
    await git(root, ["add", ".gitignore"]);
    await git(root, ["commit", "-m", "Ignore local intermediate"]);
  }
  config.verifierCommands = ["git diff --check"];
  const contract = validateContract({
    taskType: "backend_core", goal: "Build and consume an intermediate file",
    include: ["left.txt", output, "right.txt", "ralph-smoke.txt"], acceptanceCriteria: ["Checks pass"],
    verifierCommands: config.verifierCommands,
  }, root);
  const graph = singleGraph("proposed", {
    taskType: contract.taskType, title: "중간 파일 생성", goal: "Produce a verified file",
    readPaths: ["**"], writePaths: [...new Set(["left.txt", output])], acceptanceCriteria: ["File exists"],
    requiredCapabilities: [], inputArtifacts: [], verifierIds: config.verifierCommands,
    flow: { inputs: [], outputs: [output], resources: [] }, budget: { maxIterations: 1 },
  });
  const producer = graph.nodes[0]!;
  producer.nodeId = "left";
  graph.edges[0]!.from = "left";
  graph.nodes.push(
    { ...producer, nodeId: "consume", title: "중간 파일 사용", writePaths: ["ralph-smoke.txt"],
      flow: { inputs: [{ from: "left", path: output }], outputs: ["ralph-smoke.txt"], resources: [] } },
    { ...producer, nodeId: "right", title: "독립 결과 생성", writePaths: ["right.txt"],
      flow: { inputs: [], outputs: ["right.txt"], resources: [] } },
  );
  graph.edges.push({ from: "consume", to: "integrate", kind: "artifact" }, { from: "right", to: "integrate", kind: "artifact" });
  const plan = approvePlan(await planRun(root, contract.goal, {
    contract, config, graph, budget: { ...DEFAULT_BUDGET, maxRepairs: 0 },
  }));
  const state = await startRun(plan);
  expect(state.nodes.right?.result?.outputPaths).toEqual(["right.txt"]);
  if (kind !== "tracked") {
    expect(state.status).toBe("failed");
    expect(state.nodes.consume?.startedAt).toBeUndefined();
    expect(await git(root, ["rev-parse", "HEAD"])).toBe(plan.baseHead);
    if (kind === "ignored")
      expect(state.nodes.left?.result?.summary).toContain("검증된 작업 결과에 필요한 파일이 없습니다.");
  } else {
    expect(state.status, state.message).toBe("completed");
    expect(state.nodes.left?.result?.outputPaths).toEqual(["left.txt"]);
    const workspace = state.nodes.consume!.result!.workspace!;
    expect(await readFile(join(workspace, "left.txt"), "utf8")).toMatch(/^initial/);
  }
}, 30_000);

it.each(["matches", "wrong symptom", "changed input"] as const)("compares the reproduced bug under the same conditions (%s)", async (scenario) => {
  const { root, config, contract: base } = await fixture();
  const command = "node reproduce.mjs";
  const matches = scenario !== "wrong symptom";
  await writeFile(join(root, "reproduce.mjs"), [
    'import { existsSync } from "node:fs";',
    'if (!existsSync("ralph-smoke.txt")) { console.log("missing smoke result"); process.exitCode = 1; }',
  ].join("\n"));
  await git(root, ["add", "reproduce.mjs"]);
  await git(root, ["commit", "-m", "Add frozen reproduction"]);
  config.verifierCommands = [command, "git diff --check"];
  const contract = validateContract({
    ...base, playbook: "bugfix", verifierCommands: config.verifierCommands,
    ...(scenario === "changed input" ? { include: [...base.include, "README.md"] } : {}),
    playbookProof: { command, failureMarker: matches ? "missing smoke result" : "unrelated symptom", inputs: ["README.md"] },
  }, root);
  const plan = await planRun(root, contract.goal, { contract, config, mode: "single" });
  const invoke = ProviderGateway.prototype.invoke;
  const patchInput = scenario === "changed input" ? vi.spyOn(ProviderGateway.prototype, "invoke").mockImplementation(async function (this: ProviderGateway, ...args) {
    const outcome = await invoke.apply(this, args);
    if (args[1].role === "worker") await writeFile(join(args[1].projectRoot, "README.md"), "changed fixture\n");
    return outcome;
  }) : undefined;
  const state = await startRun(approvePlan(plan)).finally(() => patchInput?.mockRestore());
  const store = await storeFor(root, plan.runId);
  const events = await store.readAfter();
  const baseline = events.find((event) => event.type === "evidence.saved" && event.payload.nodeId === BASELINE_NODE);
  expect(baseline?.payload).toHaveProperty("artifactId");
  const artifactId = (baseline!.payload as { artifactId: string }).artifactId;
  expect(await store.artifact(artifactId)).toMatchObject({ command, exitCode: 1, stdout: expect.stringContaining("missing smoke result"),
    conditions: { inputs: [{ path: "README.md", sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }] },
  });
  if (scenario === "changed input") {
    expect(state.nodes.validate).toMatchObject({ status: "blocked", failure: { code: "playbook_evidence_missing" }, error: expect.stringContaining("재현 입력") });
    expect(await git(root, ["rev-parse", "HEAD"])).toBe(plan.baseHead);
  } else if (matches) {
    expect(state.status).toBe("completed");
    const validate = plan.graph.nodes.find((node) => node.kind === "validate")!;
    const id = state.nodes[validate.nodeId]!.result!.evidenceIds[0]!;
    expect(await store.artifact(id)).toMatchObject({
      verifier: { summary: expect.stringContaining("수정 전에는 재현됐고") },
    });
  } else {
    expect(state.status).toBe("failed");
    expect(events.some((event) => event.type === "invocation.started" && event.payload.role === "worker")).toBe(false);
    expect(await git(root, ["rev-parse", "HEAD"])).toBe(plan.baseHead);
  }
}, 30_000);

it.each([
  { source: undefined, expected: "completed" },
  { source: "example.mjs", expected: "completed" },
  { source: "CONTRIBUTING.md", expected: "failed" },
])("checks conventions against $source before delivering", async ({ source, expected }) => {
  const { root, config, contract: base } = await fixture();
  await writeFile(join(root, "example.mjs"), "export const example = 'ok';\n");
  await writeFile(join(root, "CONTRIBUTING.md"), "New modules use named exports.\n");
  await git(root, ["add", "example.mjs", "CONTRIBUTING.md"]);
  await git(root, ["commit", "-m", "Add samples and repository rules"]);
  config.verifierCommands = ["node --check update.mjs", "git diff --check"];
  if (source) config.connections[0]!.command!.push("--fixture-convention-source", source);
  const contract = validateContract({
    ...base, include: ["update.mjs"], requiredArtifacts: ["update.mjs"],
    conventionReview: true, verifierCommands: config.verifierCommands,
    goal: "Add a module within the approved scope",
  }, root);
  const plan = await planRun(root, contract.goal, { contract, config, mode: "single" });
  expect(plan.conventions?.independent).toBe(true);
  const state = await startRun(approvePlan(plan));
  expect(state.status).toBe(expected);
  expect(state.nodes[CONVENTION_NODE]?.status).toBe(expected);
  const evidenceId = state.nodes[CONVENTION_NODE]!.result!.evidenceIds[0]!;
  expect(await (await storeFor(root, plan.runId)).artifact(evidenceId)).toMatchObject({
    findings: source ? [{ path: "update.mjs", rulePath: source }] : [],
    sources: ["CONTRIBUTING.md", "example.mjs"],
  });
  if (expected === "failed") expect(await git(root, ["rev-parse", "HEAD"])).toBe(plan.baseHead);
  else expect(await readFile(join(root, "update.mjs"), "utf8")).toContain("export default");
}, 30_000);

it.each(["reported", "unreported"] as const)(
  "resumes a convention review failure and only repairs the reported file (%s)",
  async (repairTarget) => {
    const { root, config, contract: base } = await fixture();
    const rule = "CONTRIBUTING.md";
    const file = "update.mjs";
    const other = "other.mjs";
    await writeFile(join(root, rule), "New modules use named exports.\n");
    await git(root, ["add", rule]);
    await git(root, ["commit", "-m", "Add repository rules"]);
    config.verifierCommands = [`node --check ${file}`, `node --check ${other}`, "git diff --check"];
    const contract = validateContract({
      ...base, goal: "Add modules within the approved scope",
      include: [file, other], requiredArtifacts: [file, other],
      conventionReview: true, verifierCommands: config.verifierCommands,
    }, root);
    const plan = approvePlan(await planRun(root, contract.goal, { contract, config, mode: "single" }));
    const original = ProviderGateway.prototype.invoke;
    let allowRepair = false;
    let implementationCalls = 0;
    const spy = vi.spyOn(ProviderGateway.prototype, "invoke").mockImplementation(
      async function (this: ProviderGateway, ...args) {
        const [routes, request] = args;
        const result = (text: string) => ({ route: routes[0]!, result: { exitCode: 0, text } });
        if (request.role === "worker" && request.nodeId === "work") {
          implementationCalls++;
          await writeFile(join(request.projectRoot, file), "export default 'ok';\n");
          await writeFile(join(request.projectRoot, other), "export const other = 'ok';\n");
          return result("Created the two modules.");
        }
        if (request.nodeId === CONVENTION_NODE && request.role === "critic") {
          const code = await readFile(join(request.projectRoot, file), "utf8");
          return result(JSON.stringify({ findings: code.includes("export default") ? [{
            path: file, rulePath: rule, detail: "Line 1 uses a default export.",
          }] : [] }));
        }
        if (request.nodeId === CONVENTION_NODE && request.role === "contractPlanner") {
          expect(request.writePaths).toEqual([]);
          expect(await readFile(join(request.projectRoot, file), "utf8")).toContain("export default");
          return result(JSON.stringify({
            action: allowRepair ? "repair" : "pause",
            diagnosis: "The repository requires named exports.",
            instruction: "Use the named export without changing either module's behavior.",
            paths: [repairTarget === "reported" ? file : other],
          }));
        }
        if (request.role === "worker" && request.nodeId === "repair") {
          expect(request.writePaths).toEqual([file]);
          expect(await readFile(join(request.projectRoot, other), "utf8")).toContain("export const other");
          await writeFile(join(request.projectRoot, file), "export const update = 'ok';\n");
          return result("Switched the module to a named export.");
        }
        return original.apply(this, args);
      },
    );
    try {
      const failed = await startRun(plan);
      expect(failed.nodes.integrate?.status).toBe("completed");
      expect(failed.nodes[CONVENTION_NODE]?.status).toBe("failed");
      expect(failed.status).toBe("failed");
      allowRepair = true;
      const resumed = await resumeGraphRun(root, plan.runId);
      expect(implementationCalls).toBe(1);
      if (repairTarget === "unreported") {
        expect(resumed.status).toBe("failed");
        expect(resumed.nodes.repair).toBeUndefined();
        expect(await git(root, ["rev-parse", "HEAD"])).toBe(plan.baseHead);
        return;
      }
      expect(resumed.status, resumed.message).toBe("completed");
      expect(resumed.latestRecovery).toMatchObject({
        nodeId: CONVENTION_NODE, workerId: "repair", reused: ["work"],
        inputHead: failed.nodes.integrate?.result?.outputHead,
      });
      for (const id of ["integrate", CONVENTION_NODE, "validate"])
        expect(resumed.nodes[id]).toMatchObject({ status: "completed", generation: 1 });
      expect(await readFile(join(root, file), "utf8")).toContain("export const update");
      expect(await readFile(join(root, other), "utf8")).toContain("export const other");
    } finally {
      spy.mockRestore();
    }
  }, 30_000,
);

it("projects local acceptance while preserving global requirements for final assessment and all safety constraints", async () => {
  const parent = validateContract({ taskType: "backend_core", goal: "Deliver two modules", include: ["left.mjs", "right.mjs"], exclude: ["*.test.mjs"], requirements: ["Use two workers", "Both modules pass full validation"], constraints: ["Never modify tests"], acceptanceCriteria: ["Both modules pass"], verifierCommands: ["left-check", "right-check"], requiredArtifacts: ["left.mjs", "right.mjs"] }, "/project");
  const original = structuredClone(parent);
  const node = singleGraph("test", { taskType: parent.taskType, goal: "Implement left", readPaths: ["**"], writePaths: ["left.mjs"], acceptanceCriteria: ["Left boundary cases pass"], verifierIds: ["left-check"], requiredCapabilities: [], inputArtifacts: [], budget: { maxIterations: 6 } }).nodes[0]!;
  const local = workerContract(parent, node, "/worktree");
  expect(local).toMatchObject({ requirements: node.acceptanceCriteria, verifierCommands: ["left-check"], requiredArtifacts: ["left.mjs"], constraints: original.constraints, exclude: original.exclude });
  expect(parent).toEqual(original);
  const evidence = { head: "head", status: "M left.mjs", diff: "patch", verifier: "left-check exit=0", execution: { exitCode: 0, connectionId: "connection", modelId: "model" }, scope: { stage: "worker" as const, nodeId: node.nodeId, inputHead: "base", dependencies: [] } };
  for (const phase of ["post", "adjudication"] as const) {
    const prompt = await criticPrompt(local, phase, evidence);
    expect(prompt).not.toContain("Both modules pass full validation");
    expect(prompt).toContain('"exitCode":0');
    const task = JSON.parse(prompt.match(/작업별 rubric:\n([^\n]+)/)![1]!);
    const rubric = await loadRubric(parent.taskType);
    expect(task.criteria.map(({ id, weight }: any) => ({ id, weight }))).toEqual(rubric.task.criteria.map(({ id, weight }) => ({ id, weight })));
    expect(task.hardGates).toEqual(rubric.task.hardGates);
  }
  const final = await criticPrompt(parent, "post", { ...evidence, scope: { ...evidence.scope, stage: "integration" } });
  expect(final).toContain("Both modules pass full validation");
  expect(final).toContain("right-check");
  const handoff = await criticPrompt(local, "post", {
    ...evidence, scope: { ...evidence.scope, laterWork: [
      { nodeId: "tests", writePaths: ["left.test.mjs"], acceptanceCriteria: ["Run store behavior tests"] },
    ] },
  });
  expect(handoff).toContain('"writePaths":["left.test.mjs"]');
  expect(handoff).toContain("아직 끝나지 않았다는 이유로 감점하지 마세요");
});

it.each(["validation", "merge", "reported", "outside", "recurring"])(
  "executes fan-out and repairs %s failure while keeping original generations",
  async (failure) => {
    const { root, config } = await fixture();
    const checkLeft = `node -e "require('fs').accessSync('left.txt')"`;
    const checkRight = `node -e "require('fs').accessSync('right.txt')"`;
    const checkCombined = failure === "recurring" ? "node --version" : `node -e "if(require('fs').readFileSync('left.txt','utf8').trim()!=='ok')process.exit(1)"`;
    config.verifierCommands = [
      checkLeft,
      checkRight,
      checkCombined,
      "git diff --check",
    ];
    await saveConfig(root, config);
    const contract = validateContract(
      {
        taskType: "backend_core",
        goal: "Produce two independently verified artifacts and verify their integration",
        include: ["left.txt", "right.txt"],
        acceptanceCriteria: ["left and right contain ok"],
        verifierCommands: config.verifierCommands,
        requiredArtifacts: ["left.txt", "right.txt"],
      },
      root,
    );
    const task = {
      taskType: contract.taskType,
      goal: contract.goal,
      readPaths: ["**"],
      writePaths: ["left.txt"],
      acceptanceCriteria: ["left exists"],
      requiredCapabilities: [],
      inputArtifacts: [],
      verifierIds: [checkLeft],
      budget: { maxIterations: 6 },
    };
    const graph = singleGraph("proposed", task);
    graph.nodes[0]!.nodeId = "left";
    graph.edges[0]!.from = "left";
    graph.nodes.splice(1, 0, {
      ...graph.nodes[0]!,
      nodeId: "right",
      writePaths: ["right.txt"],
      acceptanceCriteria: ["right exists"],
      verifierIds: [checkRight],
    });
    graph.edges.push({ from: "right", to: "integrate", kind: "artifact" });
    const plan = await planRun(root, contract.goal, { contract, graph });
    const prepare = WorkspaceManager.prototype.prepare;
    let injected = false;
    const spy = vi
      .spyOn(WorkspaceManager.prototype, "prepare")
      .mockImplementation(async function (...args) {
        const input = await prepare.apply(this, args);
        if (failure === "merge" && args[0] === "integrate" && !injected) {
          injected = true;
          await writeFile(
            join(input.root, "left.txt"),
            "<<<<<<< ours\ninitial\n=======\nok\n>>>>>>> theirs\n",
          );
          const head = await this.checkpoint(input.root, "integrate", 0, 0);
          throw new IntegrationConflict({
            ...input,
            inputHead: head,
            conflictErrors: [
              {
                nodeId: "left",
                message: "Injected Git conflict boundary",
                patch: "preserved in source snapshot",
              },
            ],
          });
        }
        return input;
      });
    const invoke = ProviderGateway.prototype.invoke;
    let diagnoses = 0;
    let reviews = 0;
    let repairWrites = 0;
    const agent = vi.spyOn(ProviderGateway.prototype, "invoke").mockImplementation(async function (this: ProviderGateway, ...args) {
      const request = args[1];
      if (request.role === "worker" && request.nodeId === "repair") {
        repairWrites++;
        expect(request.writePaths).toEqual(["left.txt"]);
      }
      if (request.role === "contractPlanner") {
        diagnoses++;
        expect(request.prompt).toContain("eligibleChanges");
        if (failure === "recurring") {
          expect(request.prompt).toContain('"previousAttempts":[{"signature"');
          return { route: args[0][0]!, result: { exitCode: 0, text: JSON.stringify({
            action: "repair", paths: ["left.txt"], diagnosis: "Same failed assumption", instruction: "Incorrect left value.",
          }) } };
        }
      }
      const response = await invoke.apply(this, args);
      if (request.role === "critic" && request.nodeId === "validate" &&
          ["reported", "outside", "recurring"].includes(failure) && (++reviews === 1 || failure === "recurring")) {
        const report = JSON.parse(response.result.text);
        report.findings = [{ category: "behavior", paths: [failure === "outside" ? "../left.txt" : "left.txt"],
          severity: "low", summary: "Incorrect left value.", evidence: ["Expected ok"] }];
        response.result.text = JSON.stringify(report);
      }
      return response;
    });
    let result;
    try {
      result = await startRun(approvePlan(plan));
    } finally {
      spy.mockRestore();
      agent.mockRestore();
    }
    if (failure === "outside" || failure === "recurring") {
      expect(result.status, result.message).toBe("awaiting_input");
      expect(diagnoses).toBe(failure === "outside" ? 0 : 1);
      expect(repairWrites).toBe(failure === "outside" ? 0 : 1);
      expect(await git(root, ["rev-parse", "HEAD"])).toBe(plan.baseHead);
      return;
    }
    expect(repairWrites).toBe(1);
    expect(diagnoses).toBe(failure === "validation" ? 1 : 0);
    expect(result.message).toBeUndefined();
    expect(result.status).toBe("completed");
    expect(result.revision).toBe(2);
    expect(result.nodes.left?.generation).toBe(0);
    expect(result.nodes.right?.generation).toBe(0);
    expect(result.nodes.repair?.status).toBe("completed");
    expect(result.nodes.validate?.generation).toBe(1);
    expect((await readFile(join(root, "left.txt"), "utf8")).trim()).toBe("ok");
    const store = await storeFor(root, plan.runId),
      events = await store.readAfter();
    expect(
      events.filter(
        (e) =>
          e.type === "invocation.started" &&
          e.payload.nodeId === "left" &&
          e.payload.role === "worker",
      ),
    ).toHaveLength(1);
    expect(events.filter((e) => e.type === "graph.revised")).toHaveLength(2);
    expect((await resumeGraphRun(root, plan.runId)).resultHead).toBe(
      result.resultHead,
    );
  },
  30000,
);

it.each(["dirty", "head", "saved-plan"])(
  "blocks changed %s inputs after approval",
  async (change) => {
    const { root, contract } = await fixture();
    const plan = approvePlan(
      await planRun(root, contract.goal, { contract, mode: "single" }),
    );
    if (change === "saved-plan") {
      const store = await storeFor(root, plan.runId);
      await writeFile(
        join(store.directory, "plan.json"),
        JSON.stringify({ ...plan, baseBranch: "other" }),
      );
    } else {
      await writeFile(join(root, "user.txt"), "User data");
      if (change === "head") {
        await git(root, ["add", "."]);
        await git(root, ["commit", "-m", "User commit"]);
      }
    }
    const state = await startRun(plan);
    expect(state.status).not.toBe("completed");
    expect(state.attempts).toBe(0);
    expect(await git(root, ["worktree", "list", "--porcelain"])).not.toContain(
      "workspaces",
    );
  },
);
it("persists command results, pauses before dispatch and resumes the same read run", async () => {
  const { root, contract } = await fixture();
  const plan = approvePlan(
    await planRun(root, "Explain the project", { contract, mode: "answer" }),
  );
  const store = await storeFor(root, plan.runId);
  const { submitCommand } = await import("../src/runtime/commands.js");
  await submitCommand(store, {
    commandId: "stop-once",
    expectedRevision: 1,
    type: "stop",
    note: "Waiting for project feedback",
  });
  const paused = await startRun(plan);
  expect(paused.status).toBe("paused");
  expect(paused.attempts).toBe(0);
  expect(paused.commands["stop-once"]).toEqual({ accepted: true, note: "Waiting for project feedback" });
  const result = await resumeGraphRun(root, plan.runId);
  expect(result.status).toBe("completed");
  expect(result.attempts).toBe(1);
  expect(Object.keys(result.nodes)).toEqual(["answer"]);
  const { watchRun } = await import("../src/runtime/supervisor.js");
  const events = [];
  for await (const e of watchRun(root, plan.runId, result.seq - 1))
    events.push(e);
  expect(events).toHaveLength(1);
});
it("cancellation is terminal and does not dispatch pending workers", async () => {
  const { root, contract } = await fixture();
  const plan = approvePlan(
    await planRun(root, contract.goal, { contract, mode: "single" }),
  );
  const store = await storeFor(root, plan.runId);
  const { submitCommand } = await import("../src/runtime/commands.js");
  await submitCommand(store, {
    commandId: "cancel-once",
    expectedRevision: 1,
    type: "cancel",
  });
  expect((await startRun(plan)).status).toBe("cancelled");
  expect((await resumeGraphRun(root, plan.runId)).attempts).toBe(0);
});
it.each(["uncertain", "legacy-elapsed"])("resumes safely with %s history", async (kind) => {
    const { root, contract } = await fixture();
    const plan = approvePlan(
      await planRun(root, contract.goal, { contract, mode: "single", budget: { ...DEFAULT_BUDGET, activeMs: 1 } }),
    );
    const store = await storeFor(root, plan.runId);
    await writeFile(join(store.directory, "plan.json"), JSON.stringify(plan));
    await store.acquire();
    if (kind === "uncertain")
      await store.append(
        {
          type: "invocation.started",
          payload: {
            invocationId: "logical",
            attemptId: "lost",
            nodeId: "work",
            connectionId: "mock:process",
            modelId: "mock-1",
            role: "worker",
          },
        },
        1,
      );
    else
      await store.append(
        { type: "runtime.elapsed", payload: { ms: 7_200_000 } },
        1,
      );
    await store.release();
    const state = await resumeGraphRun(root, plan.runId);
    if (kind === "uncertain") {
      expect(state.status).toBe("awaiting_input");
      expect(state.message).toMatch(/no confirmed outcome/);
      expect(state.nodes.work?.status).toBe("pending");
    } else {
      expect(state.status).toBe("completed");
      expect(state.activeMs).toBeGreaterThan(7_200_000);
    }
});
it("resumes explicitly reconciled calls without resetting attempt accounting", async () => {
  const { root, contract } = await fixture();
  const plan = approvePlan(await planRun(root, contract.goal, { contract, mode: "single" }));
  const store = await storeFor(root, plan.runId);
  await writeFile(join(store.directory, "plan.json"), JSON.stringify(plan));
  await store.acquire();
  await store.append({ type: "invocation.started", payload: { invocationId: "logical", attemptId: "inspected", nodeId: "work", connectionId: "mock:process", modelId: "mock-1", role: "worker" } }, 1);
  const artifactId = await store.putArtifact({ inspection: "Fixture process outcome explicitly inspected" });
  await store.append({ type: "invocation.reconciled", payload: { attemptId: "inspected", artifactId, processStopped: true, inspectionDigest: "a".repeat(64) } }, 1);
  await store.release();
  const state = await resumeGraphRun(root, plan.runId);
  expect(state.status).toBe("completed");
  expect(state.attempts).toBe(4);
  expect((await store.readAfter()).filter(e => e.type === "invocation.finished")).toHaveLength(3);
}, 30000);
it("requires final T3 confirmation after validation and applies it exactly once", async () => {
  const { root, contract } = await fixture();
  contract.riskTier = "T3";
  const plan = approvePlan(
    await planRun(root, contract.goal, { contract, mode: "single" }),
  );
  const state = await startRun(plan);
  expect(state.status).toBe("awaiting_input");
  expect(state.message).toMatch(/T3/);
  await expect(startRun(plan, { initialApproval: true })).rejects.toThrow(/already started/);
  expect(await git(root, ["rev-parse", "HEAD"])).toBe(plan.baseHead);
  const store = await storeFor(root, plan.runId);
  const { submitCommand } = await import("../src/runtime/commands.js");
  await submitCommand(store, {
    commandId: "t3-final",
    expectedRevision: state.revision,
    type: "approve_final",
  });
  const result = await resumeGraphRun(root, plan.runId);
  expect(result.status).toBe("completed");
  expect(result.attempts).toBe(state.attempts);
  expect(
    await git(root, ["rev-list", "--count", `${plan.baseHead}..HEAD`]),
  ).toBe("1");
}, 30000);

it.each(["running", "verifying", "retry_wait", "blocked"])(
  "resumes a reconciled %s node without resetting iterations",
  async (status) => {
    const { root, contract } = await fixture();
    const plan = approvePlan(
      await planRun(root, "Explain repository", { contract, mode: "answer" }),
    );
    const store = await storeFor(root, plan.runId);
    await writeFile(join(store.directory, "plan.json"), JSON.stringify(plan));
    await store.acquire();
    await store.append(
      {
        type: "node.status",
        payload: {
          nodeId: "answer",
          generation: 0,
          status: "running",
          iteration: 2,
        },
      },
      1,
    );
    if (status !== "running")
      await store.append(
        {
          type: "node.status",
          payload: { nodeId: "answer", generation: 0, status: status as any },
        },
        1,
      );
    await store.release();
    const result = await resumeGraphRun(root, plan.runId);
    expect(result.status).toBe("completed");
    expect(result.nodes.answer?.iteration).toBe(2);
    expect(result.attempts).toBe(1);
  },
);
it("records stale queue conflicts and ends the run when its provider cannot execute", async () => {
  const { root, contract, config } = await fixture();
  config.connections = [];
  const plan = approvePlan(
    await planRun(root, "Explain project", {
      contract,
      config,
      mode: "answer",
    }),
  );
  const store = await storeFor(root, plan.runId);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(store.directory, "commands"), { recursive: true });
  await writeFile(
    join(store.directory, "commands", "stale.json"),
    JSON.stringify({ commandId: "stale", expectedRevision: 9, type: "cancel" }),
  );
  const result = await startRun(plan);
  expect(result.status).toBe("failed");
  expect(result.commands.stale).toEqual({ error: "revision_conflict" });
  expect(result.nodes.answer?.status).toBe("blocked");
  expect(result.attempts).toBe(0);
});

it("applies direction at a worker boundary and reuses independent verified work", async () => {
  const { root, config } = await fixture();
  const checks = ["git diff --check"];
  config.verifierCommands = checks;
  await saveConfig(root, config);
  const contract = validateContract({
    taskType: "backend_core",
    goal: "Produce two independent text artifacts",
    include: ["left.txt", "right.txt"],
    acceptanceCriteria: ["Both artifacts exist"],
    verifierCommands: checks,
    requiredArtifacts: ["left.txt", "right.txt"],
  }, root);
  const graph = singleGraph("proposed", {
    taskType: contract.taskType, goal: "Write the left artifact", readPaths: ["**"],
    writePaths: ["left.txt"], acceptanceCriteria: ["Left artifact exists"],
    requiredCapabilities: [], inputArtifacts: [], verifierIds: checks,
    budget: { maxIterations: 6 },
  });
  const left = graph.nodes[0]!;
  left.nodeId = "left";
  graph.edges[0]!.from = "left";
  graph.nodes.splice(1, 0, {
    ...left, nodeId: "right", goal: "Write the right artifact", writePaths: ["right.txt"],
    acceptanceCriteria: ["Right artifact exists"],
  });
  graph.edges.push({ from: "right", to: "integrate", kind: "artifact" });
  const plan = approvePlan(await planRun(root, contract.goal, { contract, graph }));
  const store = await storeFor(root, plan.runId);
  const { submitCommand } = await import("../src/runtime/commands.js");
  const { promise, resolve } = Promise.withResolvers<void>();
  const prepare = WorkspaceManager.prototype.prepare;
  const spy = vi.spyOn(WorkspaceManager.prototype, "prepare")
    .mockImplementation(async function (...args) {
      if (args[0] === "right" && args[1] === 0) await promise;
      return prepare.apply(this, args);
    });
  const run = startRun(plan);
  const command = {
    commandId: "new-label", expectedRevision: 1, type: "steer" as const,
    nodeId: "right", instruction: "Use the revised label",
  };
  try {
    await vi.waitFor(async () => {
      const state = await store.state();
      expect(state.nodes.left?.status).toBe("completed");
      expect(state.nodes.right?.status).toBe("running");
    }, { timeout: 5000 });
    await submitCommand(store, {
      ...command, commandId: "increase-risk", instruction: "Change billing permissions",
    });
    await submitCommand(store, command);
    await vi.waitFor(async () => {
      expect((await store.state()).commands["increase-risk"]).toMatchObject({
        error: expect.stringMatching(/increase the approved risk/),
      });
    }, { timeout: 5000 });
    expect((await store.state()).revision).toBe(1);
  } finally {
    resolve();
    await run;
    spy.mockRestore();
  }
  const result = await run;
  expect(result.status, result.message).toBe("completed");
  expect(result.latestDirection).toMatchObject({
    commandId: command.commandId, reused: ["left"], rerun: ["right", "integrate", "validate"],
  });
  expect(result.nodes.left?.generation).toBe(0);
  expect(result.nodes.right?.generation).toBe(1);
  expect((await readFile(join(root, "right.txt"), "utf8")).trim()).toBe("revised");
  expect(await submitCommand(store, command)).toEqual({ created: false });
  expect(await resumeGraphRun(root, plan.runId)).toMatchObject({ revision: 2, resultHead: result.resultHead });
}, 30000);

it("explicitly discards a running change without touching the original branch or user files", async () => {
  const { root, contract } = await fixture();
  const plan = approvePlan(await planRun(root, contract.goal, { contract, mode: "single" }));
  const store = await storeFor(root, plan.runId);
  const { submitCommand } = await import("../src/runtime/commands.js");
  const { promise, resolve } = Promise.withResolvers<void>();
  const prepare = WorkspaceManager.prototype.prepare;
  const spy = vi.spyOn(WorkspaceManager.prototype, "prepare")
    .mockImplementation(async function (...args) {
      const input = await prepare.apply(this, args);
      if (args[0] === "work") {
        await writeFile(join(input.root, "ralph-smoke.txt"), "partial\n");
        await promise;
      }
      return input;
    });
  const run = startRun(plan);
  try {
    await vi.waitFor(async () => {
      expect(await git(root, ["worktree", "list", "--porcelain"])).toContain("workspaces");
    }, { timeout: 5000 });
    await writeFile(join(root, "user.txt"), "my edit\n");
    await submitCommand(store, { commandId: "throw-away", expectedRevision: 1, type: "discard" });
    await vi.waitFor(async () => {
      expect((await store.state()).commands["throw-away"]).toEqual({ accepted: true, discard: true });
    }, { timeout: 5000 });
  } finally {
    resolve();
    await run;
    spy.mockRestore();
  }
  expect(await run).toMatchObject({ status: "cancelled", message: "Run changes discarded." });
  expect(await git(root, ["rev-parse", "HEAD"])).toBe(plan.baseHead);
  expect(await git(root, ["worktree", "list", "--porcelain"])).not.toContain("workspaces");
  expect(await readFile(join(root, "user.txt"), "utf8")).toBe("my edit\n");
  await expect(readFile(join(root, "ralph-smoke.txt"))).rejects.toMatchObject({ code: "ENOENT" });
}, 30000);

it.each(["relative", "absolute", "without-audit"])(
  "diagnoses a final review exception and respects the %s adapter worktree boundary",
  async (location) => {
    const { root, config, contract } = await fixture();
    const path = "review.mjs";
    const working = await readFile(resolve("tests/fixtures/mock-agent.mjs"), "utf8");
    const faulty = working.replace('let text = "";', `let text = "";
if (request.nodeId === "validate") {
  console.error("ENOENT: evidence/validate.json");
  process.exit(1);
}`);
    await writeFile(join(root, path), faulty);
    await git(root, ["add", path]);
    await git(root, ["commit", "-m", "Add review adapter"]);
    const reviewConnection = "mock:review";
    config.connections.push({
      ...config.connections[0]!,
      id: reviewConnection,
      command: [process.execPath, location === "absolute" ? join(root, path) : "./" + path],
    });
    config.routes.critic = [{ ...config.routes.critic[0]!, connectionId: reviewConnection }];
    if (location === "without-audit") config.routes.adjudicator = config.routes.critic;
    const plan = approvePlan(await planRun(root, contract.goal, {
      contract: { ...contract, include: [...contract.include, path] },
      mode: "single",
      config,
    }));
    const original = ProviderGateway.prototype.invoke;
    const spy = vi.spyOn(ProviderGateway.prototype, "invoke").mockImplementation(
      async function (this: ProviderGateway, ...args) {
        const [routes, request] = args;
        if (request.role === "contractPlanner" && request.nodeId === "validate") {
          expect(request.prompt).toContain("evidence/validate.json");
          expect(request.writePaths).toEqual([]);
          return {
            route: routes[0]!,
            result: { exitCode: 0, text: JSON.stringify({
              action: "repair", diagnosis: "Review adapter reads the wrong evidence path.",
              instruction: "Correct the final evidence path.", paths: [path],
            }) },
          };
        }
        if (request.role === "worker" && request.nodeId === "repair") {
          expect(request.writePaths).toEqual([path]);
          await writeFile(join(request.projectRoot, path), working);
          return { route: routes[0]!, result: { exitCode: 0, text: "Corrected review adapter." } };
        }
        return original.apply(this, args);
      },
    );
    let result;
    try {
      result = await startRun(plan);
    } finally {
      spy.mockRestore();
    }
    const store = await storeFor(root, plan.runId);
    const events = await store.readAfter();
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({
      type: "node.status", payload: expect.objectContaining({
        nodeId: "validate", status: "blocked", failure: { code: "unknown", stage: "review" },
      }),
    })]));
    if (location !== "relative") {
      expect(result.status).toBe("failed");
      if (location === "without-audit") expect(result.message).toContain("별도 승인 경로");
      expect(result.latestRecovery).toBeUndefined();
      expect(result.nodes.validate?.error).toContain("evidence/validate.json");
      expect(await readFile(join(root, path), "utf8")).toBe(faulty);
    } else {
      expect(result.status).toBe("completed");
      expect(result.message).toBeUndefined();
      expect(result.latestRecovery).toMatchObject({
        nodeId: "validate", action: "repair", workerId: "repair", reused: ["work"],
      });
      expect(result.nodes.work?.generation).toBe(0);
      expect(result.nodes.validate?.generation).toBe(1);
      expect(events).toEqual(expect.arrayContaining([expect.objectContaining({
        type: "invocation.started", payload: expect.objectContaining({
          nodeId: "repair", role: "critic", connectionId: "mock:process",
        }),
      })]));
      expect((await readFile(join(root, path), "utf8")).replaceAll("\r\n", "\n"))
        .toBe(working.replaceAll("\r\n", "\n"));
    }
  },
);

it("retries a transient final review without running the completed nodes again", async () => {
  const { root, contract } = await fixture();
  const plan = approvePlan(await planRun(root, contract.goal, { contract, mode: "single" }));
  const original = ProviderGateway.prototype.invoke;
  let failed = false;
  const spy = vi.spyOn(ProviderGateway.prototype, "invoke").mockImplementation(
    async function (this: ProviderGateway, ...args) {
      const request = args[1];
      if (request.nodeId === "validate" && !failed) {
        failed = true;
        throw Object.assign(new Error("Temporary local process resource limit"), { code: "EAGAIN" });
      }
      return original.apply(this, args);
    },
  );
  try {
    const result = await startRun(plan);
    expect(result.status).toBe("completed");
    expect(result.latestRecovery).toMatchObject({
      nodeId: "validate", action: "retry", rerun: ["validate"], reused: ["work", "integrate"],
    });
    expect(result.nodes.validate?.generation).toBe(1);
    expect(result.nodes.integrate?.generation).toBe(0);
    expect(result.nodes.work?.iteration).toBe(1);
  } finally {
    spy.mockRestore();
  }
});

it.each([false, true])("rechecks integrated verification after a review failure only when the environment changes (%s)", async (changeEnvironment) => {
  const { root, contract } = await fixture();
  const plan = approvePlan(await planRun(root, contract.goal, { contract, mode: "single" }));
  const verify = verifierModule.runVerifier;
  const invoke = ProviderGateway.prototype.invoke;
  let integratedChecks = 0;
  let finalReviews = 0;
  const verifier = vi.spyOn(verifierModule, "runVerifier").mockImplementation(async (...args) => {
    if (args[0].endsWith("integrate-0")) integratedChecks++;
    return verify(...args);
  });
  const provider = vi.spyOn(ProviderGateway.prototype, "invoke").mockImplementation(async function (this: ProviderGateway, ...args) {
    if (args[1].nodeId === "validate" && ++finalReviews === 1) {
      if (changeEnvironment) vi.stubEnv("RALPH_FIXTURE_CHECK_MODE", "changed");
      throw new RalphError("All reviewer responses were invalid", "providers_blocked", 10);
    }
    return invoke.apply(this, args);
  });
  try {
    const result = await startRun(plan);
    expect(result.status, result.message).toBe("completed");
    expect([integratedChecks, finalReviews]).toEqual([changeEnvironment ? 2 : 1, 2]);
    expect(result.nodes.integrate?.generation).toBe(0);
  } finally {
    provider.mockRestore();
    verifier.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("reruns worker verification when a Git-ignored input changes during a review retry", async () => {
  const { root, contract: base, config } = await fixture();
  await writeFile(join(root, ".gitignore"), "fixture-data.txt\n");
  await git(root, ["add", ".gitignore"]);
  await git(root, ["commit", "-m", "Ignore local test input"]);
  const verifier = `node -e "if (require('node:fs').readFileSync('fixture-data.txt','utf8') !== 'good') process.exit(1)"`;
  const contract = validateContract({ ...base, verifierCommands: [verifier] }, root);
  const graph = singleGraph("planned", {
    taskType: contract.taskType, goal: contract.goal, readPaths: ["**"], writePaths: contract.include,
    acceptanceCriteria: contract.acceptanceCriteria, requiredCapabilities: [], inputArtifacts: [],
    prerequisites: [{ kind: "file", path: "fixture-data.txt" }], verifierIds: [verifier], budget: { maxIterations: 1 },
  });
  const plan = approvePlan(await planRun(root, contract.goal, { contract, config, graph, budget: { ...DEFAULT_BUDGET, maxRepairs: 0 } }));
  const prepare = WorkspaceManager.prototype.prepare;
  let seeded = false;
  const workspace = vi.spyOn(WorkspaceManager.prototype, "prepare").mockImplementation(async function (...args) {
    const input = await prepare.apply(this, args);
    if (args[0] === "work" && !seeded) {
      seeded = true;
      await writeFile(join(input.root, "fixture-data.txt"), "good");
    }
    return input;
  });
  const invoke = ProviderGateway.prototype.invoke;
  let reviews = 0;
  const provider = vi.spyOn(ProviderGateway.prototype, "invoke").mockImplementation(async function (this: ProviderGateway, ...args) {
    const request = args[1];
    if (request.nodeId === "work" && request.role === "critic" && ++reviews === 1) {
      await writeFile(join(request.projectRoot, "fixture-data.txt"), "changed");
      throw new RalphError("Failed review transport", "providers_blocked", 10);
    }
    return invoke.apply(this, args);
  });
  try {
    const state = await startRun(plan);
    expect(state.nodes.work).toMatchObject({ status: "blocked", generation: 0, iteration: 1 });
    expect(reviews).toBe(2);
    const store = await storeFor(root, plan.runId);
    expect(await store.artifact(state.nodes.work!.result!.evidenceIds[0]!)).toMatchObject({
      verifier: { ok: false, commands: expect.arrayContaining([{ command: verifier, exitCode: 1, stdout: "", stderr: "" }]) },
    });
    expect((await store.readAfter()).filter((event) => event.type === "invocation.started" && event.payload.role === "worker")).toHaveLength(1);
  } finally {
    provider.mockRestore();
    workspace.mockRestore();
  }
});

it.each([
  { ok: true, provider: "openai", interrupted: false },
  { ok: true, provider: "openai", interrupted: true },
  { ok: false, provider: "deepseek", interrupted: false },
] as const)(
  "requires integrated Todo browser evidence with only $provider (browser passed: $ok, interrupted: $interrupted)", async ({ ok, provider, interrupted }) => {
  const { root, config, contract: base } = await fixture();
  // Simulate a single connection through the mock process transport.
  config.benchmarkRouting = "todo";
  config.connections[0]!.provider = provider;
  for (const routes of Object.values(config.routes)) {
    for (const route of routes) route.provider = provider;
  }
  config.verifierCommands = ["node --check update.mjs", "git diff --check"];
  const contract = validateContract({
    ...base, include: ["update.mjs"], requiredArtifacts: ["update.mjs"],
    conventionReview: true, verifierCommands: config.verifierCommands,
  }, root);
  const plan = approvePlan(await planRun(root, contract.goal, {
    contract, config, mode: "single", budget: { ...DEFAULT_BUDGET, maxRepairs: 0 },
  }));
  const summary = ok ? "Browser verified the integrated result" : "Browser detected a regression";
  const browser = vi.spyOn(qualityModule, "verifyTodoBrowser").mockResolvedValue({
    ok, summary, ...(ok ? { images: [join(root, "README.md")] } : { failedChecks: ["submit"] }),
  });
  if (interrupted) browser.mockRejectedValueOnce(new RalphError("missing report", "browser_evidence_unavailable", 10));
  const verifyCount = vi.spyOn(verifierModule, "runVerifier");
  try {
    const state = await startRun(plan);
    expect(state.status, state.message).toBe(ok ? "completed" : "failed");
    expect(state.nodes[CONVENTION_NODE]?.status).toBe("completed");
    const integrated = state.nodes.integrate!.result!;
    expect(browser).toHaveBeenCalledTimes(interrupted ? 2 : 1);
    expect(verifyCount.mock.calls.filter(([dir]) => dir === integrated.workspace)).toHaveLength(1);
    expect(browser).toHaveBeenCalledWith(expect.anything(), integrated.workspace, integrated.outputHead, expect.any(AbortSignal), undefined);
    const final = state.nodes.validate!.result!;
    const store = await storeFor(root, plan.runId);
    expect(await store.artifact(state.nodes.work!.result!.evidenceIds[0]!)).toMatchObject({
      independence: "same_provider",
      reviewer: { provider, modelId: "mock-1" },
    });
    expect(await store.artifact(final.evidenceIds[0]!)).toMatchObject({
      verifier: { ok, summary: expect.stringContaining(summary) },
    });
    expect(await git(root, ["rev-parse", "HEAD"])).toBe(ok ? state.resultHead : plan.baseHead);
    if (ok) {
      const expectedTree = await git(root, ["rev-parse", final.outputHead + "^{tree}"]);
      expect(await git(root, ["rev-parse", "HEAD^{tree}"])).toBe(expectedTree);
    }
  } finally {
    browser.mockRestore();
    verifyCount.mockRestore();
  }
}, 30_000);

it.each([false, true])("retries only the failed review while a sibling is running (permanent failure: %s)", async (permanent) => {
  const { root, config } = await fixture();
  config.verifierCommands = ["git diff --check"];
  const contract = validateContract({
    taskType: "backend_core", goal: "Build independent outputs", include: ["left.txt", "right.txt"],
    acceptanceCriteria: ["Both files exist"], verifierCommands: config.verifierCommands,
    requiredArtifacts: ["left.txt", "right.txt"],
  }, root);
  const graph = singleGraph("proposed", {
    taskType: contract.taskType, goal: "Write left", readPaths: ["**"], writePaths: ["left.txt"],
    acceptanceCriteria: ["Left exists"], requiredCapabilities: [], inputArtifacts: [],
    verifierIds: config.verifierCommands, budget: { maxIterations: 1 },
  });
  const left = graph.nodes[0]!;
  left.nodeId = "left";
  graph.edges[0]!.from = "left";
  graph.edges.push({ from: "right", to: "integrate", kind: "artifact" });
  graph.nodes.splice(1, 0, { ...left, nodeId: "right", goal: "Write right", writePaths: ["right.txt"] });
  const plan = approvePlan(await planRun(root, contract.goal, { contract, config, graph }));
  const stop = new AbortController();
  const timeout = setTimeout(() => stop.abort(), 15_000);
  let rightStarted!: () => void;
  let releaseRight!: () => void;
  const started = new Promise<void>((resolve) => { rightStarted = resolve; });
  const released = new Promise<void>((resolve) => {
    releaseRight = resolve;
    stop.signal.addEventListener("abort", resolve as () => void, { once: true });
  });
  let writes = 0;
  let reviews = 0;
  let callsToVerifier = 0;
  const verify = verifierModule.runVerifier;
  const verifier = vi.spyOn(verifierModule, "runVerifier").mockImplementation(async (...args) => {
    if (args[0].endsWith("left-0")) callsToVerifier++;
    return verify(...args);
  });
  const invoke = ProviderGateway.prototype.invoke;
  const provider = vi.spyOn(ProviderGateway.prototype, "invoke").mockImplementation(async function (this: ProviderGateway, ...args) {
    const [routes, request] = args;
    if (request.nodeId === "right" && request.role === "worker") {
      rightStarted();
      await released;
    }
    if (request.nodeId === "left" && request.role === "worker") writes++;
    if (request.nodeId === "left" && request.role === "critic") {
      await started;
      reviews++;
      if (reviews === 2) {
        const current = await (await storeFor(root, plan.runId)).state();
        expect(current.nodes.right?.status).toBe("running");
        expect(await readFile(join(request.projectRoot, "left.txt"), "utf8")).toBe("initial\n");
        releaseRight();
      }
      if (reviews === 1 || permanent) throw new RalphError("Invalid review output", "providers_blocked", 10);
      expect(request.iteration).toBe(1);
      expect(routes.length).toBeGreaterThan(0);
    }
    return invoke.apply(this, args);
  });
  try {
    const result = await startRun(plan, { signal: stop.signal });
    expect(result.status, result.message).toBe(permanent ? "failed" : "completed");
    expect(result.nodes.right?.status).toBe("completed");
    expect(result.nodes.left?.iteration).toBe(1);
    expect([writes, reviews, callsToVerifier]).toEqual([1, 2, 1]);
    if (permanent) {
      expect(result.message).toContain("검토만 다시 시도했지만 실패했습니다");
      expect(result.resultHead).toBeUndefined();
      expect(await git(root, ["rev-parse", "HEAD"])).toBe(plan.baseHead);
    } else expect(result.resultHead).toBeTruthy();
  } finally {
    clearTimeout(timeout);
    releaseRight();
    provider.mockRestore();
    verifier.mockRestore();
  }
});

it.each(["repair", "dependency"] as const)(
  "recovers a blocked worker with %s while preserving completed independent output",
  async (action) => {
    const { root, config } = await fixture();
    const leftCheck = action === "repair"
      ? `node -e "if(require('fs').readFileSync('left.txt','utf8').trim()!=='fixed')process.exit(1)"`
      : `node -e "require('fs').accessSync('right.txt')"`;
    const rightCheck = `node -e "require('fs').accessSync('right.txt')"`;
    const commands = [...new Set([leftCheck, rightCheck])];
    config.verifierCommands = commands;
    const contract = validateContract({
      taskType: "backend_core", goal: "Build two checked artifacts",
      include: ["left.txt", "right.txt", "partial.txt", "ralph-smoke.txt"],
      acceptanceCriteria: ["Both outputs pass verification"],
      verifierCommands: commands,
      requiredArtifacts: ["left.txt", "right.txt", "partial.txt"],
    }, root);
    const graph = singleGraph("proposed", {
      taskType: contract.taskType, goal: "Write left", readPaths: ["**"],
      writePaths: ["left.txt", "partial.txt"], acceptanceCriteria: ["Left passes its check"],
      requiredCapabilities: [], inputArtifacts: [], verifierIds: [leftCheck],
      budget: { maxIterations: 4 },
    });
    const left = graph.nodes[0]!;
    left.nodeId = "left";
    left.flow = { inputs: [], outputs: ["left.txt"], resources: [] };
    graph.edges[0]!.from = "left";
    graph.nodes.splice(1, 0, {
      ...left, nodeId: "right", goal: "Provide right output", writePaths: ["right.txt"], verifierIds: [rightCheck],
      flow: { inputs: [], outputs: ["right.txt"], resources: [] },
    });
    graph.nodes.push({
      ...left, nodeId: "consume", goal: "Use the verified left output", writePaths: ["ralph-smoke.txt"], verifierIds: [leftCheck],
      flow: { inputs: [{ from: "left", path: "left.txt" }], outputs: ["ralph-smoke.txt"], resources: [] },
    });
    graph.edges.push({ from: "right", to: "integrate", kind: "artifact" });
    graph.edges.push({ from: "consume", to: "integrate", kind: "artifact" });
    const plan = approvePlan(await planRun(root, contract.goal, { contract, graph, config }));
    const original = ProviderGateway.prototype.invoke;
    const spy = vi.spyOn(ProviderGateway.prototype, "invoke").mockImplementation(
      async function (this: ProviderGateway, ...args) {
        const [routes, request] = args;
        if (request.nodeId === "left" && request.role === "contractPlanner") {
          return {
            route: routes[0]!,
            result: { exitCode: 0, text: JSON.stringify(action === "repair"
              ? { action, diagnosis: "Only the left content failed.", paths: ["left.txt"], instruction: "Change left.txt to fixed." }
              : { action, diagnosis: "Left requires the verified right artifact.", dependencies: ["right"] }) },
          };
        }
        if (request.role === "worker" && (request.nodeId === "left" || request.nodeId.startsWith("recover-"))) {
          if (request.nodeId === "left") {
            await writeFile(join(request.projectRoot, "left.txt"), "initial\n");
            await writeFile(join(request.projectRoot, "partial.txt"), "preserved\n");
          } else {
            expect(request.writePaths).toEqual(["left.txt"]);
            expect((await readFile(join(request.projectRoot, "partial.txt"), "utf8")).replaceAll("\r\n", "\n"))
              .toBe("preserved\n");
            await writeFile(join(request.projectRoot, "left.txt"), "fixed\n");
          }
          return { route: routes[0]!, result: { exitCode: 0, text: "Wrote left output." } };
        }
        return original.apply(this, args);
      },
    );
    let result;
    try {
      result = await startRun(plan);
    } finally {
      spy.mockRestore();
    }
    expect(result.status, result.message).toBe("completed");
    expect(result.latestRecovery).toMatchObject({ nodeId: "left", action, reused: ["right"] });
    expect(result.nodes.right?.generation).toBe(0);
    expect(result.nodes.right?.iteration).toBe(1);
    const store = await storeFor(root, plan.runId);
    const repaired = await store.graph();
    const producer = result.latestRecovery?.workerId ?? "left";
    expect(repaired.nodes.find((node) => node.nodeId === "consume")?.flow?.inputs)
      .toEqual([{ from: producer, path: "left.txt" }]);
    expect(result.nodes.consume?.status).toBe("completed");
    expect((await readFile(join(root, "partial.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("preserved\n");
    if (action === "dependency") {
      expect(repaired.edges).toContainEqual({ from: "right", to: "left", kind: "artifact" });
      expect(result.nodes.left?.generation).toBe(1);
    } else {
      expect((await readFile(join(root, "left.txt"), "utf8")).replaceAll("\r\n", "\n"))
        .toBe("fixed\n");
      expect(result.latestRecovery?.workerId).toMatch(/^recover-/);
      expect(repaired.nodes.find((node) => node.nodeId === producer)?.title).toBe("작업 결과 복구");
    }
  },
);

it.each([true, false])("rechecks missing integration evidence once without rewriting the implementation (resolved %s)", async (resolved) => {
  const { root, contract } = await fixture();
  const plan = approvePlan(await planRun(root, contract.goal, { contract, mode: "single" }));
  const invoke = ProviderGateway.prototype.invoke;
  const roles: string[] = [];
  const provider = vi.spyOn(ProviderGateway.prototype, "invoke").mockImplementation(async function (this: ProviderGateway, ...args) {
    const request = args[1];
    const response = await invoke.apply(this, args);
    if (request.nodeId !== "validate") return response;
    roles.push(request.role);
    if (request.role === "adjudicator") {
      expect(request.prompt).toContain("no logged proof");
      if (resolved) return response;
    }
    const report = JSON.parse(response.result.text);
    report.hardGates[0].status = "unknown";
    report.findings = [{ category: "evidence_gap", severity: "medium", paths: [], summary: "no logged proof", evidence: ["missing record"] }];
    response.result.text = JSON.stringify(report);
    return response;
  });
  try {
    const state = await startRun(plan);
    expect(state.status, state.message).toBe(resolved ? "completed" : "awaiting_input");
    expect(roles).toEqual(["critic", "adjudicator"]);
    expect(state.nodes.repair).toBeUndefined();
    expect(state.nodes.work?.iteration).toBe(1);
    const store = await storeFor(root, plan.runId);
    expect(await store.artifact(state.nodes.validate!.result!.evidenceIds[0]!)).toMatchObject({
      initialReview: { evaluation: { verdict: "needs_operator" } },
      evaluation: { verdict: resolved ? "pass" : "needs_operator" },
    });
  } finally {
    provider.mockRestore();
  }
});

it("supplies only small approved tracked tests before edits and retains receipts without test content", async () => {
  const { root, config, contract } = await fixture();
  const test = "input.test.mjs";
  const files = [test, "private.test.mjs", "large.spec.ts", "secret.test.ts", "untracked.test.mjs"];
  await Promise.all(files.map((path, i) => writeFile(join(root, path),
    ["// public assertion", "private", "x".repeat(10000), "token=secret-value", "untracked"][i]!)));
  await git(root, ["add", ...files.slice(0, -1)]);
  await git(root, ["commit", "-m", "Freeze test cases"]);
  const { frozenTestContext } = await import("../src/runtime/review-evidence.js");
  const head = await git(root, ["rev-parse", "HEAD"]);
  const commands = files.map((path) => "node --test " + path);
  const context = await frozenTestContext(root, head, commands, files.filter((_, i) => i !== 1), [], []);
  expect(context.receipts).toEqual([{ path: test, blob: await git(root, ["rev-parse", head + ":" + test]), inputHead: head }]);
  expect((await frozenTestContext(root, head, commands, [test], [test], [])).receipts).toEqual([]);
  await rm(join(root, files[4]!));
  config.verifierCommands.push(commands[0]!);
  const updated = validateContract({ ...contract, verifierCommands: config.verifierCommands }, root);
  const plan = approvePlan(await planRun(root, contract.goal, { contract: updated, mode: "single", config }));
  const call = ProviderGateway.prototype.invoke;
  const spy = vi.spyOn(ProviderGateway.prototype, "invoke").mockImplementation(async function (this: ProviderGateway, ...args) {
    if (args[1].role === "worker") {
      expect(args[1].prompt).toContain("public assertion");
      expect(args[1].compactPrompt).toContain("public assertion");
    }
    return call.apply(this, args);
  });
  const state = await startRun(plan).finally(() => spy.mockRestore());
  expect(state.status, state.message).toBe("completed");
  const store = await storeFor(root, plan.runId);
  const evidence = await store.artifact(state.nodes.validate!.result!.evidenceIds[0]!) as any;
  const reports = evidence.scope.completedWorkers[0].reports;
  expect(reports[0].testsProvidedBeforeWork).toEqual([{ ...context.receipts[0], inputHead: state.nodes.work!.result!.inputHead }]);
  expect(JSON.stringify(reports)).not.toContain("public assertion");
  const receipt = reports[0].inputReceipt;
  const events = await store.readAfter();
  const read = events.findIndex((e) => e.type === "evidence.saved" && e.payload.artifactId === receipt);
  const invoked = events.findIndex((e) => e.type === "invocation.started" && e.payload.role === "worker");
  expect(read).toBeGreaterThanOrEqual(0);
  expect(read).toBeLessThan(invoked);
  expect(await store.artifact(receipt)).toMatchObject({ tests: reports[0].testsProvidedBeforeWork });
  expect(state.nodes.work!.result!.evidenceIds).not.toContain(receipt);
});

it("admits a syntax-checked product file and protects approved verifiers, exclusions and unrelated paths", async () => {
  const { root, contract } = await fixture();
  const { eligibleRepairs } = await import("../src/runtime/repair-scope.js");
  const plan = await planRun(root, contract.goal, { contract, mode: "single" });
  for (const name of ["product.mjs", "verify.mjs", "private.mjs", "frozen.mjs", "adapter.mjs", "unapproved.txt"])
    await writeFile(join(root, name), "export const value = 1;\n");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "Changes from independent workers"]);
  const checked = {
    ...plan, envelope: { ...plan.envelope, verifierIds: ["node --check product.mjs", "node ./verify.mjs"],
      writePaths: ["*.mjs"], exclude: ["private.mjs"] },
    config: { ...plan.config, verification: { frozenInvariants: ["frozen.mjs"] } },
  };
  expect(await eligibleRepairs(root, checked, await git(root, ["rev-parse", "HEAD"]), ["adapter.mjs"]))
    .toEqual(new Set(["product.mjs"]));
});
