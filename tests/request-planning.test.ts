import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { approvePlan } from "../src/interaction/approval.js";
import {
  parseRequestDraft,
  parseContractReview,
} from "../src/interaction/request-planning.js";
import { submitResponse } from "../src/interaction/responses.js";
import { planRun } from "../src/nodes/planner.js";
import { classifyRisk } from "../src/policy.js";
import { GenericProcessAdapter } from "../src/providers/api.js";
import { resumeGraphRun, startRun, storeFor } from "../src/runtime/supervisor.js";
import { pendingComputerUse, submitComputerUse } from "../src/runtime/computer-use.js";
import { loadConfig, saveConfig } from "../src/state.js";
import { TASK_TYPES, type ProjectConfig, type RiskTier } from "../src/types.js";
import { git } from "../src/workspace/manager.js";
import { DEFAULT_BUDGET, TodoDesignProposalOutputSchema } from "../src/graph/schema.js";
import { BASELINE_NODE } from "../src/playbooks.js";

const route = {
  connectionId: "mock:process",
  provider: "mock",
  modelId: "model-fixture",
  displayName: "Model fixture",
  score: 100,
  source: "override",
} as const;
const verifier = "git diff --check";
const computerUseWait = { timeout: 8_000 };
const computerUseDeadlineMs = 12_000;
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ralph-request-planning-"));
  vi.stubEnv("RALPH_CONFIG_HOME", join(root, ".git", "ralph-test-config"));
  await git(root, ["init"]);
  await git(root, ["config", "user.email", "test@example.invalid"]);
  await git(root, ["config", "user.name", "Ralph test"]);
  await writeFile(join(root, "README.md"), "Fixture\n");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "fixture"]);
  const roles = [...TASK_TYPES, "contractPlanner", "critic", "worker"];
  await saveConfig(root, {
    schemaVersion: 1,
    projectRoot: root,
    preset: "balanced",
    initializedAt: new Date().toISOString(),
    overrides: {},
    catalogVersion: 7,
    connections: [
      {
        id: route.connectionId,
        adapter: "generic-process",
        provider: route.provider,
        enabled: true,
        mode: "process",
        command: ["mock"],
      },
    ],
    routes: Object.fromEntries(
      roles.map((role) => [role, [route]]),
    ) as ProjectConfig["routes"],
    verifierCommands: [verifier],
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const answer = "먼저 관련 기록을 확인하고 도움을 요청하세요.";
const respond = (value: unknown) => ({
  exitCode: 0,
  text: JSON.stringify(value),
});

it("uses the single worker without another planning call for a small documentation change", async () => {
  const contract = {
    taskType: "backend_core", playbook: "documentation", goal: "Fix a typo", include: ["README.md"],
    exclude: [], requiredArtifacts: [], verifierCommands: [verifier], acceptanceCriteria: ["The typo is corrected"],
    executionProfile: "balanced", riskTier: "T0", riskReason: "Only prose changes",
  };
  const invoke = vi.spyOn(GenericProcessAdapter.prototype, "invoke")
    .mockResolvedValueOnce(respond({ intent: "change", contract }))
    .mockResolvedValueOnce(respond({ status: "pass", issues: [], riskTier: "T0", riskReason: "Only prose changes" }));
  const plan = await planRun(root, contract.goal);
  expect(plan.mode).toBe("single");
  expect(plan.graph.nodes.map((node) => node.kind)).toEqual(["worker", "integrate", "validate"]);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it.each(["same", "different", "extra validation"] as const)("checks complete Arena candidates before deciding whether to judge (%s)", async (scenario) => {
  const distinct = scenario === "different";
  const addsBaseline = scenario === "extra validation";
  const goal = "Change the API boundary without breaking existing callers";
  const contract = {
    taskType: "planning_architecture" as const, goal, projectRoot: root,
    id: "fixture", include: ["README.md", "adapter.md"], exclude: [], requirements: [], attachments: [], constraints: [],
    verifierCommands: [verifier], acceptanceCriteria: ["Existing callers keep their behavior"],
    requiredArtifacts: [], executionProfile: "balanced" as const, riskTier: "T2" as const,
    ...(addsBaseline ? { playbook: "bugfix" as const, playbookProof: { command: verifier, failureMarker: "original symptom" } } : {}),
  };
  const proposal = { workers: [{
    nodeId: "work", taskType: contract.taskType, title: "Plan boundary update", goal,
    readPaths: ["**"], writePaths: ["README.md"], acceptanceCriteria: contract.acceptanceCriteria,
    requiredCapabilities: [], flow: { inputs: [], outputs: [], resources: [] }, verifierIds: [verifier],
    budget: { maxIterations: 1 },
  }], orderDependencies: [] };
  const proposedA = addsBaseline ? { ...proposal, agreements: [], workers: [proposal.workers[0],
    { ...proposal.workers[0], nodeId: "adapter", writePaths: ["adapter.md"] }] } : proposal;
  const invoke = vi.spyOn(GenericProcessAdapter.prototype, "invoke").mockImplementation(async (call) => {
    expect(call.writePaths).toEqual([]);
    if (call.nodeId === "arena-a") return respond({ design: "A staged interface", proposal: proposedA });
    if (call.nodeId === "arena-b") return respond({ design: distinct ? "An adapter at the current boundary" : "A staged interface", proposal });
    if (call.nodeId === "arena-judge" && distinct) return respond({ choice: "b", reason: "Keeps the current caller interface" });
    throw Error(`Unexpected Arena call: ${call.nodeId}`);
  });
  const plan = await planRun(root, goal, { contract, arena: true,
    ...(addsBaseline ? { budget: { ...DEFAULT_BUDGET, maxNodes: 4 } } : {}) });
  expect(plan.arena).toMatchObject({ selected: distinct || addsBaseline ? "b" : "a", maxModelAttempts: 3,
    candidates: [{ valid: !addsBaseline }, { valid: true }] });
  expect(plan.approvedHash).toBeUndefined();
  expect(approvePlan(plan).approvedHash).toBeTruthy();
  expect(invoke).toHaveBeenCalledTimes(distinct ? 3 : 2);
  expect(invoke.mock.calls[0]?.[0].prompt).toBe(invoke.mock.calls[1]?.[0].prompt);
  if (addsBaseline) {
    const store = await storeFor(root, plan.runId);
    expect(await store.artifact(plan.arena!.candidates[0]!.evidenceId)).toMatchObject({ error: expect.stringContaining("Graph node budget exceeded") });
    expect(plan.graph.nodes.filter((node) => node.nodeId === BASELINE_NODE)).toHaveLength(1);
  }
});

it.each([
  "식당에서 카드 결제를 했는데 1만원이 더 나왔어. 어떡하지?",
  "이 프로젝트가 뭐게?",
  "Can you explain how the results are checked?",
])("uses one model call to classify and answer %s", async (request) => {
  const invoke = vi
    .spyOn(GenericProcessAdapter.prototype, "invoke")
    .mockResolvedValue({
      ...respond({ intent: "answer", answer }),
      rawModelId: "resolved-model-fixture",
    });
  const head = await git(root, ["rev-parse", "HEAD"]);
  const plan = await planRun(root, request);
  expect(plan).toMatchObject({
    mode: "answer",
    preparedAnswer: { text: answer, modelId: "resolved-model-fixture" },
    envelope: { writePaths: [], verifierIds: [] },
  });
  expect(plan.graph.nodes).toMatchObject([{ kind: "read", writePaths: [] }]);
  expect(plan.graph.edges).toEqual([]);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke.mock.calls[0]?.[0]).toMatchObject({
    role: "contractPlanner",
    writePaths: [],
  });
  expect(invoke.mock.calls[0]?.[0].prompt).toContain(JSON.stringify(request));
  const result = await startRun(approvePlan(plan));
  expect(result).toMatchObject({
    status: "completed",
    attempts: 1,
    nodes: {
      answer: {
        modelId: "resolved-model-fixture",
        result: { summary: answer },
      },
    },
  });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(await git(root, ["rev-parse", "HEAD"])).toBe(head);
  expect(await git(root, ["status", "--porcelain"])).toBe("");
});

it("lets a research agent use its own tools without asking the host", async () => {
  const invoke = vi.spyOn(GenericProcessAdapter.prototype, "invoke")
    .mockResolvedValueOnce(respond({ intent: "research", steps: ["Check the listed prices."] }))
    .mockResolvedValueOnce(respond({ status: "completed", summary: "Verified prices from the public listing." }));
  const config = await loadConfig(root);
  config.routes.planning_architecture = [{ ...route, modelId: "research-model", reasoningEffort: "high" }];
  const plan = await planRun(root, "지금 공개된 가격을 확인해줘.", { config });
  expect(plan).toMatchObject({ mode: "answer", research: true });
  expect(plan.graph.nodes.map(({ nodeId, kind }) => ({ nodeId, kind }))).toEqual([
    { nodeId: "answer", kind: "read" },
  ]);
  const store = await storeFor(root, plan.runId);
  const state = await startRun(approvePlan(plan), { hostComputerUse: true });
  expect(state).toMatchObject({
    status: "completed",
    attempts: 2,
    nodes: { answer: { result: { summary: "Verified prices from the public listing." } } },
  });
  expect(await pendingComputerUse(store)).toEqual([]);
  expect(invoke.mock.calls.map(([request]) => request.nodeId)).toEqual(["contract-planner", "answer"]);
  expect(invoke.mock.calls[0]?.[0].model.modelId).toBe(route.modelId);
  expect(invoke.mock.calls[1]?.[0]).toMatchObject({
    model: { modelId: "research-model" },
    writePaths: [],
  });
});

it("hands off only the blocked node and combines its findings after independent work", async () => {
  const invoke = vi.spyOn(GenericProcessAdapter.prototype, "invoke").mockImplementation(async (request) => {
    switch (request.nodeId) {
      case "contract-planner":
        return respond({ intent: "research", steps: ["Check product options", "Find public reviews"] });
      case "research-1":
        return respond({ status: "needs_computer_use", reason: "Price requires selecting an option", progress: "Found product A." });
      case "research-2":
        return respond({ status: "completed", summary: "Public review for product A." });
      case "answer":
        expect(request.prompt).toContain("Observed price for A from the options screen.");
        expect(request.prompt).toContain("Public review for product A.");
        return respond({ status: "completed", summary: "Product A. Checked options and reviews." });
      default:
        throw new Error(`Unexpected model call for ${request.nodeId}`);
    }
  });
  const plan = await planRun(root, "상품 옵션과 리뷰를 확인해서 추천해줘.");
  expect(plan.graph.edges).toEqual([
    { from: "research-1", to: "answer", kind: "artifact" },
    { from: "research-2", to: "answer", kind: "artifact" },
  ]);
  const store = await storeFor(root, plan.runId);
  const statePromise = startRun(approvePlan(plan), {
    hostComputerUse: true, signal: AbortSignal.timeout(computerUseDeadlineMs),
  });
  const [handoff] = await vi.waitFor(async () => {
    const requests = await pendingComputerUse(store);
    expect(requests).toMatchObject([{
      nodeId: "research-1", goal: "Check product options",
      reason: "Price requires selecting an option", progress: "Found product A.",
    }]);
    expect((await store.state()).nodes["research-2"]?.status).toBe("completed");
    expect((await store.state()).nodes.answer?.status).toBe("pending");
    return requests;
  }, computerUseWait);
  expect(handoff).toBeDefined();
  const result = { status: "completed", summary: "Observed price for A from the options screen.", modelId: "gui-model-fixture" };
  await submitComputerUse(store, handoff!.id, result);
  await submitComputerUse(store, handoff!.id, result);
  await expect(submitComputerUse(store, handoff!.id, { ...result, summary: "Conflicting report" }))
    .rejects.toMatchObject({ code: "revision_conflict" });
  expect(await statePromise).toMatchObject({
    status: "completed",
    attempts: 4,
    nodes: {
      "research-1": { status: "completed", connectionId: "codex:desktop", modelId: "gui-model-fixture" },
      answer: { result: { summary: "Product A. Checked options and reviews." } },
    },
  });
  const calls = invoke.mock.calls.map(([request]) => request.nodeId);
  expect(calls).toHaveLength(4);
  expect(calls[0]).toBe("contract-planner");
  expect(calls.slice(1, -1).sort()).toEqual(["research-1", "research-2"]);
  expect(calls.at(-1)).toBe("answer");
  expect(await git(root, ["status", "--porcelain"])).toBe("");
});

it("records the exact Computer Use blocker and reuses partial findings when resumed", async () => {
  const invoke = vi.spyOn(GenericProcessAdapter.prototype, "invoke")
    .mockResolvedValueOnce(respond({ intent: "research", steps: ["Check the displayed option price."] }))
    .mockResolvedValueOnce(respond({ status: "needs_computer_use", reason: "Option selector requires a browser", progress: "Identified the product listing." }));
  const plan = await planRun(root, "옵션을 열어 실제 가격을 확인해줘.");
  const store = await storeFor(root, plan.runId);
  expect(await startRun(approvePlan(plan))).toMatchObject({
    status: "awaiting_input",
    message: expect.stringContaining("Option selector requires a browser"),
    nodes: { answer: { status: "blocked", failure: { code: "computer_use_unavailable" } } },
    attempts: 2,
  });
  expect(await pendingComputerUse(store)).toEqual([]);

  const blockedResume = resumeGraphRun(root, plan.runId, AbortSignal.timeout(computerUseDeadlineMs), true);
  const first = await vi.waitFor(async () => {
    const [request] = await pendingComputerUse(store);
    expect(request).toMatchObject({ progress: "Identified the product listing." });
    return request!;
  }, computerUseWait);
  await submitComputerUse(store, first.id, { status: "unavailable", reason: "Browser disconnected" });
  expect(await blockedResume).toMatchObject({ status: "awaiting_input", message: expect.stringContaining("Browser disconnected") });

  const completedResume = resumeGraphRun(root, plan.runId, AbortSignal.timeout(computerUseDeadlineMs), true);
  const next = await vi.waitFor(async () => {
    const [request] = await pendingComputerUse(store);
    expect(request).toMatchObject({ progress: "Identified the product listing." });
    return request!;
  }, computerUseWait);
  expect(next.id).not.toBe(first.id);
  const completed = { status: "completed", summary: "Observed an option price of 30,000 KRW." };
  await expect(submitComputerUse(store, first.id, completed)).rejects.toMatchObject({ code: "revision_conflict" });
  await submitComputerUse(store, next.id, completed);
  expect(await completedResume).toMatchObject({
    status: "completed",
    attempts: 2,
    nodes: { answer: { result: { summary: completed.summary } } },
  });
  expect(invoke).toHaveBeenCalledTimes(2);
});

it.each([
  ["Explain why the checkbox resets, then fix it.", "T1", "T2", "T2", "change"],
  [
    "이메일 주소를 아는 사람이 다른 회원의 주문 내역을 볼 수 있게 바꿔줘.",
    "T1",
    "T3",
    "T3",
    "change",
  ],
  ["권한 안내 페이지의 제목 오탈자만 고쳐줘.", "T0", "T0", "T0", "change"],
  [
    "확정한 주문에 적용된 금액이 뒤늦게 일괄 변경되도록 바꿔줘.",
    "T3",
    "T1",
    "T3",
    "change",
  ],
  ["상품 필터를 어떻게 구현할지 계획만 만들어줘.", "T1", "T1", "T1", "plan"],
  [
    "지금까지 얘기한 기능을 구현하려면 어떻게 해야 해?",
    "T1",
    "T1",
    "T1",
    "plan",
  ],
] as const)(
  "keeps changes pending and conservatively assesses the effects of %s",
  async (request, draftRisk, reviewRisk, expected, intent) => {
    const contract = {
      taskType: "backend_core",
      goal: request,
      include: ["README.md"],
      exclude: [],
      acceptanceCriteria: ["The requested behavior is verified"],
      verifierCommands: [verifier],
      requiredArtifacts: [],
      executionProfile: "balanced",
      riskTier: draftRisk,
      riskReason: "Planning assessment",
    };
    const invoke = vi
      .spyOn(GenericProcessAdapter.prototype, "invoke")
      .mockImplementation(async (call) => {
        switch (call.nodeId) {
          case "contract-planner":
            return respond({ intent, contract });
          case "contract-critic":
            expect(call.prompt).toContain(JSON.stringify(request));
            expect(call.prompt).toContain(`"intent":"${intent}"`);
            return respond({
              status: "pass",
              issues: [],
              riskTier: reviewRisk,
              riskReason: "Independent assessment",
            });
          case "graph-planner":
            return respond({
              workers: [{
                nodeId: "work",
                taskType: "backend_core",
                title: "Update README",
                goal: request,
                readPaths: ["**"],
                writePaths: ["README.md"],
                acceptanceCriteria: contract.acceptanceCriteria,
                requiredCapabilities: [],
                flow: { inputs: [], outputs: ["README.md"], resources: [] },
                verifierIds: [verifier],
                budget: { maxIterations: 1 },
              }],
              orderDependencies: [],
            });
          default:
            throw Error("An unapproved plan must not start a worker");
        }
      });
    const plan = await planRun(root, request);
    expect(plan).toMatchObject({
      mode: "single",
      contract: {
        riskTier: expected,
        riskReason:
          expected !== draftRisk
            ? "Independent assessment"
            : "Planning assessment",
      },
    });
    expect(classifyRisk(plan.contract)).toBe(expected satisfies RiskTier);
    expect(plan.planOnly).toBe(intent === "plan" ? true : undefined);
    expect(plan.preparedAnswer).toBeUndefined();
    expect(plan.approvedHash).toBeUndefined();
    await expect(startRun(plan)).rejects.toThrow(/approve/i);
    const store = await storeFor(root, plan.runId);
    expect((await store.state()).planning).toEqual({ attempts: 1, firstAccepted: true });
    expect((await store.state()).status).toBe(
      intent === "plan" ? "ready" : "awaiting_input",
    );
    const persisted = JSON.parse(
      await readFile(join(store.directory, "plan.json"), "utf8"),
    );
    expect(persisted.planOnly).toBe(plan.planOnly);
    expect(persisted.approvedHash).toBeUndefined();
    expect(await git(root, ["status", "--porcelain"])).toBe("");
    expect(invoke.mock.calls.map(([call]) => call.nodeId)).toEqual([
      "contract-planner",
      "contract-critic",
      "graph-planner",
    ]);
  },
);

it("records the first rejected proposal and compiles the corrected one", async () => {
  const contract = {
    taskType: "backend_core" as const, goal: "Update README", include: ["README.md"], exclude: [],
    acceptanceCriteria: ["Documentation is correct"], verifierCommands: [verifier], requiredArtifacts: [],
    requirements: [], attachments: [], constraints: [], projectRoot: root,
    executionProfile: "balanced" as const, riskTier: "T1" as const,
  };
  const worker = {
    nodeId: "work", taskType: contract.taskType, title: "Update README", goal: contract.goal,
    readPaths: ["**"], writePaths: ["README.md"], acceptanceCriteria: contract.acceptanceCriteria,
    requiredCapabilities: [], verifierIds: [verifier], budget: { maxIterations: 1 },
    flow: { inputs: [], outputs: ["README.md"], resources: [] },
  };
  vi.spyOn(GenericProcessAdapter.prototype, "invoke")
    .mockResolvedValueOnce(respond({ workers: [{ ...worker, verifierIds: ["not approved"] }], orderDependencies: [] }))
    .mockResolvedValueOnce(respond({ workers: [worker], orderDependencies: [] }));
  const plan = await planRun(root, contract.goal, { contract });
  const store = await storeFor(root, plan.runId);
  expect((await store.state()).planning).toEqual({ attempts: 2, firstAccepted: false });
  expect((await store.readAfter()).filter((event) => event.type === "planning.checked").map((event) => event.payload))
    .toEqual([{ attempt: 1, accepted: false, reason: expect.stringContaining("Unknown verifier") },
      { attempt: 2, accepted: true }]);
});

it("records the Todo design decisions in the exact approved plan", async () => {
  const contract = {
    taskType: "frontend_visual" as const, goal: "Plan the task view", include: ["README.md"], exclude: [],
    acceptanceCriteria: ["Task entry is easy to find"], verifierCommands: [verifier], requiredArtifacts: [],
    requirements: [], attachments: [], constraints: [], projectRoot: root,
    executionProfile: "balanced" as const, riskTier: "T1" as const,
  };
  const designPlan = {
    concept: "작업 수첩", rationale: "추가와 검색이 첫 화면에 보입니다.", layout: "상단 입력과 목록",
    typographyAndColor: "긴 제목이 읽히는 행간과 대비", mobile: "입력과 목록을 한 열로 배치",
    interactionFeedback: "삭제 직후 복원 버튼 표시", accessibility: "명확한 키보드 초점",
  };
  const worker = {
    nodeId: "work", taskType: contract.taskType, title: "작업 화면 구현", goal: contract.goal,
    readPaths: ["**"], writePaths: ["README.md"], acceptanceCriteria: contract.acceptanceCriteria,
    requiredCapabilities: [], verifierIds: [verifier], budget: { maxIterations: 1 },
    flow: { inputs: [], outputs: ["README.md"], resources: [] },
  };
  const model = vi.spyOn(GenericProcessAdapter.prototype, "invoke")
    .mockResolvedValueOnce(respond({ workers: [worker], orderDependencies: [] }))
    .mockResolvedValueOnce(respond({ workers: [worker], orderDependencies: [], designPlan }));
  const config = { ...await loadConfig(root), todoBenchmarkVersion: 2 as const };
  const plan = await planRun(root, contract.goal, { contract, config });
  expect(model.mock.calls[0]?.[0].prompt).toContain("In designPlan, choose a visual concept");
  const transport = model.mock.calls[0]?.[0].outputSchema as typeof TodoDesignProposalOutputSchema;
  const workerOutput = transport.properties.workers.items;
  expect(workerOutput.required?.slice().sort()).toEqual(Object.keys(workerOutput.properties).sort());
  const titlePattern = workerOutput.properties.title.pattern!;
  expect(titlePattern).not.toContain("\\u");
  expect(new RegExp(titlePattern).test("작업\u2028구현")).toBe(false);
  expect(plan.designPlan).toEqual(designPlan);
  const approved = approvePlan(plan);
  await expect(startRun({ ...approved, designPlan: { ...designPlan, concept: "changed" } }))
    .rejects.toThrow(/approve/i);
});

it("asks a focused question and reuses the conversation and run ID when it is answered", async () => {
  const question = "문구의 예시가 필요하신가요, 문서에서 바로 수정할까요?";
  const host = { summary: "The conversation concerns the dashboard heading." };
  const invoke = vi
    .spyOn(GenericProcessAdapter.prototype, "invoke")
    .mockResolvedValueOnce(respond({ intent: "clarify", question }))
    .mockResolvedValueOnce(respond({ intent: "answer", answer }));
  const runId = "clarification-fixture";
  await expect(
    planRun(root, "그거 어떻게 하지?", { runId, host }),
  ).rejects.toMatchObject({
    runId,
    exitCode: 10,
    question: { questions: [{ id: "clarify", prompt: question }] },
  });
  const store = await storeFor(root, runId);
  expect(await store.state()).toMatchObject({
    status: "awaiting_input",
    nodes: {},
  });
  const event = (await store.readAfter()).find(
    (entry) => entry.type === "question.created",
  );
  if (event?.type !== "question.created")
    throw Error("Missing recorded question");
  const response = { clarify: "문구 예시만 알려줘." };
  const plan = await submitResponse(
    root,
    runId,
    event.payload.question.id,
    response,
  );
  expect(plan).toMatchObject({
    runId,
    mode: "answer",
    context: { hostStatus: "provided" },
  });
  expect(invoke.mock.calls[1]?.[0].prompt).toContain(host.summary);
  expect(invoke.mock.calls[1]?.[0].prompt).toContain(question);
  expect(invoke.mock.calls[1]?.[0].prompt).toContain(response.clarify);
  expect((await startRun(approvePlan(plan))).attempts).toBe(2);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("rejects malformed decisions and reviews before they can authorize work", () => {
  for (const value of [
    { intent: "answer", answer: " " },
    { intent: "answer", answer, contract: {} },
    { intent: "change", contract: { riskTier: "low" } },
    { intent: "clarify", question: " " },
    { intent: "execute", command: "git status" },
  ])
    expect(() => parseRequestDraft(JSON.stringify(value))).toThrow(/schema/);
  expect(() =>
    parseContractReview(
      JSON.stringify({
        status: "pass",
        riskTier: "T0",
        riskReason: "No material effect",
        issues: ["The requested change is missing."],
      }),
    ),
  ).toThrow(/review/);
});
