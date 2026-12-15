import { RunStore } from "./storage/run-store.js";
import { planRun } from "./nodes/planner.js";
import { approvePlan } from "./interaction/approval.js";
import { startRun } from "./runtime/supervisor.js";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, release, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { approveContract, validateContract } from "./contracts.js";
import { executeContract } from "./orchestrator.js";
import { ensureState, loadConfig, saveConfig } from "./state.js";
import type { RiskTier, TaskContract, TaskType } from "./types.js";
import { makeId, now, RalphError, readJson, redact, runCommand, writeJson } from "./util.js";
import { todoBenchmarkRouting } from "./gateway/benchmark-routing.js";
import { sessionCost } from "./gateway/session-cost.js";
import { registerProject } from "./registry.js";
import { DEFAULT_BUDGET, digest, type EventEnvelope } from "./graph/schema.js";
import { preflightTodoBrowser, TODO_BROWSER_V3, TODO_BROWSER_V4 } from "./runtime/quality.js";
import { writeBenchmarkHistory } from "./benchmark-history.js";
import { reviewTodoDesign, type TodoDesignResult } from "./benchmark-design.js";
import { isPlaybook } from "./playbooks.js";
import type { TodoUsabilityReview } from "./benchmark-usability.js";

const DEFAULT_SUITE = fileURLToPath(
  new URL("../assets/benchmarks/quality-suite.json", import.meta.url),
);
const TODO_SUITE = fileURLToPath(new URL("../assets/benchmarks/todo-suite.json", import.meta.url));
const TODO_V2 = fileURLToPath(new URL("../assets/benchmarks/todo-v2.json", import.meta.url));
const TODO_V4 = fileURLToPath(new URL("../assets/benchmarks/todo-v4.json", import.meta.url));
const TODO_V3 = fileURLToPath(new URL("../assets/benchmarks/todo-v3.json", import.meta.url));
const TODO_ORACLE = fileURLToPath(new URL("../assets/benchmarks/todo-oracle.mjs", import.meta.url));

export interface BenchmarkCase {
  id: string;
  taskType: TaskType;
  difficulty: "low" | "medium" | "high" | "critical";
  riskTier: RiskTier;
  request: string;
  acceptanceCriteria: string[];
  seedFiles: Record<string, string>;
  verifierCommands: string[];
  hiddenVerifierCommands: string[];
  frozenInvariants?: string[];
  routing?: "todo";
  todoVersion?: 2 | 3 | 4;
  playbook?: TaskContract["playbook"];
  playbookProof?: TaskContract["playbookProof"];
  premiseProbe?: TaskContract["premiseProbe"];
}

export interface BenchmarkSuite {
  schemaVersion: 1;
  name: string;
  cases: BenchmarkCase[];
}

export interface BenchmarkObservation {
  caseId: string;
  repetition: number;
  qualifiedSuccess: boolean;
  ralphStatus: string;
  hiddenVerifierPassed: boolean;
  score?: number;
  iterations: number;
  durationMs: number;
  totalTokens?: number;
  estimatedCostUsd?: number;
  costBasis?: "provider" | "reference";
  sessionId?: string;
  projectRoot?: string;
  pricedCalls?: number;
  modelCalls?: number;
  planning?: import("./graph/schema.js").GraphRunState["planning"];
  benchmarkChecks?: unknown;
  design?: TodoDesignResult;
  deliveredHead?: string;
  failure?: { stage: BenchmarkStage; reason: string };
  timingsMs?: Partial<Record<BenchmarkStage, number>>;
  routes?: Array<{ role: string; connectionId: string; modelId: string; attempts: number; failed: number }>;
}

type BenchmarkStage = "preflight" | "setup" | "planning" | "execution" | "checks" | "design";

export interface BenchmarkResult {
  schemaVersion: 1;
  id: string;
  suite: string;
  startedAt: string;
  endedAt: string;
  repetitions: number;
  arena?: true;
  conditions?: {
    workloadHash: string;
    settingsHash: string;
    lowDifficultyCases: string[];
  };
  outputDirectory?: string;
  usabilityReviews?: TodoUsabilityReview[];
  usabilityStatus?: "pending" | "recorded" | "not_delivered";
  progress?: { stage: BenchmarkStage; updatedAt: string; caseId?: string; repetition?: number };
  observations: BenchmarkObservation[];
  humanCalibration?: Array<{
    caseId: string;
    repetition: number;
    outcome: "pass" | "fail" | "uncertain";
    note: string;
    recordedAt: string;
  }>;
  summary: ReturnType<typeof summarizeBenchmark>;
}

