import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { startTodoPreview } from "../assets/benchmarks/todo-preview.mjs";
import { writeBenchmarkUsabilityHistory } from "./benchmark-history.js";
import type { BenchmarkResult } from "./benchmark.js";
import { ensureState } from "./state.js";
import { RunStore } from "./storage/run-store.js";
import { now, redact, writeJson } from "./util.js";
import { git } from "./workspace/manager.js";

const tasks = {
  add: "오늘 마감인 ‘회의 자료 준비’를 추가하세요.",
  complete: "오늘 할 일만 찾아 ‘회의 자료 준비’를 완료하세요.",
  undo: "‘회의 자료 준비’를 삭제한 뒤 다시 되돌리세요.",
};
type Task = keyof typeof tasks;
type Outcome = "completed" | "blocked" | "skipped";
const outcomes = { completed: "완료", blocked: "막힘", skipped: "미시도" };
type Variant = "A" | "B";
type Finding = { tasks: Record<Task, Outcome>; mistakes: number; note: string };

export interface TodoUsabilityReview {
  id: string;
  recordedAt: string;
  repetition: number;
  runs: Partial<Record<Variant, { id: string; suite: string; head?: string; finding: Finding }>>;
}

async function inputs(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 16_384) throw new Error("평가 내용이 너무 깁니다.");
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString());
}

function finding(data: URLSearchParams, label: Variant): Finding {
  const results = Object.keys(tasks).map((task) => {
    const choice = data.get(label + "-" + task) as Outcome;
    if (!Object.hasOwn(outcomes, choice)) throw new Error("각 과제의 결과를 선택해 주세요.");
    return [task, choice];
  });
  const mistakes = Number(data.get(label + "-mistakes"));
  if (!Number.isInteger(mistakes) || mistakes < 0 || mistakes > 99) throw new Error("잘못 누른 횟수는 0~99 사이로 입력해 주세요.");
  return {
    tasks: Object.fromEntries(results),
    mistakes,
    note: redact((data.get(label + "-note") ?? "").trim().slice(0, 1500)),
  };
}

function page(content: string) {
  return `<!doctype html><html lang="ko"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1"><title>Todo 사용성 평가</title>
  <style>
    :root{color-scheme:light dark;--line:light-dark(#ccd3dd,#4d5668);--card:light-dark(#fff,#212838);--ink:light-dark(#192539,#eff3fa)}
    body{font:16px/1.55 system-ui,sans-serif;background:light-dark(#f5f7fa,#151a25);color:var(--ink);margin:0}
    main{max-width:880px;margin:auto;padding:clamp(18px,5vw,52px)}h1{font-size:clamp(27px,5vw,40px);line-height:1.15;margin:0 0 16px}
    input,select,textarea,button{font:inherit;border:1px solid var(--line);border-radius:7px;padding:.42rem .65rem}
    h2{font-size:20px;margin:.1rem 0}.apps{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,310px),1fr));gap:16px;margin:22px 0}
    .app{border:1px solid var(--line);border-radius:15px;background:var(--card);padding:20px;min-width:0}
    .task{display:grid;gap:7px;margin:16px 0}.field{display:grid;gap:5px;margin-top:16px}
    textarea{resize:vertical;box-sizing:border-box;width:100%;min-height:84px}
    button,a.open{background:#215bc5;color:#fff;border:0;text-decoration:none;border-radius:8px;display:inline-block;padding:.5rem .8rem}
    a.open{margin:8px 0}footer{margin-top:20px}ol{padding-inline-start:1.4rem}li+li{margin-top:5px}
    :focus-visible{outline:3px solid #648bdb;outline-offset:3px}
  </style><main>${content}</main></html>`;
}

function taskForm(label: Variant, url: string) {
  const fields = Object.entries(tasks).map(([key, text]) =>
    `<label class="task">${text}<select name="${label}-${key}" required>
      <option value="">결과 선택</option>${Object.entries(outcomes).map(([value, name]) =>
          `<option value="${value}">${name}</option>`).join("")}
    </select></label>`).join("");
  return `<section class="app"><h2>앱 ${label}</h2>
    <a class="open" href="${url}" target="_blank" rel="noopener">앱 ${label} 열기</a>
    ${fields}
    <label class="field">잘못 누른 횟수<input name="${label}-mistakes" type="number" min="0" max="99" value="0" required></label>
    <label class="field">멈칫하거나 불편했던 곳<textarea name="${label}-note" maxlength="1500"></textarea></label>
  </section>`;
}

