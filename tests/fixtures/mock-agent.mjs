#!/usr/bin/env node
import { stat, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input.trim());
function rubric(label) {
  const lines = request.prompt.split("\n");
  const line = lines.indexOf(label);
  if (line < 0) throw new Error(`Missing fixture rubric ${label}`);
  return JSON.parse(lines[line + 1]);
}
const contract = {
  taskType: "backend_core",
  goal: "Create a smoke artifact",
  include: ["ralph-smoke.txt"],
  exclude: [".git/**"],
  requirements: ["Write the artifact"],
  acceptanceCriteria: ["ralph-smoke.txt exists"],
  verifierCommands: [
    `node -e "require('fs').accessSync('ralph-smoke.txt')"`,
    "git diff --check",
  ],
  requiredArtifacts: ["ralph-smoke.txt"],
  attachments: [],
  constraints: [],
  executionProfile: "balanced",
  riskTier: "T1",
  riskReason: "Writes a single local fixture file.",
};
const planOnly = process.argv.includes("--fixture-plan-only");
const research = process.argv.includes("--fixture-research");
let text = "";
if (research) {
  const replies = {
    "contract-planner": { intent: "research", steps: ["Check product options", "Find a public review"] },
    "research-1": { status: "needs_computer_use", reason: "The option price requires a screen check", progress: "Located product A" },
    "research-2": { status: "completed", summary: "Public review: 4 out of 5" },
    answer: { status: "completed", summary: "Product A costs 32,000 KRW and is rated 4 out of 5." },
  };
  if (request.nodeId === "answer" &&
    !["Observed price: 32,000 KRW", "Public review: 4 out of 5"].every((finding) => request.prompt.includes(finding)))
    throw new Error("The answer needs both supporting reports");
  text = JSON.stringify(replies[request.nodeId]);
} else if (request.nodeId === "answer") {
  text = "The fixture produces a verified artifact.";
} else if (request.nodeId === "graph-planner" && planOnly) {
  const work = {
    nodeId: "work",
    kind: "worker",
    generation: 0,
    taskType: contract.taskType,
    title: "Write smoke artifact",
    goal: contract.goal,
    readPaths: ["**"],
    writePaths: contract.include,
    acceptanceCriteria: contract.acceptanceCriteria,
    requiredCapabilities: [],
    inputArtifacts: [],
    flow: { inputs: [], outputs: ["ralph-smoke.txt"], resources: [] },
    verifierIds: contract.verifierCommands,
    budget: { maxIterations: 1 },
  };
  text = JSON.stringify({
    schemaVersion: 1,
    runId: request.runId,
    revision: 1,
    reason: "initial",
    nodes: [
      work,
      { ...work, nodeId: "integrate", kind: "integrate", writePaths: [], flow: undefined },
      { ...work, nodeId: "validate", kind: "validate", writePaths: [], flow: undefined },
    ],
    edges: [
      { from: "work", to: "integrate", kind: "artifact" },
      { from: "integrate", to: "validate", kind: "artifact" },
    ],
  });
} else if (request.role === "contractPlanner") {
  const automatic = request.prompt.includes("\nRequest JSON Schema:\n");
  text = JSON.stringify(
    automatic
      ? process.argv.includes("--fixture-auto-clarify") && !request.prompt.includes("Clarification answers:")
        ? { intent: "clarify", question: "알림을 언제 보여줄까요?", options: [
          "항상 표시", "중요한 알림만 표시", "설정에서 직접 선택",
        ] }
        : process.argv.includes("--fixture-auto-answer")
        ? {
            intent: "answer",
            answer: "영수증을 확인하고 매장에 차액 정정을 문의하세요.",
          }
        : { intent: planOnly ? "plan" : "change", contract }
      : contract,
  );
} else if (request.nodeId === "contract-critic") {
  text = JSON.stringify({
    status: "pass",
    issues: [],
    riskTier: "T1",
    riskReason: "The checked change is confined to the fixture.",
  });
} else if (request.nodeId === "ralph-convention-review") {
  const index = process.argv.indexOf("--fixture-convention-source");
  text = JSON.stringify({
    findings: index < 0 ? [] : [{
      path: "update.mjs",
      rulePath: process.argv[index + 1],
      detail: "Line 1 uses a default export where the cited source uses named exports.",
    }],
  });
} else if (request.role === "critic" || request.role === "adjudicator") {
  const retryIndex = process.argv.indexOf("--fixture-playbook-retry");
  if (request.nodeId === "work" && request.role === "critic" && retryIndex >= 0) {
    const checkpoint = process.argv[retryIndex + 1];
    if (!(await stat(checkpoint + ".started").catch(() => undefined))) {
      await writeFile(checkpoint + ".started", "");
      const deadline = Date.now() + 20_000;
      while (!(await stat(checkpoint).catch(() => undefined))) {
        if (Date.now() >= deadline) throw new Error("Fixture checkpoint timed out");
        await delay(25);
      }
      process.stdout.write(JSON.stringify({ text: "invalid review", exitCode: 0 }) + "\n");
      process.exit(0);
    }
  }
  const base = rubric("공통 rubric:");
  const task = rubric("작업별 rubric:");
  text = JSON.stringify({
    criteria: [...base.criteria, ...task.criteria].map(({ id }) => ({
      id,
      level: "complete",
      evidence: ["mock evidence"],
    })),
    hardGates: [...base.hardGates, ...task.hardGates].map(({ id }) => ({
      id,
      status: "pass",
      evidence: ["mock evidence"],
    })),
    findings: [],
  });
} else if (request.role === "router") {
  text = JSON.stringify({
    connectionId: "mock:process",
    modelId: "mock-1",
    reasoningEffort: "high",
    sessionPolicy: "fresh",
    rationale: "Use the only verified candidate.",
  });
} else if (request.role === "metaPrompter") {
  text = JSON.stringify({
    workerInstructions: "Write ralph-smoke.txt.",
    guardrailCandidate: "",
  });
} else if (request.role === "worker") {
  if (request.nodeId === "left") await writeFile("left.txt", "initial\n");
  else if (request.nodeId === "right") {
    const revised = request.prompt.includes("Use the revised label");
    await writeFile("right.txt", revised ? "revised\n" : "ok\n");
    const checkpoint = process.argv[2];
    if (checkpoint && !checkpoint.startsWith("--") && !revised) {
      await writeFile(checkpoint + ".started", "");
      const deadline = Date.now() + 20_000;
      while (!(await stat(checkpoint).catch(() => undefined))) {
        if (Date.now() >= deadline)
          throw new Error("Fixture checkpoint timed out");
        await delay(25);
      }
    }
  } else if (request.nodeId === "repair") await writeFile("left.txt", "ok\n");
  else if (request.writePaths?.includes("update.mjs")) await writeFile("update.mjs", "export default 'ok';\n");
  else await writeFile("ralph-smoke.txt", "ok\n");
  text = "ralph-smoke.txt를 작성했습니다.";
}
process.stdout.write(
  `${JSON.stringify({ text, exitCode: 0, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } })}\n`,
);
