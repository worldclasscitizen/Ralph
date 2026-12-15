import { describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareBenchmarkResults,
  loadBenchmarkResult,
  loadBenchmarkSuite,
  resolveSuitePath,
  runBenchmark,
  summarizeBenchmark,
  wilsonInterval,
} from "../src/benchmark.js";
import type { BenchmarkResult } from "../src/benchmark.js";
import { writeBenchmarkHistory } from "../src/benchmark-history.js";
import * as history from "../src/benchmark-history.js";
import * as quality from "../src/runtime/quality.js";
import { scoreTodoDesign, writeTodoDesignComparison } from "../src/benchmark-design.js";
import { git } from "../src/workspace/manager.js";

describe("quality benchmark", () => {
  it("ships 24 real task cases across all six task types", async () => {
    const suite = await loadBenchmarkSuite();
    expect(suite.cases).toHaveLength(24);
    expect(new Set(suite.cases.map((item) => item.taskType)).size).toBe(6);
    expect(
      suite.cases.every((item) => item.hiddenVerifierCommands.length > 0),
    ).toBe(true);
  });

  it("reports uncertainty and rejects a qualified-success regression", () => {
    const interval = wilsonInterval(8, 10);
    expect(interval[0]).toBeLessThan(0.8);
    expect(interval[1]).toBeGreaterThan(0.8);
    const baseSummary = summarizeBenchmark([
      {
        caseId: "x",
        repetition: 1,
        qualifiedSuccess: true,
        ralphStatus: "pass",
        hiddenVerifierPassed: true,
        score: 90,
        iterations: 1,
        durationMs: 100,
        totalTokens: 100,
      },
    ]);
    const candidateSummary = summarizeBenchmark([
      {
        caseId: "x",
        repetition: 1,
        qualifiedSuccess: false,
        ralphStatus: "retry",
        hiddenVerifierPassed: false,
        score: 70,
        iterations: 2,
        durationMs: 50,
        totalTokens: 50,
      },
    ]);
    const base = { id: "base", summary: baseSummary } as BenchmarkResult;
    const candidate = {
      id: "candidate",
      summary: candidateSummary,
    } as BenchmarkResult;
    expect(compareBenchmarkResults(base, candidate).recommendation).toBe(
      "reject_quality_regression",
    );
  });
});

it.each([undefined, "todo-v2"])("declines Arena on a built-in benchmark suite (%s)", async (suite) => {
  await expect(runBenchmark("unused", { suitePath: resolveSuitePath(suite), arena: true })).rejects.toThrow(/사용자 지정/);
});

it("compares paired cost evidence only under the same workload and runtime settings", () => {
  const conditions = { workloadHash: "fixture", settingsHash: "fixed", lowDifficultyCases: ["small"] };
  const observations = Array.from({ length: 5 }, (_, index) => ({
    caseId: "small", repetition: index + 1, qualifiedSuccess: true, ralphStatus: "pass", hiddenVerifierPassed: true,
    iterations: 1, durationMs: 100, totalTokens: 500, modelCalls: 3, pricedCalls: 1, estimatedCostUsd: 0.1,
  }));
  const base: BenchmarkResult = { schemaVersion: 1, id: "base", suite: "fixture-v1", startedAt: "", endedAt: "", repetitions: 5,
    observations, summary: summarizeBenchmark(observations), conditions };
  const faster = observations.map((observation) => ({ ...observation, durationMs: 80, totalTokens: 400 }));
  const candidate = { ...base, id: "after", observations: faster, summary: summarizeBenchmark(faster) };
  expect(compareBenchmarkResults(base, candidate).costComparison).toMatchObject({
    outcome: "savings_supported", pairedRuns: 5, completeCost: null, durationMs: { meanDelta: -20 },
  });
  expect(() => compareBenchmarkResults(base, { ...candidate, conditions: { ...conditions, settingsHash: "changed" } })).toThrow();
});

it("reports missing usage and rejects API deltas computed on different pricing bases", () => {
  const conditions = { workloadHash: "fixture", settingsHash: "fixed", lowDifficultyCases: ["small"] };
  const observations = [1, 2].map((repetition) => ({
    caseId: "small", repetition, qualifiedSuccess: true, ralphStatus: "pass", hiddenVerifierPassed: true,
    iterations: 1, durationMs: 100, totalTokens: 500, modelCalls: 3, pricedCalls: 3, estimatedCostUsd: 0.1,
    costBasis: "provider" as const,
  }));
  const base: BenchmarkResult = { schemaVersion: 1, id: "base", suite: "fixture-v1", startedAt: "", endedAt: "", repetitions: 2,
    observations, summary: summarizeBenchmark(observations), conditions };
  const candidate: BenchmarkResult["observations"] = observations.map((item) => ({ ...item, durationMs: 80,
    totalTokens: item.repetition === 1 ? 100 : undefined, estimatedCostUsd: 0.01, costBasis: "reference" }));
  const compare = (rows: BenchmarkResult["observations"]) => compareBenchmarkResults(base, { ...base, id: "after", observations: rows, summary: summarizeBenchmark(rows) });
  expect(compare(candidate)).toMatchObject({ tokenMeanDelta: null, recommendation: "human_review_tradeoff",
    costComparison: { outcome: "inconclusive", completeCost: null, tokens: null, improvedMetrics: ["durationMs"] } });
  expect(compare(candidate.map((item) => ({ ...item, costBasis: "provider" }))).costComparison).toMatchObject({
    outcome: "savings_supported", completeCost: { meanDelta: expect.closeTo(-0.09) },
  });
});

