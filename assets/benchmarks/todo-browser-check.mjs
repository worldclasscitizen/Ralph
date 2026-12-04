import assert from "node:assert/strict";
import { createServer } from "node:http";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, expect } from "@playwright/test";

const root = resolve(process.argv[2] ?? ".");
const output = resolve(process.argv[3] ?? ".");
const v2 = process.argv.includes("--v2");
const captureDesign = v2 && process.argv.includes("--design-captures");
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
  if (v2 && await page.getByRole("button", { name: "추가", exact: true }).count())
    await page.getByRole("button", { name: "추가", exact: true }).press("Enter");
  else await add(page).press("Enter");
};
const dateInput = (page) => v2
  ? page.getByLabel("마감일", { exact: true })
  : page.locator("form").filter({ has: add(page) }).getByLabel(/마감일/);
const taskRow = (page, title) => v2
  ? page.locator("li, [role=listitem], tr, [role=row], article, [role=article]")
    .filter({ has: page.getByText(title, { exact: true }) }).last()
  : page.getByRole("listitem").filter({ hasText: title });
async function filterTasks(page, name) {
  const label = { name: "상태 필터", exact: true };
  if (!v2) {
    await page.getByRole("group", label).getByRole("button", { name, exact: true }).click();
    return;
  }
  const select = page.getByRole("combobox", label);
  if (await select.count()) {
    await select.selectOption({ label: name });
    return;
  }
  const area = page.getByRole("group", label).or(page.getByRole("tablist", label))
    .or(page.getByRole("radiogroup", label)).or(page.getByRole("navigation", label));
  const choice = { name, exact: true };
  await area.getByRole("button", choice).or(area.getByRole("tab", choice))
    .or(area.getByRole("radio", choice)).click();
}

async function captureDesignStates() {
  const captures = [];
  for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]]) {
    const page = await browser.newPage({
      viewport: { width, height }, isMobile: device === "mobile", deviceScaleFactor: 1, timezoneId: "Asia/Seoul",
    });
    try {
      page.setDefaultTimeout(2500);
      await page.route("**/*", (route) => route.request().url().startsWith(url) ? route.continue() : route.abort());
      await page.clock.setFixedTime(new Date("2026-03-18T10:00:00+09:00"));
      await page.goto(url);
      const capture = async (state) => {
        const file = `todo-${device}-${state}.png`;
        await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
        await page.screenshot({ path: join(output, file), fullPage: true, animations: "disabled", caret: "hide" });
        captures.push({ state, device, viewport: `${width} × ${height}`, file });
      };
      await capture("empty");
      await dateInput(page).fill("2026-03-18");
      await addTask(page, "회의 자료 준비");
      await dateInput(page).fill("2026-03-19");
      await addTask(page, "다음 주 발표 순서와 필요한 자료 확인하기");
      await addTask(page, "장보기");
      await taskRow(page, "장보기").getByRole("button", { name: "완료", exact: true }).click();
      await expect(page.getByText("회의 자료 준비", { exact: true })).toBeVisible();
      await capture("populated");
      await taskRow(page, "회의 자료 준비").getByRole("button", { name: "삭제", exact: true }).click();
      await expect(page.getByRole("button", { name: "삭제 취소", exact: true })).toBeVisible();
      await capture("undo");
    } finally {
      await page.close();
    }
  }
  return captures;
}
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
    const row = (title) => taskRow(desktop, title);
    await row("초안 검토").getByRole("button", { name: "수정", exact: true }).click();
    await desktop.getByRole("textbox", { name: "할 일 수정", exact: true }).fill("완성본 검토");
    await desktop.getByRole("button", { name: "저장", exact: true }).click();
    await row("완성본 검토").getByRole("button", { name: "완료", exact: true }).click();
    await filterTasks(desktop, "완료");
    try {
      await expect(row("완성본 검토")).toBeVisible({ timeout: 2500 });
      await row("완성본 검토").getByRole("button", { name: "다시 열기", exact: true }).click();
      await expect(row("완성본 검토")).toHaveCount(0, { timeout: 2500 });
    } finally {
      await filterTasks(desktop, "전체");
    }
  });
  await check("Today and upcoming dates combine with the search", async () => {
    const [today, tomorrow] = await desktop.evaluate(() => [0, 1].map((offset) => {
      const date = new Date();
      date.setDate(date.getDate() + offset);
      return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
    }));
    const due = dateInput(desktop);
    await due.fill(today);
    await addTask(desktop, "오늘 자료 검토");
    await due.fill(tomorrow);
    await addTask(desktop, "내일 자료 검토");
    const search = searchInput(desktop);
    try {
      await filterTasks(desktop, "오늘");
      await expect(desktop.getByText("오늘 자료 검토", { exact: true })).toBeVisible({ timeout: 2500 });
      await expect(desktop.getByText("내일 자료 검토", { exact: true })).toHaveCount(0, { timeout: 2500 });
      await filterTasks(desktop, "예정");
      await search.fill("자료 검토");
      await expect(desktop.getByText("내일 자료 검토", { exact: true })).toBeVisible({ timeout: 2500 });
      await expect(desktop.getByText("오늘 자료 검토", { exact: true })).toHaveCount(0, { timeout: 2500 });
    } finally {
      await search.fill("");
      await filterTasks(desktop, "전체");
    }
  });
  await check("Delete and restore by undo", async () => {
    const task = desktop.getByText("회의 자료 준비", { exact: true });
    const row = v2 ? taskRow(desktop, "회의 자료 준비") : desktop.getByRole("listitem").filter({ has: task });
    await row.getByRole("button", { name: "삭제", exact: true }).click();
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
    const title = v2 ? "다음 주 발표 순서와 필요한 자료를 팀원들과 함께 확인하기" : "장보기";
    await addTask(mobile, title);
    await expect(mobile.getByText(title, { exact: true })).toBeVisible({ timeout: 2500 });
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  });
  await mobile.screenshot({ path: join(output, "todo-mobile.png"), fullPage: true });
  await check("No browser runtime errors", () => assert.deepEqual(errorLog, []));
  const designCaptures = captureDesign && failures.length === 0 ? await captureDesignStates() : undefined;
  const report = {
    checks: cases, passed: cases.length - failures.length, total: cases.length,
    captures: [
      { route: "/", viewport: "1440 × 900", seed: "Task creation, completion, filters and deletion recovery", file: "todo-desktop.png" },
      { route: "/", viewport: "390 × 844", seed: "A new mobile user adds a task", file: "todo-mobile.png" },
    ],
    ...(designCaptures ? { designCaptures } : {}),
  };
  await writeFile(join(output, "todo-browser-checks.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
  if (failures.length) process.exitCode = 1;
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise((closed) => server.close(closed));
}
