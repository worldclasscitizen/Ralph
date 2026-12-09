import { test, expect } from "@playwright/test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openTodoUsability } from "../dist/benchmark-usability.js";
import { loadBenchmarkResult } from "../dist/benchmark.js";
import { RunStore } from "../dist/storage/run-store.js";
import { runCommand, writeJson } from "../dist/util.js";
import { git } from "../dist/workspace/manager.js";

async function fixture(parent, name, clipped = false) {
  const root = join(parent, name);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "index.html"), `<!doctype html><!-- fixture ${name} --><html lang="ko"><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>오늘 할 일</title><link rel="stylesheet" href="./styles.css">
<form id="create"><label>할 일<input placeholder="할 일 입력"></label>
<label>마감일 <span aria-hidden="true">선택</span><input type="date"></label><button>추가</button></form>
<p role="alert"></p><label>검색<input type="search"></label>
<fieldset><legend>상태 필터</legend>
<label><input type="radio" name="filter" value="all" checked><span>전체</span></label>
<label><input type="radio" name="filter" value="today"><span>오늘</span></label>
<label><input type="radio" name="filter" value="upcoming"><span>예정</span></label>
<label><input type="radio" name="filter" value="done"><span>완료</span></label>
</fieldset><ul></ul>
<button id="undo" hidden>삭제 취소</button><script type="module" src="./src/app.mjs"></script>`);
  await writeFile(join(root, "styles.css"), ".task-title{overflow-wrap:anywhere}input[type=radio]{position:absolute;opacity:0}" + (clipped
    ? "fieldset label{position:relative}fieldset input{inset:0;width:100%;height:100%;margin:0}.task-title{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}"
    : "input[type=radio]{pointer-events:none}"));
  await writeFile(join(root, "src/store.mjs"), "export {};\n");
  await writeFile(join(root, "src/app.mjs"), `
const input = document.querySelector('[placeholder="할 일 입력"]');
const due = document.querySelector('input[type=date]');
const error = document.querySelector('[role="alert"]');
const search = document.querySelector('input[type=search]');
const list = document.querySelector('ul');
const undo = document.querySelector('#undo');
let items = JSON.parse(localStorage.getItem('todos') || '[]');
let removed;
function render() {
  localStorage.setItem('todos', JSON.stringify(items));
  list.replaceChildren();
  const status = document.querySelector('input[type=radio]:checked').value;
  const matches = (item) => ({ all: true, today: item.due === '2026-03-18' && !item.done,
    upcoming: item.due > '2026-03-18' && !item.done, done: item.done })[status];
  for (const item of items.filter((entry) => matches(entry) && entry.title.includes(search.value))) {
    const row = document.createElement('li');
    const title = document.createElement('p');
    title.className = 'task-title';
    title.textContent = item.title;
    row.append(title);
    function action(label, perform) {
      const button = document.createElement('button');
      button.textContent = label;
      button.onclick = perform;
      row.append(button);
    }
    action('수정', () => {
      const editor = document.createElement('input');
      editor.setAttribute('aria-label', '할 일 수정');
      editor.value = item.title;
      row.replaceChildren(editor);
      action('저장', () => { item.title = editor.value; render(); });
      editor.focus();
    });
    action(item.done ? '다시 열기' : '완료', () => { item.done = !item.done; render(); });
    action('삭제', () => { removed = item; items = items.filter((entry) => entry !== item); undo.hidden = false; render(); });
    list.append(row);
  }
}
document.querySelector('#create').onsubmit = (event) => {
  event.preventDefault();
  if (!input.value.trim()) { error.textContent = '할 일을 입력하세요.'; return; }
  if (items.some((item) => item.title === input.value.trim())) { error.textContent = '이미 있는 할 일입니다.'; return; }
  items.push({ title: input.value.trim(), due: due.value });
  input.value = '';
  due.value = '';
  error.textContent = '';
  render();
};
undo.onclick = () => { items.push(removed); undo.hidden = true; render(); };
search.oninput = render;
document.querySelector('fieldset').onchange = render;
render();
`);
  await git(root, ["init"]);
  await git(root, ["add", "."]);
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "fixture"]);
  return root;
}