it("does not average away an increase in model calls for a small case", () => {
  const conditions = { workloadHash: "fixture", settingsHash: "fixed", lowDifficultyCases: ["one", "two"] };
  const observations = ["one", "two"].flatMap((caseId) => [1, 2].map((repetition) => ({
    caseId, repetition, qualifiedSuccess: true, ralphStatus: "pass", hiddenVerifierPassed: true,
    iterations: 1, durationMs: 100, totalTokens: 500, modelCalls: 3,
  })));
  const base: BenchmarkResult = { schemaVersion: 1, id: "base", suite: "fixture-v1", startedAt: "", endedAt: "", repetitions: 2,
    observations, summary: summarizeBenchmark(observations), conditions };
  const candidate = observations.map((item) => ({ ...item, totalTokens: 400, modelCalls: item.caseId === "one" ? 4 : 1 }));
  expect(compareBenchmarkResults(base, { ...base, id: "after", observations: candidate, summary: summarizeBenchmark(candidate) })).toMatchObject({
    recommendation: "human_review_tradeoff",
    costComparison: { outcome: "small_task_calls_increased", smallTaskCallsByCase: [
      { caseId: "one", calls: { meanDelta: 1 } }, { caseId: "two", calls: { meanDelta: -2 } },
    ] },
  });
});

it("retains one private versioned text record per benchmark after deleting its artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "ralph-benchmark-history-"));
  const history = join(root, ".ralph/benchmark-history");
  try {
    const artifacts = join(root, "Downloads");
    await mkdir(artifacts);
    const suite = await loadBenchmarkSuite(resolveSuitePath("todo-v1"));
    const result: BenchmarkResult = {
      schemaVersion: 1,
      id: "bench-20261201065957-sample",
      suite: suite.name,
      startedAt: "2026-12-01T06:59:57.000Z",
      endedAt: "2026-12-01T07:02:15.000Z",
      repetitions: 2,
      observations: [
        {
          caseId: "todo-app", repetition: 1, ralphStatus: "pass", qualifiedSuccess: true,
          hiddenVerifierPassed: true, iterations: 1, durationMs: 75000, score: 100,
          estimatedCostUsd: 0.25, pricedCalls: 1, modelCalls: 2, projectRoot: artifacts,
          benchmarkChecks: { maximum: 100 },
        },
        {
          caseId: "todo-app", repetition: 2, ralphStatus: "needs_operator", qualifiedSuccess: false,
          hiddenVerifierPassed: false, iterations: 1, durationMs: 60000,
          benchmarkChecks: { status: "not_run", reason: "private execution details" },
        },
      ],
      summary: summarizeBenchmark([]),
    };
    await writeBenchmarkHistory(result, root);
    await expect(readdir(history)).rejects.toMatchObject({ code: "ENOENT" });

    await writeFile(join(root, ".gitignore"), "/.ralph/benchmark-history/\n");
    await writeBenchmarkHistory(result, root);
    await writeBenchmarkHistory(result, root);
    await rm(artifacts, { recursive: true });

    expect(await readdir(history)).toEqual([`${result.id}.md`]);
    const record = await readFile(join(history, `${result.id}.md`), "utf8");
    expect(record).toContain("ralph-todo-app-v1 (v1)");
    expect(record).toContain("2026-12-01T06:59:57.000Z");
    expect(record).toContain("전체 소요 시간 2분 18.0초");
    expect(record).toContain("통과 1/2회");
    expect(record).toContain("| 통과 | 100/100 | 1분 15.0초 | $0.2500 (1/2회 가격 반영) | 2 |");
    expect(record).toContain("| 실행 실패 | 미채점 | 1분 0.0초 | 미집계 | 미집계 |");
    expect(record).not.toContain(artifacts);
    expect(record).not.toContain("private execution details");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps the original Todo briefs and selects v4 with the todo alias", async () => {
  const original = await loadBenchmarkSuite(resolveSuitePath("todo-v1"));
  const current = await loadBenchmarkSuite(resolveSuitePath("todo-v2"));
  const v3 = await loadBenchmarkSuite(resolveSuitePath("todo-v3"));
  const v4 = await loadBenchmarkSuite(resolveSuitePath("todo"));
  expect(current.name).toBe("ralph-todo-app-v2");
  expect(resolveSuitePath("todo")).toBe(resolveSuitePath("todo-v4"));
  expect(v4.name).toBe("ralph-todo-app-v4");
  expect(v4.cases[0]?.seedFiles["AGENTS.md"]).toContain("conflicting undo");
  expect(v3.cases[0]?.seedFiles["AGENTS.md"]).not.toContain("conflicting undo");
  expect(v3.name).toBe("ralph-todo-app-v3");
  expect(v3.cases[0]?.acceptanceCriteria.join(" ")).toMatch(/320 CSS px.*전체 제목 보기/);
  expect(original.cases[0]?.request).toContain("인디고 포인트");
  expect(current.cases[0]?.request).toContain("설계 단계에서 직접 결정");
  expect(current.cases[0]?.request).not.toContain("인디고");
  expect(current.cases[0]?.seedFiles["src/store.mjs"]).toBe(original.cases[0]?.seedFiles["src/store.mjs"]);
  expect(current.cases[0]?.seedFiles["AGENTS.md"]).toContain("native select");
  expect(current.cases[0]?.seedFiles["AGENTS.md"]).not.toContain("Filters are buttons");
  expect(() => compareBenchmarkResults(
    { suite: original.name } as BenchmarkResult, { suite: current.name } as BenchmarkResult,
  )).toThrow("서로 다른 벤치마크 버전");
});

