import { execFile } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, readdir, stat, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const exec = promisify(execFile);
const npmCli = process.env.npm_execpath;
const runNpm = async (args, options) =>
  npmCli
    ? await exec(process.execPath, [npmCli, ...args], options)
    : await exec("npm", args, options);
const source = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const value = (flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const expectedVersion = value("--expected-version") ?? JSON.parse(await readFile(join(source, "package.json"), "utf8")).version;
const temp = await mkdtemp(join(tmpdir(), "ralph-pack-smoke-"));
const project = join(temp, "project");
await import("node:fs/promises").then(({ mkdir }) => mkdir(project));

let archive = value("--archive");
if (value("--archive-dir")) {
  const dir = resolve(value("--archive-dir"));
  const files = (await readdir(dir)).filter((name) => name.endsWith(".tgz"));
  if (files.length !== 1) throw new Error("Expected exactly one release archive");
  archive = join(dir, files[0]);
}
if (!archive && !value("--package")) {
  await runNpm(["pack", "--pack-destination", temp], { cwd: source });
  archive = join(temp, (await readdir(temp)).find((name) => name.endsWith(".tgz")) ?? "missing.tgz");
}
archive = value("--package") ?? resolve(archive);
if (!archive) throw new Error("npm pack archive가 생성되지 않았습니다.");
await runNpm(["init", "-y"], { cwd: project });
await runNpm(["install", archive], { cwd: project });
await exec("git", ["init"], { cwd: project });
await exec("git", ["config", "user.email", "ralph@example.invalid"], {
  cwd: project,
});
await exec("git", ["config", "user.name", "Ralph Smoke"], { cwd: project });
await writeFile(join(project, ".gitignore"), "node_modules/\n", "utf8");
await exec("git", ["add", "package.json", "package-lock.json", ".gitignore"], {
  cwd: project,
});
await exec("git", ["commit", "-m", "baseline"], { cwd: project });
const binary = join(
  project,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "ralph.cmd" : "ralph",
);
await stat(binary);
const cli = join(
  project,
  "node_modules",
  "@worldclasscitizen",
  "ralph",
  "dist",
  "cli.js",
);
const cliOptions = {
  cwd: temp,
  timeout: 35_000,
  env: {
    ...process.env,
    RALPH_CONFIG_HOME: join(temp, "ralph-config"),
    RALPH_CATALOG_URL: "http://127.0.0.1:1/catalog.json",
  },
};
const ralph = (...args) =>
  exec(process.execPath, [cli, ...args, "--project", project], cliOptions);
const ralphWithInput = (input, ...args) => {
  const pending = ralph(...args);
  pending.child.stdin.end(input);
  return pending;
};
const version = await exec(process.execPath, [cli, "--version"], {
  cwd: project,
});
if (version.stdout.trim() !== expectedVersion)
  throw new Error("설치된 binary 버전이 올바르지 않습니다.");
await ralph("init", "--json");
await stat(join(project, ".git", "ralph", "config.json"));
for (const forbidden of [".ralph", ".antigravity", "PROMPT.md"]) {
  try {
    await stat(join(project, forbidden));
    throw new Error(
      `프로젝트 루트에 금지된 제어 파일이 생성되었습니다: ${forbidden}`,
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("프로젝트 루트"))
      throw error;
  }
}
process.stdout.write(
  `OK: npm archive ${archive} 설치와 Git 내부 상태 초기화를 확인했습니다.\n`,
);

const installed = join(project, "node_modules", "@worldclasscitizen", "ralph");
for (const asset of ["app.js", "styles.css", "elk.bundled.js", "index.html"])
  await stat(join(installed, "assets", "dashboard", asset));
const { startDashboard } = await import(
  pathToFileURL(join(installed, "dist", "dashboard.js")).href
);
const dashboard = await startDashboard(project, { port: 0 });
try {
  const html = await fetch(dashboard.url).then((r) => r.text());
  if (!html.includes("app.js"))
    throw new Error("Packaged dashboard entry missing");
  const script = await fetch(dashboard.url + "app.js");
  if (!script.ok || (await script.text()).length < 1000)
    throw new Error("Packaged dashboard script missing");
} finally {
  dashboard.server.closeAllConnections();
  await new Promise((r) => dashboard.server.close(r));
}
console.log(
  "OK: Installed package serves its bundled dashboard without frontend dependencies",
);

const library = await import(pathToFileURL(join(installed, "dist/index.js")).href);
const { saveConfig } = await import(pathToFileURL(join(installed, "dist/state.js")).href);
const mock = join(temp, "mock-agent.mjs");
await writeFile(mock, await readFile(join(source, "tests/fixtures/mock-agent.mjs")));
const config = JSON.parse(await readFile(join(project, ".git/ralph/config.json"), "utf8"));
const route = { connectionId: "installed-mock", provider: "mock", modelId: "mock-1", displayName: "Installed fixture", score: 0, source: "override" };
config.connections = [{ id: route.connectionId, adapter: "generic-process", provider: "mock", enabled: true, mode: "process", command: [process.execPath, mock] }];
config.routes = Object.fromEntries(["backend_core", "planning_architecture", "critic", "worker", "adjudicator", "contractPlanner"].map(role => [role, [route]]));
config.routePolicies = {}; config.overrides = {};
config.verifierCommands = ["node -e \"require('node:assert/strict').equal(require('node:fs').readFileSync('ralph-smoke.txt','utf8').trim(),'ok')\"", "git diff --check"];
await saveConfig(project, config);
const contract = library.validateContract({ taskType: "backend_core", goal: "Create installed smoke artifact", include: ["ralph-smoke.txt"], exclude: [".git/**"], acceptanceCriteria: ["Artifact contains ok"], requiredArtifacts: ["ralph-smoke.txt"], verifierCommands: config.verifierCommands }, project);
const plan = await library.planRun(project, contract.goal, { contract, mode: "single" });
const state = await library.startRun(library.approvePlan(plan));
if (state.status !== "completed") throw new Error(`Installed graph failed: ${state.message}`);
if ((await readFile(join(project, "ralph-smoke.txt"), "utf8")).trim() !== "ok") throw new Error("Installed artifact mismatch");
console.log("OK: Installed public API completed, verified and integrated a mock graph without model calls");

// Exercise a fresh write through the installed CLI and its detached supervisor.
const git = async (...args) => (await exec("git", args, { cwd: project })).stdout.trim();
await git("rm", "ralph-smoke.txt");
await git("commit", "-m", "Restore the clean fixture for the CLI run");
const cliBase = await git("rev-parse", "HEAD");
const request = "Create a verified smoke artifact";
await assert.rejects(ralph("run", "--yes", request), { code: 10 });
const contextPath = join(temp, "context.json");
await writeFile(contextPath, JSON.stringify({ summary: "The host requested a smoke artifact." }));
const planned = JSON.parse((await ralph("plan", request, "--mode", "single", "--host-context", contextPath, "--json")).stdout);
assert.equal(planned.context.hostStatus, "provided");
assert.equal(planned.context.sources.find((row) => row.kind === "host")?.content, "The host requested a smoke artifact.");
assert.deepEqual(planned.graph.nodes.map((node) => node.kind), ["worker", "integrate", "validate"]);
await assert.rejects(ralph("run", "--plan", planned.runId), (error) => {
  assert.equal(error.code, 10);
  assert.equal(JSON.parse(error.stdout).status, "awaiting_input");
  return true;
});
assert.equal(await git("rev-parse", "HEAD"), cliBase);
await assert.rejects(readFile(join(project, "ralph-smoke.txt")), { code: "ENOENT" });
const transcript = (await ralph("run", "--plan", planned.runId, "--yes", "--events", "ndjson")).stdout
  .trim().split(/\r?\n/).map((row) => JSON.parse(row));
const completed = transcript.pop();
assert.equal(completed.status, "completed");
assert.ok(transcript.some((event) => event.type === "evidence.saved"));
assert.ok(transcript.every((event, i) => i === 0 || event.seq === transcript[i - 1].seq + 1));
assert.equal(JSON.parse((await ralph("status", planned.runId, "--json")).stdout).status, "completed");
assert.match((await ralph("graph", "show", planned.runId, "--format", "mermaid")).stdout, /work --> integrate/);
const detail = JSON.parse((await ralph("explain", planned.runId, "--node", "work")).stdout);
assert.equal(detail.state.status, "completed");
assert.ok(detail.state.result.evidenceIds.length > 0);
assert.equal((await readFile(join(project, "ralph-smoke.txt"), "utf8")).trim(), "ok");
assert.equal(await git("rev-list", "--count", `${cliBase}..HEAD`), "1");
assert.equal(await git("status", "--porcelain"), "");
console.log("OK: Installed CLI plans, requires exact approval, streams events, and delivers verified changes");

const afterWrite = await git("rev-parse", "HEAD");
const answerPlan = JSON.parse((await ralphWithInput("Explain the completed fixture", "plan", "--stdin", "--mode", "answer", "--json")).stdout);
assert.equal(answerPlan.context.hostStatus, "unavailable");
assert.deepEqual(answerPlan.graph.nodes.map((node) => node.kind), ["read"]);
const answer = JSON.parse((await ralphWithInput(JSON.stringify(answerPlan), "run", "--plan-stdin", "--yes")).stdout);
assert.equal(answer.status, "completed");
assert.equal(answer.nodes.answer.result.summary, "The fixture produces a verified artifact.");
assert.equal(await git("rev-parse", "HEAD"), afterWrite);
assert.equal(await git("status", "--porcelain"), "");
console.log("OK: Installed CLI accepts request and plan JSON from stdin and keeps read-only answers out of Git");

config.connections[0].command = [process.execPath, mock, "--fixture-auto-answer"];
await saveConfig(project, config);
const automatic = JSON.parse((await ralph("run", "식당에서 카드 결제를 했는데 만 원이 더 나왔어. 어떡하지?")).stdout);
assert.equal(automatic.status, "completed");
assert.equal(automatic.attempts, 1);
assert.deepEqual(Object.keys(automatic.nodes), ["answer"]);
assert.equal(automatic.nodes.answer.result.summary, "영수증을 확인하고 매장에 차액 정정을 문의하세요.");
assert.equal(await git("rev-parse", "HEAD"), afterWrite);
assert.equal(await git("status", "--porcelain"), "");
console.log("OK: Installed CLI classifies and answers a Korean question in one model call");

config.connections[0].command = [process.execPath, mock, "--fixture-research"];
await saveConfig(project, config);
const research = JSON.parse((await ralph("plan", "상품 옵션의 가격과 공개 리뷰를 확인해줘.")).stdout);
assert.equal(research.research, true);
const researching = ralph("run", "--plan", research.runId, "--host-computer-use");
void researching.catch(() => {});
try {
  const deadline = Date.now() + 8_000;
  let handoff;
  while (Date.now() < deadline) {
    const pending = JSON.parse((await ralph("computer-use", research.runId)).stdout);
    const other = JSON.parse((await ralph("explain", research.runId, "--node", "research-2")).stdout);
    if (pending.length && other.state?.status === "completed") {
      [handoff] = pending;
      break;
    }
    await delay(100);
  }
  assert.equal(handoff?.nodeId, "research-1");
  assert.equal(handoff?.progress, "Located product A");
  await ralphWithInput(
    JSON.stringify({ status: "completed", summary: "Observed price: 32,000 KRW" }),
    "computer-use", research.runId, "--request", handoff.id, "--stdin",
  );
  const result = JSON.parse((await researching).stdout);
  assert.equal(result.status, "completed");
  assert.equal(result.attempts, 4);
  assert.equal(result.nodes["research-1"].connectionId, "codex:desktop");
  assert.match(result.nodes.answer.result.summary, /32,000 KRW and is rated 4 out of 5/);
  assert.equal(await git("rev-parse", "HEAD"), afterWrite);
} catch (error) {
  await ralph("stop", research.runId).catch(() => {});
  await researching.catch(() => {});
  throw error;
}
console.log("OK: Installed CLI hands off one research node to a host fixture while independent work completes");

await git("rm", "ralph-smoke.txt");
await git("commit", "-m", "Restore the clean fixture for plan-only verification");
const planOnlyBase = await git("rev-parse", "HEAD");
config.connections[0].command = [process.execPath, mock, "--fixture-plan-only"];
await saveConfig(project, config);
const planOnly = JSON.parse((await ralph("run", "이 작업을 어떻게 구현할지 계획만 만들어줘. 구현은 나중에 할게.")).stdout);
assert.equal(planOnly.planOnly, true);
assert.equal(planOnly.approvedHash, undefined);
assert.deepEqual(planOnly.graph.nodes.map((node) => node.kind), ["worker", "integrate", "validate"]);
assert.equal(JSON.parse((await ralph("status", planOnly.runId)).stdout).status, "ready");
const eventsBefore = (await ralph("logs", planOnly.runId)).stdout.trim().split(/\r?\n/).map((row) => JSON.parse(row));
assert.deepEqual(eventsBefore.filter((event) => event.type === "invocation.started").map((event) => event.payload.nodeId),
  ["contract-planner", "contract-critic", "graph-planner"]);
assert.equal(await git("rev-parse", "HEAD"), planOnlyBase);
assert.equal(await git("status", "--porcelain"), "");
await assert.rejects(readFile(join(project, "ralph-smoke.txt")), { code: "ENOENT" });
await assert.rejects(ralph("run", "--plan", planOnly.runId), { code: 10 });
const delivered = JSON.parse((await ralph("run", "--plan", planOnly.runId, "--yes")).stdout);
assert.equal(delivered.runId, planOnly.runId);
assert.equal(delivered.status, "completed");
const eventsAfter = (await ralph("logs", planOnly.runId)).stdout.trim().split(/\r?\n/).map((row) => JSON.parse(row));
assert.deepEqual(eventsAfter.filter((event) => event.type === "invocation.started" &&
  ["contract-planner", "contract-critic", "graph-planner"].includes(event.payload.nodeId)), eventsBefore.filter((event) =>
  event.type === "invocation.started"));
assert.equal((await readFile(join(project, "ralph-smoke.txt"), "utf8")).trim(), "ok");
assert.equal(await git("rev-list", "--count", `${planOnlyBase}..HEAD`), "1");
console.log("OK: A plan-only request saves the plan, and later approval runs it without replanning");
