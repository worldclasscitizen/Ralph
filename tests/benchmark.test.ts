import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareBenchmarkResults,
  loadBenchmarkSuite,
  resolveSuitePath,
  summarizeBenchmark,
  wilsonInterval,
} from "../src/benchmark.js";
import type { BenchmarkResult } from "../src/benchmark.js";
import { writeBenchmarkHistory } from "../src/benchmark-history.js";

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

it("retains one private versioned text record per benchmark after deleting its artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "ralph-benchmark-history-"));
  const history = join(root, ".ralph/benchmark-history");
  try {
    const artifacts = join(root, "Downloads");
    await mkdir(artifacts);
    const suite = await loadBenchmarkSuite(resolveSuitePath("todo"));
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
