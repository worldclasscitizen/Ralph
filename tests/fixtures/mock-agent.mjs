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
let text = "";
if (request.nodeId === "answer") {
  text = "The fixture produces a verified artifact.";
} else if (request.role === "contractPlanner") {
  text = JSON.stringify({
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
  });
} else if (request.nodeId === "contract-critic") {
  text = JSON.stringify({
    status: "pass",
    issues: [],
    evidence: ["The mock contract is bounded and verifiable."],
  });
} else if (request.role === "critic" || request.role === "adjudicator") {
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
    if (checkpoint && !revised) {
      await writeFile(checkpoint + ".started", "");
      const deadline = Date.now() + 20_000;
      while (!(await stat(checkpoint).catch(() => undefined))) {
        if (Date.now() >= deadline) throw new Error("Fixture checkpoint timed out");
        await delay(25);
      }
    }
  }
  else if (request.nodeId === "repair") await writeFile("left.txt", "ok\n");
  else await writeFile("ralph-smoke.txt", "ok\n");
  text = "ralph-smoke.txt를 작성했습니다.";
}
process.stdout.write(
  `${JSON.stringify({ text, exitCode: 0, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } })}\n`,
);
