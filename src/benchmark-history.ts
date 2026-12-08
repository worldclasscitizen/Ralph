import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BenchmarkResult } from "./benchmark.js";
import { atomicWrite } from "./util.js";

const CHECKOUT_ROOT = fileURLToPath(new URL("../", import.meta.url));
const HISTORY_DIRECTORY = ".ralph/benchmark-history";

function tableCell(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|");
}

function duration(milliseconds: number): string {
  const tenths = Math.round(milliseconds / 100);
  const minutes = Math.floor(tenths / 600);
  const seconds = ((tenths % 600) / 10).toFixed(1);
  return minutes ? `${minutes}분 ${seconds}초` : `${seconds}초`;
}

export async function writeBenchmarkHistory(
  result: BenchmarkResult,
  checkoutRoot = CHECKOUT_ROOT,
): Promise<void> {
  const ignore = await readFile(join(checkoutRoot, ".gitignore"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  if (!ignore.split(/\r?\n/).includes(`/${HISTORY_DIRECTORY}/`)) return;

  if (!/^bench-[a-z0-9-]+$/.test(result.id))
    throw new Error("벤치마크 기록 ID 형식이 올바르지 않습니다.");

  const directory = join(checkoutRoot, HISTORY_DIRECTORY);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const version = /-(v[1-9]\d*)$/.exec(result.suite)?.[1] ?? "미지정";
  const successes = result.observations.filter((item) => item.qualifiedSuccess).length;
  const lines = [
    `# ${result.id}`,
    "",
    `- 벤치마크 ${result.suite} (${version})`,
    `- 실행 시각 ${result.startedAt} ~ ${result.endedAt} (UTC)`,
    `- 전체 소요 시간 ${duration(Date.parse(result.endedAt) - Date.parse(result.startedAt))}`,
    `- 통과 ${successes}/${result.observations.length}회`,
    ...(result.arena ? ["- T2·T3 과제에서 Arena 사용"] : []),
    ...(result.conditions ? [`- 비교 조건 ${result.conditions.settingsHash}`, `- 비교 과제 ${result.conditions.workloadHash}`] : []),
    ...(result.summary.firstPlanPassRate !== undefined
      ? [`- 첫 그래프 계획 통과율 ${(result.summary.firstPlanPassRate * 100).toFixed(1)}%`] : []),
    "",
    "| 과제 | 회차 | 결과 | 점수 | 소요 시간 | 예상 API 비용 | 모델 호출 |",
    "| --- | ---: | --- | ---: | ---: | ---: | ---: |",
  ];
  for (const observation of result.observations) {
    const checks = observation.benchmarkChecks as { maximum?: unknown } | undefined;
    const score = observation.score === undefined
      ? "미채점"
      : typeof checks?.maximum === "number" ? `${observation.score}/${checks.maximum}` : String(observation.score);
    const outcome = observation.qualifiedSuccess
      ? "통과"
      : observation.ralphStatus === "pass" ? "검증 실패" : "실행 실패";
    const cost = observation.estimatedCostUsd === undefined
      ? "미집계"
      : `$${observation.estimatedCostUsd.toFixed(4)}`;
    const { modelCalls, pricedCalls } = observation;
    const pricing = modelCalls !== undefined && pricedCalls !== undefined && pricedCalls < modelCalls
      ? ` (${pricedCalls}/${modelCalls}회 가격 반영)` : "";
    lines.push(`| ${tableCell(observation.caseId)} | ${observation.repetition} | ${outcome} | ${score} | ${duration(observation.durationMs)} | ${cost}${pricing} | ${modelCalls ?? "미집계"} |`);
  }
  for (const { caseId, repetition, design } of result.observations) {
    if (design) lines.push("", `- 디자인 ${tableCell(caseId)} ${repetition}회차: ${design.score === undefined
      ? "미채점 (" + design.status + ")" : design.score + "/100 · " + design.modelId} · ${design.rubricVersion}`);
  }
  await atomicWrite(join(directory, `${result.id}.md`), `${lines.join("\n")}\n`);
}
