import assert from "node:assert/strict";
import { createServer } from "node:http";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, expect } from "@playwright/test";

const root = resolve(process.argv[2] ?? ".");
const output = resolve(process.argv[3] ?? ".");
if (process.argv[2] === "--preflight") {
  await access(chromium.executablePath());
  process.exit(0);
}
await mkdir(output, { recursive: true });
const assets = new Map([
  ["/", ["index.html", "text/html"]],
  ["/index.html", ["index.html", "text/html"]],
  ["/styles.css", ["styles.css", "text/css"]],
  ["/src/app.mjs", ["src/app.mjs", "text/javascript"]],
  ["/src/store.mjs", ["src/store.mjs", "text/javascript"]],
]);
const server = createServer(async (request, response) => {
  const target = assets.get(new URL(request.url, "http://localhost").pathname);
  try {
    if (!target) throw new Error("Missing asset");
    const body = await readFile(join(root, target[0]));
    response.writeHead(200, { "Content-Type": target[1] + "; charset=utf-8" }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((started) => server.listen(0, "127.0.0.1", started));
const url = "http://127.0.0.1:" + server.address().port + "/";
const browser = await chromium.launch();
const cases = [];
const failures = [];
const errorLog = [];
const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 } });
desktop.setDefaultTimeout(2500);
desktop.on("pageerror", (error) => errorLog.push(error.message));
await desktop.route("**/*", (route) => route.request().url().startsWith(url) ? route.continue() : route.abort());
const add = (page) => page.getByPlaceholder("할 일 입력");
const searchInput = (page) => page.getByLabel("검색", { exact: true });
const addTask = async (page, value) => {
  await add(page).fill(value);
  await add(page).press("Enter");
};
async function check(name, check) {
  try { await check(); cases.push({ name, pass: true }); }
  catch (error) { failures.push(name); cases.push({ name, pass: false, reason: String(error.message).slice(0, 1000) }); }
}
try {
  await desktop.goto(url);
  await check("Keyboard add and duplicate protection", async () => {
    await addTask(desktop, "회의 자료 준비");
    await addTask(desktop, "회의 자료 준비");
    await expect(desktop.getByText("회의 자료 준비", { exact: true })).toHaveCount(1, { timeout: 2500 });
    await addTask(desktop, "이번 주 일정 확인");
    await expect(desktop.getByText("이번 주 일정 확인", { exact: true })).toBeVisible({ timeout: 2500 });
  });
  await check("Reload with persisted items", async () => {
    await desktop.reload();
    await expect(desktop.getByText("회의 자료 준비", { exact: true })).toBeVisible({ timeout: 2500 });
  });
  await check("Live search and clear", async () => {
    const search = searchInput(desktop);
    await search.fill("일정");
    await expect(desktop.getByText("이번 주 일정 확인", { exact: true })).toBeVisible({ timeout: 2500 });
    await expect(desktop.getByText("회의 자료 준비", { exact: true })).toHaveCount(0, { timeout: 2500 });
    await search.fill("");
  });
  await check("Rename, complete and reopen", async () => {
    await addTask(desktop, "초안 검토");
    const row = (title) => desktop.getByRole("listitem").filter({ hasText: title });
    await row("초안 검토").getByRole("button", { name: "수정", exact: true }).click();
    await desktop.getByRole("textbox", { name: "할 일 수정", exact: true }).fill("완성본 검토");
    await desktop.getByRole("button", { name: "저장", exact: true }).click();
    await row("완성본 검토").getByRole("button", { name: "완료", exact: true }).click();
    const filters = desktop.getByRole("group", { name: "상태 필터" });
    await filters.getByRole("button", { name: "완료", exact: true }).click();
    try {
      await expect(row("완성본 검토")).toBeVisible({ timeout: 2500 });
      await row("완성본 검토").getByRole("button", { name: "다시 열기", exact: true }).click();
      await expect(row("완성본 검토")).toHaveCount(0, { timeout: 2500 });
    } finally {
      await filters.getByRole("button", { name: "전체", exact: true }).click();
    }
  });
  await check("Today and upcoming dates combine with the search", async () => {
    const [today, tomorrow] = await desktop.evaluate(() => [0, 1].map((offset) => {
      const date = new Date();
      date.setDate(date.getDate() + offset);
      return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
    }));
    const due = desktop.locator("form").filter({ has: add(desktop) }).getByLabel(/마감일/);
    await due.fill(today);
    await addTask(desktop, "오늘 자료 검토");
    await due.fill(tomorrow);
    await addTask(desktop, "내일 자료 검토");
    const filters = desktop.getByRole("group", { name: "상태 필터" });
    const search = searchInput(desktop);
    try {
      await filters.getByRole("button", { name: "오늘", exact: true }).click();
      await expect(desktop.getByText("오늘 자료 검토", { exact: true })).toBeVisible({ timeout: 2500 });
      await expect(desktop.getByText("내일 자료 검토", { exact: true })).toHaveCount(0, { timeout: 2500 });
      await filters.getByRole("button", { name: "예정", exact: true }).click();
      await search.fill("자료 검토");
      await expect(desktop.getByText("내일 자료 검토", { exact: true })).toBeVisible({ timeout: 2500 });
      await expect(desktop.getByText("오늘 자료 검토", { exact: true })).toHaveCount(0, { timeout: 2500 });
    } finally {
      await search.fill("");
      await filters.getByRole("button", { name: "전체", exact: true }).click();
    }
  });
  await check("Delete and restore by undo", async () => {
    const task = desktop.getByText("회의 자료 준비", { exact: true });
    await desktop.getByRole("listitem").filter({ has: task }).getByRole("button", { name: "삭제", exact: true }).click();
    await expect(task).toHaveCount(0, { timeout: 2500 });
    await desktop.getByRole("button", { name: "삭제 취소", exact: true }).click();
    await expect(task).toBeVisible({ timeout: 2500 });
    await expect(desktop.getByText("이번 주 일정 확인", { exact: true })).toBeVisible({ timeout: 2500 });
  });
  await desktop.screenshot({ path: join(output, "todo-desktop.png"), fullPage: true });
  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 1 });
  mobile.setDefaultTimeout(2500);
  await mobile.route("**/*", (route) => route.request().url().startsWith(url) ? route.continue() : route.abort());
  await mobile.goto(url);
  await check("Mobile layout and labeled entry", async () => {
    await addTask(mobile, "장보기");
    await expect(mobile.getByText("장보기", { exact: true })).toBeVisible({ timeout: 2500 });
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  });
  await mobile.screenshot({ path: join(output, "todo-mobile.png"), fullPage: true });
  await check("No browser runtime errors", () => assert.deepEqual(errorLog, []));
  const report = {
    checks: cases, passed: cases.length - failures.length, total: cases.length,
    captures: [
      { route: "/", viewport: "1440 × 900", seed: "Task creation, completion, filters and deletion recovery", file: "todo-desktop.png" },
      { route: "/", viewport: "390 × 844", seed: "A new mobile user adds a task", file: "todo-mobile.png" },
    ],
  };
  await writeFile(join(output, "todo-browser-checks.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
  if (failures.length) process.exitCode = 1;
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise((closed) => server.close(closed));
}
