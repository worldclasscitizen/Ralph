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
import { scoreTodoDesign, writeTodoDesignComparison } from "../src/benchmark-design.js";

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

it("keeps the original Todo brief and selects the open design brief for v2", async () => {
  const original = await loadBenchmarkSuite(resolveSuitePath("todo-v1"));
  const current = await loadBenchmarkSuite(resolveSuitePath("todo"));
  expect(current.name).toBe("ralph-todo-app-v2");
  expect(resolveSuitePath("todo")).toBe(resolveSuitePath("todo-v2"));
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