export async function openTodoUsability(
  projectRoot: string,
  results: [BenchmarkResult, BenchmarkResult?],
  repetition: number,
  options: { checkoutRoot?: string; beforeRepair?: boolean } = {},
) {
  if (!Number.isInteger(repetition) || repetition < 1) throw new Error("회차는 1 이상의 정수여야 합니다.");
  const entries = results.filter((result): result is BenchmarkResult => result !== undefined);
  if (options.beforeRepair && entries.length !== 1) throw new Error("복구 전후 비교에는 실행 ID 하나가 필요합니다.");
  if (entries.length === 2 && entries[0]!.id === entries[1]!.id) throw new Error("비교할 다른 실행을 지정해 주세요.");
  const previewInputs = await Promise.all(entries.map(async (result, index) => {
    if (!/^bench-[a-z0-9-]+$/.test(result.id) || !/^ralph-todo-app-v[234]$/.test(result.suite))
      throw new Error("Todo v2, v3 또는 v4의 실행이 필요합니다.");
    const observation = result.observations.find((item) => item.caseId === "todo-app" && item.repetition === repetition);
    const root = observation?.projectRoot;
    if (observation?.ralphStatus !== "pass" || !root)
      throw new Error("선택한 회차에 제공된 Todo 앱이 없습니다.");
    const head = await checkSnapshot(root, observation.deliveredHead);
    const edition = entries.length === 1 ? "" : index === 0 ? "기준판" : "개선판";
    return { root, result, head, edition, sessionId: observation.sessionId };
  }));
  if (options.beforeRepair) {
    const delivered = previewInputs[0]!;
    if (!delivered.sessionId) throw new Error("복구 전 앱의 기록이 없습니다.");
    const store = new RunStore((await ensureState(delivered.root)).root, delivered.sessionId);
    const previous = (await store.readAfter()).find((event) => event.type === "node.status" &&
      event.payload.nodeId === "integrate" && event.payload.status === "completed" &&
      event.payload.result?.outputHead && event.payload.result.outputHead !== delivered.head);
    const snapshot = previous?.type === "node.status" ? previous.payload.result : undefined;
    if (!snapshot?.workspace || !snapshot.outputHead) throw new Error("복구 전 통합본이 없습니다.");
    const head = await checkSnapshot(snapshot.workspace, snapshot.outputHead);
    previewInputs.unshift({ ...delivered, root: snapshot.workspace, head, edition: "자동 복구 전" });
    delivered.edition = "최종 반영본";
  }
  if (previewInputs.length === 2 && randomInt(2) === 1) previewInputs.reverse();

  const variants: Array<(typeof previewInputs)[number] & { label: Variant; preview: Awaited<ReturnType<typeof startTodoPreview>> }> = [];
  try {
    for (const snapshot of previewInputs) {
      const preview = await startTodoPreview(snapshot.root);
      variants.push({ ...snapshot, label: variants.length ? "B" : "A", preview });
    }
    const paths = await ensureState(projectRoot);
    const token = randomUUID();
    let url = "";
    let submitted = false;
    const server = createServer(async (request, response) => {
      const base = {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      };
      if (request.method === "GET" && request.url === "/") {
        const heading = variants.length === 2 ? "Todo A/B 사용성 평가" : "Todo 사용성 평가";
        response.writeHead(200, base).end(page(`<h1>${heading}</h1>
          <p>앱을 열어 같은 과제를 순서대로 수행하고, 어디에서 멈칫했는지 기록하세요.</p>
          <form action="/review/${token}" method="post"><div class="apps">
          ${variants.map(({ label, preview }) => taskForm(label, preview.url)).join("")}</div>
          <footer><button>평가 저장하고 실행 확인</button></footer></form>`));
        return;
      }
      if (request.method !== "POST" || request.url !== "/review/" + token ||
          request.headers.origin !== new URL(url).origin) {
        response.writeHead(404).end();
        return;
      }
      if (submitted) {
        response.writeHead(409, base).end(page("<h1>이미 평가를 저장했어요</h1>"));
        return;
      }
      submitted = true;
      try {
        const data = await inputs(request);
        const review: TodoUsabilityReview = {
          id: token, recordedAt: now(), repetition,
          runs: Object.fromEntries(variants.map(({ label, result, head }) =>
            [label, { id: result.id, suite: result.suite, head, finding: finding(data, label) }])),
        };
        const report = await writeBenchmarkUsabilityHistory(review, options.checkoutRoot);
        await writeJson(join(paths.root, "benchmarks", "usability", token + ".json"), review);
        const reveal = variants.map(({ label, result, edition, head }) => {
          const version = edition ? edition + " · " : "";
          return `<li>앱 ${label} · ${version}${result.id} (${result.suite}) · ${head.slice(0, 8)}</li>`;
        }).join("");
        response.writeHead(200, base).end(page(`<h1>평가를 저장했어요</h1><ul>${reveal}</ul>
          <p>${report ? "다운로드 폴더 밖 Ralph 실행 기록에 평가 메모가 남았어요." : "프로젝트의 Git 내부 실행 기록에 평가가 남았어요."}</p>`));
      } catch (error) {
        submitted = false;
        const message = error instanceof Error && ["각 과제의 결과를 선택해 주세요.", "평가 내용이 너무 깁니다.",
          "잘못 누른 횟수는 0~99 사이로 입력해 주세요."].includes(error.message)
          ? error.message : "평가를 저장할 수 없습니다.";
        response.writeHead(400, base).end(page(`<h1>${message}</h1><p>이전 화면으로 돌아가 다시 시도해 주세요.</p>`));
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("평가 화면을 열 수 없습니다.");
    url = `http://127.0.0.1:${address.port}/`;
    return {
      url, server,
      close() {
        server.close();
        for (const { preview } of variants) preview.close();
      },
    };
  } catch (error) {
    for (const { preview } of variants) preview.close();
    throw error;
  }
}

async function checkSnapshot(root: string, expected?: string) {
  const head = (await git(root, ["rev-parse", "HEAD"])).trim();
  if ((expected && head !== expected) ||
      (await git(root, ["status", "--porcelain", "--", "index.html", "styles.css", "src"])).trim()) {
    throw new Error("앱 파일이 측정 당시와 달라졌습니다.");
  }
  return head;
}