async function initializeFixture(
  root: string,
  testCase: BenchmarkCase,
): Promise<void> {
  await runCommand("git", ["init"], { cwd: root });
  await runCommand(
    "git",
    ["config", "user.email", "ralph-benchmark@example.invalid"],
    { cwd: root },
  );
  await runCommand("git", ["config", "user.name", "Ralph Benchmark"], {
    cwd: root,
  });
  for (const [path, content] of Object.entries(testCase.seedFiles)) {
    const target = resolve(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await runCommand("git", ["add", "."], { cwd: root });
  await runCommand("git", ["commit", "-m", "benchmark fixture"], { cwd: root });
}

async function runHiddenVerifiers(
  root: string,
  commands: string[],
): Promise<boolean> {
  for (const command of commands) {
    const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
    const args =
      process.platform === "win32"
        ? ["/d", "/s", "/c", command]
        : ["-lc", command];
    if (
      (await runCommand(shell, args, { cwd: root, timeoutMs: 900_000 }))
        .exitCode !== 0
    )
      return false;
  }
  return true;
}

function usageTotals(events: EventEnvelope[], calls: number) {
  const seen = new Set<string>();
  const usage = [];
  for (const event of events) {
    if (
      event.type !== "invocation.finished" ||
      seen.has(event.payload.attemptId)
    )
      continue;
    seen.add(event.payload.attemptId);
    usage.push(event.payload.usage);
  }
  const tokens = usage.map(
    (u) =>
      u?.totalTokens ??
      (u?.inputTokens !== undefined && u.outputTokens !== undefined
        ? u.inputTokens + u.outputTokens
        : undefined),
  );
  const costs = usage.map((u) => u?.estimatedCostUsd);
  return {
    ...(calls && tokens.length === calls && tokens.every((t) => t !== undefined)
      ? { totalTokens: tokens.reduce<number>((sum, t) => sum + t!, 0) }
      : {}),
    ...(calls && costs.length === calls && costs.every((c) => c !== undefined)
      ? { estimatedCostUsd: costs.reduce<number>((sum, c) => sum + c!, 0) }
      : {}),
  };
}

function benchmarkUsage(events: EventEnvelope[], preferReference = false) {
  const reference = sessionCost(events);
  const usage = usageTotals(events, reference.calls);
  const providerEstimate = preferReference ? undefined : usage.estimatedCostUsd;
  const costBasis = providerEstimate !== undefined ? "provider" as const
    : reference.usd !== null ? "reference" as const : undefined;
  return {
    totalTokens: usage.totalTokens,
    estimatedCostUsd: providerEstimate ?? reference.usd ?? undefined,
    costBasis,
    modelCalls: reference.calls,
    pricedCalls: providerEstimate === undefined ? reference.pricedCalls : reference.calls,
  };
}

function benchmarkRoutes(events: EventEnvelope[]) {
  const calls = new Map<string, NonNullable<BenchmarkObservation["routes"]>[number]>();
  const failures = new Set(events.flatMap((event) =>
    event.type === "invocation.finished" && event.payload.error ? [event.payload.attemptId] : []));
  const seen = new Set<string>();
  for (const event of events) {
    if (event.type !== "invocation.started") continue;
    const { role, modelId, connectionId, attemptId } = event.payload;
    if (seen.has(attemptId)) continue;
    seen.add(attemptId);
    const key = JSON.stringify([role, connectionId, modelId]);
    const entry = calls.get(key) ?? { role, connectionId, modelId, attempts: 0, failed: 0 };
    entry.attempts++;
    if (failures.has(attemptId)) entry.failed++;
    calls.set(key, entry);
  }
  return [...calls.values()];
}

export function wilsonInterval(
  successes: number,
  total: number,
): [number, number] {
  if (!total) return [0, 0];
  const z = 1.96;
  const p = successes / total;
  const denominator = 1 + (z * z) / total;
  const center = (p + (z * z) / (2 * total)) / denominator;
  const margin =
    (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * total)) / total)) /
    denominator;
  return [Math.max(0, center - margin), Math.min(1, center + margin)];
}

function quantile(values: number[], probability: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[
    Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * probability))
  ]!;
}

export function bootstrapMeanInterval(
  values: number[],
  samples = 2_000,
): [number, number] {
  if (!values.length) return [0, 0];
  let seed = values.reduce(
    (state, value, index) =>
      (state ^ Math.round(value * 1_000) ^ ((index + 1) * 2654435761)) >>> 0,
    2166136261,
  );
  const random = () => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return seed / 0x1_0000_0000;
  };
  const means: number[] = [];
  for (let sample = 0; sample < samples; sample += 1) {
    let total = 0;
    for (let index = 0; index < values.length; index += 1)
      total += values[Math.floor(random() * values.length)]!;
    means.push(total / values.length);
  }
  return [quantile(means, 0.025), quantile(means, 0.975)];
}

