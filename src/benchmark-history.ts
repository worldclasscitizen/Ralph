import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BenchmarkResult } from "./benchmark.js";
import type { TodoUsabilityReview } from "./benchmark-usability.js";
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

async function historyDirectory(checkoutRoot: string): Promise<string | undefined> {
  const ignore = await readFile(join(checkoutRoot, ".gitignore"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  if (!ignore.split(/\r?\n/).includes(`/${HISTORY_DIRECTORY}/`)) return;
  const directory = join(checkoutRoot, HISTORY_DIRECTORY);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return directory;
}

export async function writeBenchmarkHistory(result: BenchmarkResult, checkoutRoot = CHECKOUT_ROOT): Promise<void> {
  const directory = await historyDirectory(checkoutRoot);
  if (!directory) return;

  if (!/^bench-[a-z0-9-]+$/.test(result.id))
    throw new Error("벤치마크 기록 ID 형식이 올바르지 않습니다.");

  const version = /-(v[1-9]\d*)$/.exec(result.suite)?.[1] ?? "미지정";
  const successes = result.observations.filter((item) => item.qualifiedSuccess).length;
  const stageLabels: Record<string, string> = {
    preflight: "실행 환경 확인", setup: "과제 준비", planning: "계획", execution: "그래프 실행",
    checks: "기능 확인", design: "UI 평가",
  };
  const lines = [
    `# ${result.id}`,
    "",
    `- 벤치마크 ${result.suite} (${version})`,
    `- 실행 시각 ${result.startedAt} ~ ${result.endedAt} (UTC)`,
    `- 전체 소요 시간 ${duration(Date.parse(result.endedAt) - Date.parse(result.startedAt))}`,
    `- 통과 ${successes}/${result.observations.length}회`,
    ...(result.progress ? [`- 마지막 기록 단계 ${stageLabels[result.progress.stage]} · ${result.progress.updatedAt}`] : []),
    ...((version === "v3" || version === "v4") && !result.progress ? [`- 사람 평가 기록은 [usability](usability/)에서 확인`] : []),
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
    if ((version === "v3" || version === "v4") && design?.usage) lines.push(`- UI 평가 사용량 ${design.usage.totalTokens ?? "미집계"} 토큰`);
  }
  for (const { caseId, repetition, failure, timingsMs, routes } of result.observations) {
    if (failure) lines.push("", `- ${caseId} ${repetition}회차 · ${stageLabels[failure.stage]} · ${tableCell(failure.reason)}`);
    if (timingsMs) lines.push("", `- ${caseId} ${repetition}회차 소요 · ` + Object.entries(timingsMs)
      .map(([stage, time]) => `${stageLabels[stage]} ${duration(time)}`).join(" · "));
    if (routes?.length) lines.push("", `- ${caseId} ${repetition}회차 모델 · ` + routes
      .map(({ role, connectionId, modelId, attempts, failed }) => `${role} ${connectionId}/${modelId} ${attempts}회 (오류 ${failed})`).join(" · "));
  }
  await atomicWrite(join(directory, `${result.id}.md`), `${lines.join("\n")}\n`);
}

export async function writeBenchmarkUsabilityHistory(review: TodoUsabilityReview, checkoutRoot = CHECKOUT_ROOT) {
  if (!/^[\da-f-]{36}$/.test(review.id)) throw new Error("잘못된 사용성 평가 ID입니다.");
  const root = await historyDirectory(checkoutRoot);
  if (!root) return undefined;
  const path = join(root, "usability", review.id + ".md");
  const outcomes = { completed: "완료", blocked: "막힘", skipped: "미시도" };
  const lines = [`# Todo 사용성 평가`, "", `- 기록 시각 ${review.recordedAt} (UTC)`, `- ${review.repetition}회차`];
  for (const [label, { id, suite, head, finding }] of Object.entries(review.runs)) {
    lines.push("", `## 앱 ${label} · ${id} (${suite})${head ? ` · ${head.slice(0, 8)}` : ""}`, "",
      `- 추가 ${outcomes[finding.tasks.add]}`,
      `- 오늘 할 일 완료 ${outcomes[finding.tasks.complete]}`,
      `- 삭제 복구 ${outcomes[finding.tasks.undo]}`,
      `- 잘못 누른 횟수 ${finding.mistakes}`,
      ...(finding.note ? [`- 메모 ${tableCell(finding.note)}`] : []));
  }
  await atomicWrite(path, lines.join("\n") + "\n");
  return path;
}