it("records a failed Todo v3 preflight before it has any Downloads artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "ralph-todo-v3-preflight-"));
  const writeHistory = writeBenchmarkHistory;
  const historySpy = vi.spyOn(history, "writeBenchmarkHistory").mockImplementation((result) => writeHistory(result, root));
  const preflight = vi.spyOn(quality, "preflightTodoBrowser").mockRejectedValue(new Error("Chromium unavailable"));
  try {
    await git(root, ["init"]);
    await writeFile(join(root, ".gitignore"), "/.ralph/benchmark-history/\n");
    const result = await runBenchmark(root, { suitePath: resolveSuitePath("todo-v3"), repetitions: 1 });
    expect(historySpy).toHaveBeenCalledTimes(2);
    expect(result.observations[0]?.failure).toEqual({ stage: "preflight", reason: "Chromium unavailable" });
    expect(result.outputDirectory).toBeUndefined();
    expect(result.progress).toBeUndefined();
    expect(await loadBenchmarkResult(root, result.id)).toMatchObject({ usabilityStatus: "not_delivered" });
    expect(await readFile(join(root, ".ralph/benchmark-history", result.id + ".md"), "utf8"))
      .toContain("실행 환경 확인 · Chromium unavailable");
  } finally {
    historySpy.mockRestore();
    preflight.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it("requires a captured v3 screen for each visual finding", () => {
  const rating = { level: 3, evidence: "복구 동작이 표시됩니다.", screen: "desktop-undo.png" };
  const record = { hierarchy: rating, legibility: rating, information: rating, feedback: rating, responsive: rating };
  expect(scoreTodoDesign(JSON.stringify(record), 3)).toMatchObject({ score: 75, ratings: { feedback: rating } });
  expect(() => scoreTodoDesign(JSON.stringify({ ...record, feedback: { ...rating, screen: "invented.png" } }), 3))
    .toThrow(/화면 근거/);
});

it.each(["v3", "v4"])("uses five matching Todo %s runs for a speed and cost recommendation", (version) => {
  const run = (id: string, count: number, durationMs: number, estimatedCostUsd: number): BenchmarkResult => {
    const observations = Array.from({ length: count }, (_, index) => ({
      caseId: "todo-app", repetition: index + 1, qualifiedSuccess: true, ralphStatus: "pass", hiddenVerifierPassed: true,
      durationMs, estimatedCostUsd, iterations: 1, totalTokens: estimatedCostUsd * 100,
      modelCalls: 3, pricedCalls: 3, costBasis: "reference" as const,
    }));
    return {
      schemaVersion: 1, id, suite: "ralph-todo-app-" + version, startedAt: "", endedAt: "", repetitions: count,
      conditions: { workloadHash: "v3", settingsHash: "same", lowDifficultyCases: [] },
      observations, summary: summarizeBenchmark(observations),
    };
  };
  expect(compareBenchmarkResults(run("bench-a", 1, 200, 2), run("bench-b", 1, 100, 1))).toMatchObject({
    recommendation: "human_review_tradeoff", costComparison: { outcome: "insufficient_repetitions" },
  });
  expect(compareBenchmarkResults(run("bench-a", 5, 200, 2), run("bench-b", 5, 100, 1))).toMatchObject({
    recommendation: "accept_pareto_improvement", costComparison: { outcome: "savings_supported", pairedRuns: 5 },
  });
});

it("computes a separate design score and rejects missing visual evidence", () => {
  const record = {
    hierarchy: { level: 4, evidence: "Primary task is clear" },
    legibility: { level: 3, evidence: "Long title wraps" },
    consistency: { level: 3, evidence: "Repeated actions align" },
    feedback: { level: 4, evidence: "Undo stays visible" },
    responsive: { level: 2, evidence: "Mobile requires more scrolling" },
  };
  expect(scoreTodoDesign(JSON.stringify(record)).score).toBe(80);
  expect(() => scoreTodoDesign(JSON.stringify({ ...record, feedback: undefined }))).toThrow(/화면 근거/);
  expect(() => scoreTodoDesign(JSON.stringify({ ...record, legibility: { level: 5, evidence: "x" } }))).toThrow(/화면 근거/);
});

it("embeds matched screenshots in a comparison without revealing run or model identity", async () => {
  const output = await mkdtemp(join(tmpdir(), "ralph-todo-visual-test-"));
  try {
    const folders = [join(output, "secret-run-1"), join(output, "secret-run-2")];
    for (const folder of folders) {
      await mkdir(folder);
      for (const device of ["desktop", "mobile"])
        for (const state of ["empty", "populated", "undo"])
          await writeFile(join(folder, `todo-${device}-${state}.png`), Buffer.from([137, 80, 78, 71]));
    }
    const path = join(output, "compare.html");
    const result = await writeTodoDesignComparison(path,
      { id: "secret-run-1", design: { status: "rated", directory: folders[0]!, rubricVersion: "v", modelId: "secret-model" } },
      { id: "secret-run-2", design: { status: "unavailable", directory: folders[1]!, rubricVersion: "v" } });
    expect(Object.values(result.reveal).sort()).toEqual(["secret-run-1", "secret-run-2"]);
    const html = await readFile(path, "utf8");
    expect(html.match(/data:image\/png;base64,/g)).toHaveLength(12);
    expect(html).not.toMatch(/secret-(model|run)/);
    await expect(writeTodoDesignComparison(join(output, "different.html"),
      { id: "before", design: { status: "rated", directory: folders[0]!, rubricVersion: "v1" } },
      { id: "after", design: { status: "rated", directory: folders[1]!, rubricVersion: "v2" } }))
      .rejects.toThrow(/같은 화면 촬영 기준/);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

it("does not treat absent token measurements as a Pareto improvement", () => {
  const obs = {
    caseId: "x",
    repetition: 1,
    qualifiedSuccess: true,
    ralphStatus: "pass",
    hiddenVerifierPassed: true,
    iterations: 1,
    durationMs: 20,
  };
  const baseline = {
    id: "base",
    observations: [{ ...obs, totalTokens: 100 }],
    summary: summarizeBenchmark([{ ...obs, totalTokens: 100 }]),
  } as BenchmarkResult;
  const candidate = {
    id: "candidate",
    observations: [obs],
    summary: summarizeBenchmark([obs]),
  } as BenchmarkResult;
  expect(compareBenchmarkResults(baseline, candidate).recommendation).toBe(
    "human_review_tradeoff",
  );
  expect(
    compareBenchmarkResults(baseline, candidate).tokenMeanDelta,
  ).toBeNull();
});

it("binds v4 proof to the exact nine files and rejects missing or changed captures", async () => {
  const root = await mkdtemp(join(tmpdir(), "ralph-v4-proof-"));
  const { createHash } = await import("node:crypto");
  try {
    const screenshots = [];
    for (const state of ["desktop-empty", "desktop-populated", "desktop-edit", "desktop-completed",
      "desktop-undo", "mobile-invalid", "mobile-corrected", "mobile-long-title", "mobile-full-title"]) {
      const file = state + ".png";
      await writeFile(join(root, file), state);
      screenshots.push({ file, sha256: createHash("sha256").update(state).digest("hex") });
    }
    const parse = (items: unknown[]) => quality.verifiedFrames(root, JSON.stringify({ screenshots: items }));
    expect(await parse(screenshots)).toHaveLength(9);
    await expect(parse(screenshots.slice(1))).rejects.toThrow(/Missing/);
    await expect(parse([...screenshots, screenshots[0]])).rejects.toThrow(/duplicate/);
    await expect(parse([{ file: "../escape" }])).rejects.toThrow(/Unexpected/);
    await writeFile(join(root, screenshots[0]!.file), "changed");
    await expect(parse(screenshots)).rejects.toThrow(/changed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