export function summarizeBenchmark(observations: BenchmarkObservation[]) {
  const successes = observations.filter((item) => item.qualifiedSuccess).length;
  const plans = observations.flatMap((item) => item.planning ? [item.planning] : []);
  const successInterval = wilsonInterval(successes, observations.length);
  const durations = observations.map((item) => item.durationMs);
  const tokens = observations
    .map((item) => item.totalTokens)
    .filter((value): value is number => value !== undefined);
  const costs = observations
    .map((item) => item.estimatedCostUsd)
    .filter((value): value is number => value !== undefined);
  return {
    ...(plans.length ? { firstPlanPassRate: plans.filter((item) => item.firstAccepted).length / plans.length } : {}),
    measuredTokenRuns: tokens.length,
    qualifiedSuccessRate: observations.length
      ? successes / observations.length
      : 0,
    qualifiedSuccessWilson95: successInterval,
    durationMs: {
      p50: quantile(durations, 0.5),
      p95: quantile(durations, 0.95),
      max: durations.reduce((maximum, value) => Math.max(maximum, value), 0),
      mean: durations.length
        ? durations.reduce((a, b) => a + b, 0) / durations.length
        : 0,
      meanBootstrap95: bootstrapMeanInterval(durations),
    },
    totalTokens: {
      p50: quantile(tokens, 0.5),
      p95: quantile(tokens, 0.95),
      mean: tokens.length
        ? tokens.reduce((a, b) => a + b, 0) / tokens.length
        : 0,
      meanBootstrap95: bootstrapMeanInterval(tokens),
    },
    ...(costs.length
      ? {
          estimatedCostUsd: {
            p50: quantile(costs, 0.5),
            p95: quantile(costs, 0.95),
            mean: costs.reduce((a, b) => a + b, 0) / costs.length,
            meanBootstrap95: bootstrapMeanInterval(costs),
          },
        }
      : {}),
    averageIterations: observations.length
      ? observations.reduce((sum, item) => sum + item.iterations, 0) /
        observations.length
      : 0,
  };
}

export async function loadBenchmarkSuite(
  path = DEFAULT_SUITE,
): Promise<BenchmarkSuite> {
  if (path === TODO_V2 || path === TODO_V3 || path === TODO_V4) {
    const base = await loadBenchmarkSuite(TODO_SUITE);
    const { name, request, browserContract } = await readJson<{
      name: string; request: string; browserContract: string[];
    }>(path);
    return { ...base, name, cases: base.cases.map((testCase) => ({
      ...testCase, request, todoVersion: path === TODO_V4 ? 4 : path === TODO_V3 ? 3 : 2,
      acceptanceCriteria: [...testCase.acceptanceCriteria, ...browserContract],
      seedFiles: {
        ...testCase.seedFiles,
        "AGENTS.md": testCase.seedFiles["AGENTS.md"]!.replace(/^- Deliver semantic HTML\.[^\n]*$/m,
          browserContract.map((line) => "- " + line).join("\n")),
      },
    })) };
  }
  const suite = await readJson<BenchmarkSuite>(path);
  if (
    suite.schemaVersion !== 1 ||
    !Array.isArray(suite.cases) ||
    suite.cases.length === 0
  )
    throw new Error("Benchmark suite schema가 올바르지 않습니다.");
  return suite;
}