test("v3 checks keyboard operation and rejects a long title clipped without expansion", async () => {
  const root = await mkdtemp(join(tmpdir(), "ralph-todo-v3-browser-"));
  const script = fileURLToPath(new URL("../assets/benchmarks/todo-browser-scenarios.mjs", import.meta.url));
  try {
    const good = await fixture(root, "good");
    const bad = await fixture(root, "clipped", true);
    const results = await Promise.all([good, bad].map((app, index) =>
      runCommand(process.execPath, [script, app, join(root, String(index)), "--design-captures"], { timeoutMs: 15_000 })));
    expect(results[0].exitCode, results[0].stdout || results[0].stderr).toBe(0);
    expect(JSON.parse(results[0].stdout).screenshots).toHaveLength(9);
    expect(results[1].exitCode, results[1].stdout || results[1].stderr).toBe(1);
    expect(JSON.parse(results[1].stdout).checks).toContainEqual(expect.objectContaining({
      name: "Narrow viewport keeps long titles and row actions accessible", pass: false,
    }));
    expect(JSON.parse(results[1].stdout).checks.filter(({ pass }) => !pass)).toHaveLength(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("anonymous apps have isolated tasks and save human findings before revealing versions", async ({ page, context }) => {
  const root = await mkdtemp(join(tmpdir(), "ralph-todo-usability-"));
  let preview;
  try {
    await git(root, ["init"]);
    await writeFile(join(root, ".gitignore"), "/.ralph/benchmark-history/\n");
    const results = await Promise.all(["baseline", "candidate"].map(async (name) => {
      const app = await fixture(root, name);
      const result = {
        id: "bench-" + name, suite: "ralph-todo-app-v3",
        observations: [{ caseId: "todo-app", repetition: 1, ralphStatus: "pass", projectRoot: app }],
      };
      await writeJson(join(root, ".git/ralph/benchmarks", result.id + ".json"), result);
      return result;
    }));
    preview = await openTodoUsability(root, results, 1, { checkoutRoot: root });
    await page.goto(preview.url);
    await expect(page.getByRole("heading", { name: "Todo A/B 사용성 평가" })).toBeVisible();
    await expect(page.locator("main")).not.toContainText("bench-baseline");
    const [appA, appB] = await Promise.all(["A", "B"].map(async (label) => {
      const tab = await context.newPage();
      const url = await page.getByRole("link", { name: `앱 ${label} 열기` }).getAttribute("href");
      await tab.goto(url);
      return tab;
    }));
    await appA.getByPlaceholder("할 일 입력").fill("앱 A의 할 일");
    await appA.getByRole("button", { name: "추가" }).click();
    await expect(appA.getByText("앱 A의 할 일")).toBeVisible();
    await expect(appB.getByText("앱 A의 할 일")).toHaveCount(0);
    await Promise.all([appA.close(), appB.close()]);
    for (const select of await page.getByRole("combobox").all()) await select.selectOption("completed");
    await page.locator('textarea[name="B-note"]').fill("삭제 취소 위치를 찾기 어렵다.");
    await page.getByRole("button", { name: "평가 저장하고 실행 확인" }).click();
    await expect(page.getByRole("heading", { name: "평가를 저장했어요" })).toBeVisible();
    await expect(page.getByText(/기준판 · bench-baseline/)).toBeVisible();
    await expect(page.getByText(/개선판 · bench-candidate/)).toBeVisible();
    const [baseline, delivered] = results.map(({ observations }) => observations[0].projectRoot);
    const session = new RunStore(join(delivered, ".git/ralph"), "run-fixture");
    await session.journal.append({ type: "node.status", payload: {
      nodeId: "integrate", generation: 0, status: "completed", result: {
        nodeId: "integrate", generation: 0, inputDigest: "fixture", outcome: "completed", artifactIds: [], evidenceIds: [],
        workspace: baseline, outputHead: await git(baseline, ["rev-parse", "HEAD"]), summary: "First app",
      },
    } }, 1);
    results[1].observations[0].sessionId = session.runId;
    const repaired = await openTodoUsability(root, [results[1]], 1, { beforeRepair: true, checkoutRoot: root });
    try {
      await page.goto(repaired.url);
      await expect(page.getByRole("link", { name: /^앱 [AB] 열기$/ })).toHaveCount(2);
      await expect(page.locator("main")).not.toContainText("자동 복구 전");
    } finally {
      repaired.close();
    }
    await rm(join(root, "baseline"), { recursive: true });
    await rm(join(root, "candidate"), { recursive: true });
    const reports = join(root, ".ralph/benchmark-history/usability");
    const [report] = await readdir(reports);
    expect(await readFile(join(reports, report), "utf8")).toContain("삭제 취소 위치를 찾기 어렵다.");
    expect((await loadBenchmarkResult(root, "bench-candidate")).usabilityStatus).toBe("recorded");
  } finally {
    preview?.close();
    await rm(root, { recursive: true, force: true });
  }
});
