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
import { singleGraph } from "../src/graph/compiler.js";
import { planRun } from "../src/nodes/planner.js";
import { classifyRisk } from "../src/policy.js";
import { GenericProcessAdapter } from "../src/providers/api.js";
import { startRun, storeFor } from "../src/runtime/supervisor.js";
import { saveConfig } from "../src/state.js";
import { TASK_TYPES, type ProjectConfig, type RiskTier } from "../src/types.js";
import { git } from "../src/workspace/manager.js";

const route = {
  connectionId: "mock:process",
  provider: "mock",
  modelId: "model-fixture",
  displayName: "Model fixture",
  score: 100,
  source: "override",
} as const;
const verifier = "git diff --check";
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
            return respond(
              singleGraph(call.runId, {
                taskType: "backend_core",
                goal: request,
                readPaths: ["**"],
                writePaths: ["README.md"],
                acceptanceCriteria: contract.acceptanceCriteria,
                requiredCapabilities: [],
                inputArtifacts: [],
                verifierIds: [verifier],
                budget: { maxIterations: 1 },
              }),
            );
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