export async function runBenchmark(
  projectRoot: string,
  options: { suitePath?: string; caseId?: string; repetitions?: number; keep?: string; arena?: boolean } = {},
): Promise<BenchmarkResult> {
  const suite = await loadBenchmarkSuite(options.suitePath);
  const selected = options.caseId
    ? suite.cases.filter((item) => item.id === options.caseId)
    : suite.cases;
  if (!selected.length)
    throw new Error(`Benchmark case를 찾지 못했습니다: ${options.caseId}`);
  if (options.arena && (/^ralph-(?:quality-24|todo-app)-v\d+$/.test(suite.name) ||
      selected.some((testCase) => testCase.routing === "todo") ||
      !selected.some((testCase) => ["T2", "T3"].includes(testCase.riskTier))))
    throw new Error("Arena 비교에는 T2 또는 T3 과제가 있는 사용자 지정 벤치마크가 필요합니다.");
  const repetitions = options.repetitions ?? 5;
  const v4 = selected.some((testCase) => testCase.todoVersion === 4);
  const tracked = v4 || selected.some((testCase) => testCase.todoVersion === 3);
  const usesTodo = selected.some((testCase) => testCase.routing === "todo");
  const hasDesign = selected.some((testCase) => testCase.todoVersion !== undefined);
  const result: BenchmarkResult = {
    schemaVersion: 1,
    id: makeId("bench"),
    suite: suite.name,
    startedAt: now(),
    endedAt: "",
    repetitions,
    ...(options.arena ? { arena: true as const } : {}),
    observations: [],
    summary: summarizeBenchmark([]),
  };
  async function persist() {
    result.endedAt = now();
    result.summary = summarizeBenchmark(result.observations);
    if (tracked) result.usabilityStatus = result.observations.some((item) => item.ralphStatus === "pass")
      ? "pending" : "not_delivered";
    const paths = await ensureState(projectRoot);
    await writeJson(join(paths.root, "benchmarks", `${result.id}.json`), result);
    await writeBenchmarkHistory(result);
  }

  const controller = new AbortController();
  const stop = () => controller.abort(new Error("벤치마크가 중단되었습니다."));
  let stage: BenchmarkStage = "preflight";
  let stageStartedAt = Date.now();
  let started = stageStartedAt;
  let progress: { caseId: string; repetition: number } | undefined;
  let evidence: { root: string; id: string } | undefined;
  let timingsMs: NonNullable<BenchmarkObservation["timingsMs"]> = {};
  async function advance(next: BenchmarkStage) {
    controller.signal.throwIfAborted();
    if (!tracked) return;
    if (next !== stage) timingsMs[stage] = Date.now() - stageStartedAt;
    stage = next;
    stageStartedAt = Date.now();
    result.progress = { stage, updatedAt: now(), ...progress };
    await persist();
  }
  async function recordFailure(error: unknown) {
    const item = progress ?? { caseId: selected[0]!.id, repetition: 1 };
    const reason = redact(error instanceof Error ? error.message : String(error)).slice(0, 600);
    const events = evidence ? await new RunStore((await ensureState(evidence.root)).root, evidence.id)
      .readAfter().catch(() => []) : [];
    result.observations.push({
      ...item, qualifiedSuccess: false, ralphStatus: controller.signal.aborted ? "interrupted" : "failed",
      hiddenVerifierPassed: false, iterations: 0, durationMs: Date.now() - started,
      failure: { stage, reason }, timingsMs: { ...timingsMs, [stage]: Date.now() - stageStartedAt },
      ...(events.length ? { ...benchmarkUsage(events, true), routes: benchmarkRoutes(events) } : {}),
      ...(evidence ? { projectRoot: evidence.root, sessionId: evidence.id } : {}),
    });
  }

  if (tracked) {
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  }
  try {
    await advance("preflight");
    const chromium = usesTodo ? await preflightTodoBrowser(v4 ? 4 : tracked ? 3 : undefined) : undefined;
    const { todoBenchmarkVersion: _version, ...sourceConfig } = await loadConfig(projectRoot);
    const todo = usesTodo ? todoBenchmarkRouting(sourceConfig) : undefined;
    const oracleHash = usesTodo ? digest(await readFile(TODO_ORACLE, "utf8")) : undefined;
    const browserHash = usesTodo ? digest(await readFile(new URL("../assets/benchmarks/todo-browser-check.mjs", import.meta.url), "utf8")) : undefined;
    const v3BrowserHash = tracked ? digest(await Promise.all([v4 ? TODO_BROWSER_V4 : TODO_BROWSER_V3, fileURLToPath(new URL("../assets/benchmarks/todo-preview.mjs", import.meta.url))]
      .map((file) => readFile(file, "utf8")))) : undefined;
    let keep = options.keep;
    if (keep) await mkdir(keep, { recursive: true });
    else if (hasDesign) {
      const downloads = join(homedir(), "Downloads");
      await mkdir(downloads, { recursive: true });
      keep = await mkdtemp(join(downloads, "Ralph Todo Benchmark-"));
    }
    if (hasDesign && keep) result.outputDirectory = keep;
    result.conditions = {
      workloadHash: digest({ selected, oracleHash, browserHash, v3BrowserHash }),
      settingsHash: digest({
        repetitions, node: process.version, platform: process.platform, arch: process.arch, osRelease: release(),
        routes: { standard: sourceConfig.routes, todo: todo?.routes }, routePolicies: sourceConfig.routePolicies,
        connections: sourceConfig.connections.map(({ id, enabled, mode, adapter, models, command, baseUrl }) => ({ id, enabled, mode, adapter, models, command, baseUrl })),
        catalogVersion: sourceConfig.catalogVersion, verification: sourceConfig.verification, chromium,
        budgets: { standard: DEFAULT_BUDGET, todo: usesTodo ? { ...DEFAULT_BUDGET, maxAttempts: 30 } : undefined },
      }),
      lowDifficultyCases: selected.filter((testCase) => testCase.difficulty === "low").map((testCase) => testCase.id),
    };
    for (let repetition = 1; repetition <= repetitions; repetition += 1) {
      for (const testCase of selected) {
        started = Date.now();
        timingsMs = {};
        stage = "setup";
        progress = { caseId: testCase.id, repetition };
        evidence = undefined;
        await advance("setup");
        const fixtureRoot = await mkdtemp(
          join(keep ?? tmpdir(), `ralph-bench-${testCase.id}-`),
        );
        let retainFixture = Boolean(keep);
        try {
          await initializeFixture(fixtureRoot, testCase);
          const fixtureConfig = {
            ...sourceConfig,
            projectRoot: fixtureRoot,
            ...(testCase.todoVersion ? { todoBenchmarkVersion: testCase.todoVersion } : {}),
            verifierCommands: testCase.verifierCommands,
            verification: {
              ...(sourceConfig.verification ?? { frozenInvariants: [] }),
              frozenInvariants: testCase.frozenInvariants ?? [],
            },
          };
          const config = testCase.routing === "todo" ? todoBenchmarkRouting(fixtureConfig) : fixtureConfig;
          await saveConfig(fixtureRoot, config);
          if (keep) await registerProject(fixtureRoot);
          const draft: TaskContract = {
            id: `${result.id}-${testCase.id}-${repetition}`,
            taskType: testCase.taskType,
            goal: testCase.request,
            include: Object.keys(testCase.seedFiles).filter((path) => testCase.routing !== "todo" || path !== "AGENTS.md"),
            exclude: [".git/**"],
            requirements: testCase.acceptanceCriteria,
            acceptanceCriteria: testCase.acceptanceCriteria,
            verifierCommands: testCase.verifierCommands,
            requiredArtifacts: [],
            attachments: [],
            constraints: [],
            executionProfile: "quality",
            projectRoot: fixtureRoot,
            riskTier: testCase.riskTier,
            ...(testCase.routing === "todo" ? { playbook: "feature" as const, playbookVersion: 1 as const } : {}),
            routeSnapshot: config.routes,
            routePolicySnapshot: config.routePolicies,
            approvedCatalogVersion: sourceConfig.catalogVersion,
          };
          if (testCase.playbook !== undefined && !isPlaybook(testCase.playbook))
            throw new Error(`Unknown playbook for benchmark case ${testCase.id}`);
          if (testCase.playbook || testCase.playbookProof || testCase.premiseProbe) {
            const playbook = validateContract({ ...draft, playbook: testCase.playbook, playbookProof: testCase.playbookProof,
              premiseProbe: testCase.premiseProbe }, fixtureRoot);
            draft.playbook = playbook.playbook;
            draft.playbookVersion = playbook.playbookVersion;
            draft.playbookProof = playbook.playbookProof;
            draft.premiseProbe = playbook.premiseProbe;
          }
          const contract = approveContract(draft);
          if (tracked) evidence = { root: fixtureRoot, id: makeId("run") };
          const arenaRunId = options.arena && ["T2", "T3"].includes(testCase.riskTier) ? makeId("run") : undefined;
          await advance("planning");
          const plan = await planRun(fixtureRoot, contract.goal, {
            contract, mode: "graph",
            ...(evidence ? { runId: evidence.id, signal: controller.signal } : {}),
            ...(arenaRunId ? { arena: true, runId: arenaRunId } : {}),
            ...(testCase.routing === "todo" ? { budget: { ...DEFAULT_BUDGET, maxAttempts: 30 } } : {}),
          }).catch(async (error: unknown) => {
            if (!arenaRunId || !(error instanceof RalphError) ||
                !["input_required", "schema_error", "providers_blocked", "budget_exhausted", "model_unavailable"].includes(error.code)) throw error;
            const events = await new RunStore((await ensureState(fixtureRoot)).root, arenaRunId).readAfter();
            result.observations.push({
              caseId: testCase.id, repetition, qualifiedSuccess: false, ralphStatus: "needs_operator", hiddenVerifierPassed: false,
              iterations: 0, durationMs: Date.now() - started, ...benchmarkUsage(events),
              benchmarkChecks: { status: "not_run", reason: redact(error.message) },
              ...(retainFixture ? { sessionId: arenaRunId, projectRoot: fixtureRoot } : {}),
            });
          });
          if (!plan) continue;
          await advance("execution");
          const graphResult = await startRun(approvePlan(plan), tracked ? { signal: controller.signal } : undefined);
          await advance("checks");
          const run = {
            id: graphResult.runId,
            status:
              graphResult.status === "completed" ? "pass" : "needs_operator",
            iteration: Math.max(
              0,
              ...Object.values(graphResult.nodes).map((n) => n.iteration),
            ),
            score: undefined as number | undefined,
            lastCheckpoint: graphResult.resultHead,
          };
          let benchmarkChecks: unknown;
          const delivered = run.status === "pass";
          let hiddenVerifierPassed = (testCase.routing !== "todo" || delivered) && await runHiddenVerifiers(
            fixtureRoot,
            testCase.hiddenVerifierCommands,
          );
          if (testCase.routing === "todo" && !delivered) {
            retainFixture = true;
            if (!keep) await registerProject(fixtureRoot);
            benchmarkChecks = { status: "not_run", reason: "Ralph did not deliver a completed project" };
          } else if (testCase.routing === "todo") {
            const oracle = await runCommand(process.execPath, [TODO_ORACLE, fixtureRoot,
              ...(testCase.todoVersion ? ["--v2"] : [])], { cwd: fixtureRoot, timeoutMs: 60_000 });
            try { benchmarkChecks = JSON.parse(oracle.stdout); }
            catch { benchmarkChecks = { error: (oracle.stderr || "Missing Todo score").slice(-2000) }; }
            hiddenVerifierPassed &&= oracle.exitCode === 0;
          }
          const events = await new RunStore((await ensureState(fixtureRoot)).root, run.id).readAfter();
          const usage = benchmarkUsage(events, testCase.routing === "todo");
          const durationMs = Date.now() - started;
          const terminal = events.findLast((event) => event.type === "run.status" && event.payload.status === graphResult.status);
          let failure = delivered && hiddenVerifierPassed ? undefined : {
            stage: delivered ? "checks" as const : "execution" as const,
            reason: terminal?.type === "run.status" && terminal.payload.message
              ? redact(terminal.payload.message).slice(0, 600)
              : delivered ? "독립 기능 검사를 통과하지 못했습니다." : "Ralph가 최종 앱을 전달하지 못했습니다.",
          };
          await advance("design");
          const design = keep && plan.designPlan && testCase.todoVersion
            ? await reviewTodoDesign({ root: fixtureRoot, directory: join(keep, basename(fixtureRoot) + "-design"),
              config, plan: plan.designPlan, delivered, version: testCase.todoVersion }) : undefined;
          if (v4 && design?.status === "capture_failed" && delivered) {
            hiddenVerifierPassed = false;
            failure = { stage: "checks", reason: design.reason ?? "Delivered browser checks failed" };
          }
          if (tracked && design?.durationMs !== undefined) timingsMs.design = design.durationMs;
          result.observations.push({
            caseId: testCase.id,
            repetition,
            qualifiedSuccess: run.status === "pass" && hiddenVerifierPassed,
            ralphStatus: run.status,
            hiddenVerifierPassed,
            score: typeof (benchmarkChecks as { score?: unknown } | undefined)?.score === "number"
              ? (benchmarkChecks as { score: number }).score : run.score,
            iterations: run.iteration,
            ...(graphResult.planning ? { planning: graphResult.planning } : {}),
            durationMs: tracked ? Date.now() - started : durationMs,
            ...(design ? { design } : {}),
            ...usage,
            ...(retainFixture ? { sessionId: run.id, projectRoot: fixtureRoot } : {}),
            ...(benchmarkChecks ? { benchmarkChecks } : {}),
            ...(tracked ? {
              ...(delivered ? { deliveredHead: graphResult.resultHead } : {}),
              ...(failure ? { failure } : {}),
              timingsMs, routes: benchmarkRoutes(events),
            } : {}),
          });
        } catch (error) {
          if (!tracked || controller.signal.aborted) throw error;
          await recordFailure(error);
        } finally {
          if (!retainFixture) await rm(fixtureRoot, { recursive: true, force: true });
        }
        if (tracked) await persist();
      }
    }
  } catch (error) {
    if (!tracked) throw error;
    await recordFailure(error);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
  delete result.progress;
  await persist();
  return result;
}

export async function loadBenchmarkResult(
  projectRoot: string,
  id: string,
): Promise<BenchmarkResult> {
  const paths = await ensureState(projectRoot);
  if (!/^bench-[a-z0-9-]+$/.test(id)) throw new Error("잘못된 벤치마크 ID입니다.");
  const directory = join(paths.root, "benchmarks");
  const result = await readJson<BenchmarkResult>(join(directory, `${id}.json`));
  if (/^ralph-todo-app-v[234]$/.test(result.suite)) {
    const reviews = join(directory, "usability");
    const names = await readdir(reviews).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    const records = await Promise.all(names.filter((name) => /^[\da-f-]{36}\.json$/.test(name))
      .map((name) => readJson<TodoUsabilityReview>(join(reviews, name))));
    result.usabilityReviews = records.filter(({ runs }) => Object.values(runs).some((run) => run.id === id))
      .sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
    if (result.usabilityReviews.length) result.usabilityStatus = "recorded";
    else if (/^ralph-todo-app-v[34]$/.test(result.suite)) result.usabilityStatus ??=
      result.observations.some((item) => item.ralphStatus === "pass") ? "pending" : "not_delivered";
  }
  return result;
}

export function compareBenchmarkResults(
  baseline: BenchmarkResult,
  candidate: BenchmarkResult,
) {
  if (baseline.suite !== candidate.suite)
    throw new Error("서로 다른 벤치마크 버전은 별도로 비교해야 합니다.");
  if (baseline.conditions && candidate.conditions &&
      digest(baseline.conditions) !== digest(candidate.conditions))
    throw new Error("같은 과제, 실행 환경, 모델 설정과 한도, 반복 횟수를 사용한 결과가 필요합니다.");
  const costComparison = compareBenchmarkCosts(baseline, candidate);
  const todoSampled = !/^ralph-todo-app-v[34]$/.test(baseline.suite) || costComparison.outcome !== "insufficient_repetitions";
  const tokensComplete = [baseline, candidate].every(({ summary, observations }) =>
    summary.measuredTokenRuns > 0 && summary.measuredTokenRuns === observations?.length);
  return {
    baseline: baseline.id,
    candidate: candidate.id,
    ...(baseline.arena || candidate.arena ? { arena: { baseline: Boolean(baseline.arena), candidate: Boolean(candidate.arena) } } : {}),
    ...(/^ralph-todo-app-v[234]$/.test(baseline.suite) ? { designScoreDelta: compareDesignScores(baseline, candidate) } : {}),
    qualifiedSuccessRateDelta:
      candidate.summary.qualifiedSuccessRate -
      baseline.summary.qualifiedSuccessRate,
    durationMeanDeltaMs:
      candidate.summary.durationMs.mean - baseline.summary.durationMs.mean,
    tokenMeanDelta:
      tokensComplete
        ? candidate.summary.totalTokens.mean - baseline.summary.totalTokens.mean
        : null,
    qualityRegressed:
      todoSampled && candidate.summary.qualifiedSuccessRate <
      baseline.summary.qualifiedSuccessWilson95[0],
    costComparison,
    recommendation: !todoSampled ? "human_review_tradeoff" :
      candidate.summary.qualifiedSuccessRate <
      baseline.summary.qualifiedSuccessRate
        ? "reject_quality_regression"
        : tokensComplete && (!baseline.conditions || !candidate.conditions || costComparison.outcome === "savings_supported") &&
            candidate.summary.durationMs.mean <=
              baseline.summary.durationMs.mean &&
            candidate.summary.totalTokens.mean <=
              baseline.summary.totalTokens.mean
          ? "accept_pareto_improvement"
          : "human_review_tradeoff",
  };
}

function compareBenchmarkCosts(baseline: BenchmarkResult, candidate: BenchmarkResult) {
  if (!baseline.conditions || !candidate.conditions)
    return { outcome: "conditions_unverified" as const };
  const key = ({ caseId, repetition }: BenchmarkObservation) => `${caseId}\0${repetition}`;
  const original = new Map(baseline.observations.map((observation) => [key(observation), observation]));
  const pairs = candidate.observations.flatMap((after) => {
    const before = original.get(key(after));
    return before ? [{ before, after }] : [];
  });
  const repeats = new Map<string, number>();
  for (const { before } of pairs) repeats.set(before.caseId, (repeats.get(before.caseId) ?? 0) + 1);
  const requiresFive = /^ralph-todo-app-v[34]$/.test(baseline.suite);
  if (!pairs.length || pairs.length !== baseline.observations.length || pairs.length !== candidate.observations.length ||
      new Set(candidate.observations.map(key)).size !== pairs.length || [...repeats.values()].some((count) => count < (requiresFive ? 5 : 2)))
    return { outcome: "insufficient_repetitions" as const, pairedRuns: pairs.length };

  const metric = (read: (observation: BenchmarkObservation) => number | undefined, rows = pairs) => {
    if (!rows.length) return null;
    const values = rows.flatMap(({ before, after }) => {
      const originalValue = read(before), newValue = read(after);
      return originalValue === undefined || newValue === undefined ? [] : [newValue - originalValue];
    });
    return values.length === rows.length ? { meanDelta: values.reduce((sum, value) => sum + value, 0) / values.length,
      meanDelta95: bootstrapMeanInterval(values) } : null;
  };
  const durationMs = metric((observation) => observation.durationMs);
  const tokens = metric((observation) => observation.totalTokens);
  const modelCalls = metric((observation) => observation.modelCalls);
  const basis = pairs[0]?.before.costBasis;
  const completeCost = basis ? metric((observation) =>
    observation.costBasis === basis && observation.modelCalls && observation.modelCalls === observation.pricedCalls
      ? observation.estimatedCostUsd : undefined) : null;
  const lowDifficultyCases = baseline.conditions.lowDifficultyCases;
  const smallRows = pairs.filter(({ before }) => lowDifficultyCases.includes(before.caseId));
  const smallTaskModelCalls = metric((observation) => observation.modelCalls, smallRows);
  const smallTaskCallsByCase = lowDifficultyCases.map((caseId) => ({
    caseId, calls: metric((observation) => observation.modelCalls, smallRows.filter(({ before }) => before.caseId === caseId)),
  }));
  const qualityRegressed = candidate.summary.qualifiedSuccessRate < baseline.summary.qualifiedSuccessRate;
  const metrics = { durationMs, tokens, modelCalls, completeCost };
  const improvedMetrics = Object.entries(metrics).filter(([, value]) => value && value.meanDelta95[1] < 0).map(([name]) => name);
  const usageReduced = improvedMetrics.some((name) => name !== "durationMs");
  const outcome = qualityRegressed ? "quality_regressed"
    : smallTaskCallsByCase.some(({ calls }) => calls && calls.meanDelta > 0) ? "small_task_calls_increased"
      : usageReduced && (smallTaskModelCalls || (requiresFive && lowDifficultyCases.length === 0)) &&
        Object.values(metrics).every((value) => !value || value.meanDelta95[0] <= 0) ? "savings_supported"
        : "inconclusive";
  return { outcome, pairedRuns: pairs.length, ...metrics, improvedMetrics, smallTaskModelCalls, smallTaskCallsByCase };
}

function compareDesignScores(baseline: BenchmarkResult, candidate: BenchmarkResult): number | null {
  const scores = (result: BenchmarkResult) => result.observations.flatMap(({ design }) =>
    design?.status === "rated" && design.score !== undefined ? [{ ...design, score: design.score }] : []);
  const before = scores(baseline), after = scores(candidate);
  if (!before.length || !after.length || before.length !== baseline.observations.length ||
    after.length !== candidate.observations.length || ![...before, ...after].every((entry) =>
      entry.modelId === before[0]?.modelId && entry.rubricVersion === before[0]?.rubricVersion)) return null;
  const mean = (rows: ReturnType<typeof scores>) => rows.reduce((sum, row) => sum + row.score, 0) / rows.length;
  return mean(after) - mean(before);
}

export async function setBenchmarkBaseline(
  projectRoot: string,
  id: string,
): Promise<void> {
  await loadBenchmarkResult(projectRoot, id);
  const paths = await ensureState(projectRoot);
  await writeJson(join(paths.root, "benchmarks", "baseline.json"), {
    id,
    setAt: now(),
  });
}

export async function recordHumanCalibration(
  projectRoot: string,
  id: string,
  input: {
    caseId: string;
    repetition: number;
    outcome: "pass" | "fail" | "uncertain";
    note: string;
  },
): Promise<BenchmarkResult> {
  const result = await loadBenchmarkResult(projectRoot, id);
  if (
    !result.observations.some(
      (item) =>
        item.caseId === input.caseId && item.repetition === input.repetition,
    )
  )
    throw new Error("해당 benchmark observation을 찾지 못했습니다.");
  result.humanCalibration ??= [];
  result.humanCalibration = result.humanCalibration.filter(
    (item) =>
      item.caseId !== input.caseId || item.repetition !== input.repetition,
  );
  result.humanCalibration.push({ ...input, recordedAt: now() });
  const paths = await ensureState(projectRoot);
  await writeJson(join(paths.root, "benchmarks", `${id}.json`), result);
  return result;
}

export function resolveSuitePath(value?: string): string | undefined {
  if (!value) return undefined;
  if (value === "todo" || value === "todo-v4") return TODO_V4;
  if (value === "todo-v3") return TODO_V3;
  if (value === "todo-v2") return TODO_V2;
  if (value === "todo-v1") return TODO_SUITE;
  if (!isAbsolute(value))
    throw new Error("--suite에는 절대 경로가 필요합니다.");
  return value;
}
