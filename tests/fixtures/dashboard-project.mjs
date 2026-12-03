import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { git } from "../../dist/workspace/manager.js";
import { saveConfig } from "../../dist/state.js";
import { validateContract } from "../../dist/contracts.js";
import { singleGraph } from "../../dist/graph/compiler.js";
import { planRun } from "../../dist/nodes/planner.js";
import { approvePlan } from "../../dist/interaction/approval.js";

const mockAgent = fileURLToPath(new URL("./mock-agent.mjs", import.meta.url));
const roles = [
  "planning_architecture",
  "frontend_visual",
  "backend_core",
  "tdd_debugging",
  "static_review",
  "delivery_evidence",
  "contractPlanner",
  "critic",
  "metaPrompter",
  "adjudicator",
  "worker",
  "router",
];

export async function dashboardProject({
  holdRight = false,
  repair = false,
  playbookRetry = false,
  question = false,
  riskTier,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "ralph-ui-fixture-"));
  const remove = () => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  try {
    await git(root, ["init"]);
    await git(root, ["config", "user.email", "test@example.invalid"]);
    await git(root, ["config", "user.name", "Test"]);
    await writeFile(join(root, "README.md"), "Fixture\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "baseline"]);

    const checkpoint = join(root, ".git", "ralph", "browser-checkpoint");
    const route = {
      connectionId: "mock:process",
      provider: "mock",
      modelId: "mock-1",
      displayName: "Mock fixture",
      reasoningEffort: "high",
      score: 100,
      source: "override",
    };
    const firstId = repair ? "left" : "work";
    const firstFile = repair ? "left.txt" : "ralph-smoke.txt";
    const checkFirst = `node -e "require('fs').accessSync('${firstFile}')"`;
    const checkRight = `node -e "require('fs').accessSync('right.txt')"`;
    const commands = [checkFirst, checkRight, "git diff --check"];
    if (repair)
      commands.push(
        `node -e "require('node:assert/strict').equal(require('fs').readFileSync('left.txt','utf8').trim(),'ok')"`,
      );
    const connection = {
      id: route.connectionId,
      adapter: "generic-process",
      provider: "mock",
      enabled: true,
      mode: "process",
      command: [process.execPath, mockAgent, ...(playbookRetry ? ["--fixture-playbook-retry", checkpoint] : []),
        ...(question ? ["--fixture-auto-clarify", "--fixture-plan-only"] : [])],
    };
    const connections = [connection];
    const routes = Object.fromEntries(roles.map((role) => [role, [route]]));
    if (holdRight) {
      connections.push({
        ...connection,
        id: "mock:held-worker",
        command: [...connection.command, checkpoint],
      });
      routes.tdd_debugging = [{ ...route, connectionId: "mock:held-worker" }];
    }
    await saveConfig(root, {
      schemaVersion: 1,
      projectRoot: root,
      preset: "balanced",
      initializedAt: new Date().toISOString(),
      connections,
      routes,
      overrides: {},
      verifierCommands: commands,
      catalogVersion: 2,
    });

    async function plan(goal = "Build a verified artifact") {
      const contract = validateContract(
        {
          taskType: "backend_core",
          ...(riskTier ? { riskTier } : {}),
          ...(playbookRetry ? { playbook: "feature" } : {}),
          goal,
          include: [firstFile, "right.txt"],
          exclude: [".git/**"],
          acceptanceCriteria: ["Artifact exists and checks pass"],
          verifierCommands: commands,
          requiredArtifacts: [firstFile, "right.txt"],
        },
        root,
      );
      const graph = singleGraph("fixture-proposal", {
        taskType: contract.taskType,
        goal: contract.goal,
        readPaths: ["**"],
        writePaths: [firstFile],
        acceptanceCriteria: ["Artifact exists"],
        requiredCapabilities: [],
        inputArtifacts: [],
        verifierIds: [checkFirst],
        budget: { maxIterations: 6 },
      });
      graph.nodes[0].nodeId = firstId;
      graph.edges[0].from = firstId;
      graph.nodes.splice(1, 0, {
        ...graph.nodes[0],
        nodeId: "right",
        taskType: holdRight ? "tdd_debugging" : contract.taskType,
        writePaths: ["right.txt"],
        verifierIds: [checkRight],
      });
      graph.edges.push({ from: "right", to: "integrate", kind: "artifact" });
      graph.nodes.find((node) => node.kind === "validate").verifierIds =
        commands;
      return approvePlan(await planRun(root, goal, { contract, graph }));
    }
    return { root, checkpoint, plan, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}
