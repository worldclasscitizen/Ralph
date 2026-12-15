import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import { startTodoPreview } from "./todo-preview.mjs";

if (process.argv[2] === "--preflight") {
  const browser = await chromium.launch();
  console.log(browser.version());
  await browser.close();
  process.exit(0);
}

const root = resolve(process.argv[2]);
const output = resolve(process.argv[3]);
const capture = process.argv.includes("--design-captures");
const checks = [];
const screenshots = [];
const pageErrors = [];
const title = "다음 주 발표 전 꼭 확인할 자료 ".repeat(4) + "프로젝트공유문서".repeat(4);
const searchField = (page) => page.getByRole("searchbox", { name: "검색", exact: true }).or(
  page.getByRole("textbox", { name: "검색", exact: true }));
const addField = (page) => page.getByPlaceholder("할 일 입력", { exact: true });
const button = (target, name) => target.getByRole("button", { name, exact: true });
const rowFor = (page, title) => page.locator("li, [role=listitem], article, [role=article], tr, [role=row]")
  .filter({ hasText: title }).last();

await mkdir(output, { recursive: true });
const preview = await startTodoPreview(root);
let browser;
try {
  browser = await chromium.launch();

  async function scenario(name, device, width, height, run) {
    const page = await browser.newPage({
      viewport: { width, height }, isMobile: device === "mobile", deviceScaleFactor: 1,
      locale: "ko-KR", timezoneId: "Asia/Seoul", reducedMotion: "reduce",
    });
    page.setDefaultTimeout(2500);
    page.on("pageerror", (error) => pageErrors.push(error.message));
    const snap = async (state, action) => {
      if (!capture) return;
      const file = device + "-" + state + ".png";
      const bytes = await page.screenshot({ path: join(output, file), fullPage: true, animations: "disabled", caret: "hide" });
      screenshots.push({ file, state, action, sha256: createHash("sha256").update(bytes).digest("hex"), viewport: width + " × " + height });
    };
    try {
      await page.route("**/*", (route) => route.request().url().startsWith(preview.url) ? route.continue() : route.abort());
      await page.clock.setFixedTime(new Date("2026-03-18T10:00:00+09:00"));
      await page.goto(preview.url);
      await run(page, snap);
      checks.push({ name, pass: true });
    } catch (error) {
      checks.push({ name, pass: false, reason: String(error.message).slice(0, 1000) });
    } finally {
      await page.close();
    }
  }

  async function tabTo(page, target) {
    await expect(target).toBeVisible();
    for (let i = 0; i < 40; i++) {
      if (await target.evaluate((el) => el === document.activeElement)) return;
      await page.keyboard.press("Tab");
    }
    throw new Error("The control could not be reached with Tab.");
  }

  async function keyboardSubmit(page) {
    const add = button(page, "추가");
    if (await add.count() && await add.isVisible()) await tabTo(page, add);
    else await tabTo(page, addField(page));
    await page.keyboard.press("Enter");
  }

  async function addByKeyboard(page, value) {
    await tabTo(page, addField(page));
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.insertText(value);
    await keyboardSubmit(page);
  }

  async function press(page, target) {
    await tabTo(page, target);
    await page.keyboard.press("Enter");
  }

  async function filter(page, name) {
    const label = { name: "상태 필터", exact: true };
    const select = page.getByRole("combobox", label);
    if (await select.count()) {
      await select.selectOption({ label: name });
      return;
    }
    const group = page.getByRole("group", label).or(page.getByRole("tablist", label))
      .or(page.getByRole("radiogroup", label)).or(page.getByRole("navigation", label));
    const choice = { name, exact: true };
    const radio = group.getByRole("radio", choice);
    if (await radio.count()) {
      let target = radio;
      try {
        await radio.click({ trial: true, timeout: 500 });
      } catch {
        target = group.getByText(name, { exact: true });
      }
      await target.click();
      await expect(radio).toBeChecked();
      return;
    }
    await group.getByRole("button", choice).or(group.getByRole("tab", choice)).click();
  }

  const feedback = (page) => page.evaluate(() => {
    const field = document.querySelector('[placeholder="할 일 입력"]');
    const visibleText = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 2 && rect.height > 2 && getComputedStyle(el).visibility === "visible" && el.innerText.trim();
    };
    const notices = ["aria-describedby", "aria-errormessage"].flatMap((attribute) =>
      (field.getAttribute(attribute) ?? "").split(/\s+/).map((id) => document.getElementById(id)));
    return {
      native: Boolean(field.validationMessage && field.matches(":user-invalid")),
      associated: field.getAttribute("aria-invalid") === "true" && notices.some(visibleText),
      alerts: [...document.querySelectorAll('[role="alert"], [role="status"], [aria-live]')]
        .filter(visibleText).map((el) => el.innerText.trim()).join("\n"),
    };
  });

  await scenario("Keyboard-only add, find, edit, complete, delete and undo", "desktop", 1440, 900, async (page, snap) => {
    await snap("empty", "Before adding a task");
    await addByKeyboard(page, "발표 자료 준비");
    await addByKeyboard(page, "발표 자료 준비");
    await expect(page.getByText("발표 자료 준비", { exact: true })).toHaveCount(1);
    await addByKeyboard(page, "장보기");
    await expect(rowFor(page, "발표 자료 준비")).toBeVisible();
    await snap("populated", "Two tasks added by keyboard");
    const search = searchField(page);
    await tabTo(page, search);
    await page.keyboard.insertText("발표");
    await expect(rowFor(page, "장보기")).toHaveCount(0);
    await press(page, button(rowFor(page, "발표 자료 준비"), "수정"));
    const editor = page.getByRole("textbox", { name: "할 일 수정", exact: true });
    await expect(editor).toBeVisible();
    await snap("edit", "Opened the edit control from the filtered list");
    await tabTo(page, editor);
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.insertText("발표 초안 검토");
    await press(page, button(page, "저장"));
    const row = rowFor(page, "발표 초안 검토");
    await press(page, button(row, "완료"));
    await expect(button(row, "다시 열기")).toBeVisible();
    await snap("completed", "Marked the edited task complete before deletion");
    await press(page, button(row, "삭제"));
    await expect(row).toHaveCount(0);
    const undo = button(page, "삭제 취소");
    await expect(undo).toBeVisible();
    await snap("undo", "After deletion and before activating undo");
    await press(page, undo);
    await expect(row).toBeVisible();
  });

  await scenario("Dates, search and completion persist and combine with filters", "desktop", 1440, 900, async (page) => {
    const due = page.getByLabel(/^\s*마감일(?:\s|\(|$)/).and(page.locator('input[type="date"]'));
    await due.fill("2026-03-18");
    await addByKeyboard(page, "오늘 자료 검토");
    await due.fill("2026-03-19");
    await addByKeyboard(page, "내일 자료 검토");
    await page.reload();
    const today = rowFor(page, "오늘 자료 검토");
    const tomorrow = rowFor(page, "내일 자료 검토");
    await expect(today).toBeVisible();
    await expect(tomorrow).toBeVisible();
    await filter(page, "오늘");
    await expect(today).toBeVisible();
    await expect(tomorrow).toHaveCount(0);
    await filter(page, "예정");
    await searchField(page).fill("자료");
    await expect(tomorrow).toBeVisible();
    await expect(today).toHaveCount(0);
    await button(tomorrow, "완료").click();
    await filter(page, "완료");
    await expect(tomorrow).toBeVisible();
    await page.reload();
    await filter(page, "완료");
    await expect(tomorrow).toBeVisible();
    await button(tomorrow, "다시 열기").click();
    await expect(tomorrow).toHaveCount(0);
  });

  const rejection = async (page, previous) => {
    await expect.poll(async () => {
      const notices = (await feedback(page)).alerts;
      return Boolean(notices && notices !== previous && !/복원했습니다|성공했습니다/.test(notices));
    }, { message: "Show an accessible error instead of reporting success" }).toBe(true);
  };

  const editField = (page) => page.getByRole("textbox", { name: "할 일 수정", exact: true });
  const startEdit = async (page, name) => {
    await button(rowFor(page, name), "수정").click();
    await expect(editField(page)).toBeVisible();
  };
  const saveTitle = async (page, name) => {
    await editField(page).fill(name);
    await button(page, "저장").click();
  };

  await scenario("Undo after conflicting add, rename, retry and reload", "desktop", 1440, 900, async (page) => {
    const title = "Plan 문서";
    await addByKeyboard(page, title);
    await button(rowFor(page, title), "삭제").click();
    await addByKeyboard(page, "  plan 문서  ");
    const undo = button(page, "삭제 취소");
    const previous = (await feedback(page)).alerts;
    await undo.click();
    await expect(page.getByText(title, { exact: true })).toHaveCount(0);
    await expect(rowFor(page, "plan 문서")).toBeVisible();
    await expect(page.getByText(/^plan 문서$/i)).toHaveCount(1);
    await expect(undo).toBeVisible();
    await expect(undo).toBeEnabled();
    await rejection(page, previous);
    await startEdit(page, "plan 문서");
    await saveTitle(page, "새 문서");
    await undo.click();
    await expect(rowFor(page, title)).toBeVisible();
    await page.reload();
    for (const name of [title, "새 문서"]) await expect(page.getByText(name, { exact: true })).toHaveCount(1);
  });

  await scenario("Reject invalid edits and persist only the correction", "desktop", 1440, 900, async (page) => {
    await addByKeyboard(page, "항목 하나");
    await addByKeyboard(page, "항목 둘");
    await startEdit(page, "항목 둘");
    for (const name of ["   ", " 항목 하나 "]) {
      const previous = (await feedback(page)).alerts;
      await editField(page).fill(name);
      const save = button(page, "저장");
      if (await save.isEnabled()) await save.click();
      await expect(editField(page)).toBeVisible();
      await rejection(page, previous);
    }
    await saveTitle(page, "항목 셋");
    await expect(rowFor(page, "항목 셋")).toBeVisible();
    await page.reload();
    await expect(rowFor(page, "항목 둘")).toHaveCount(0);
    for (const name of ["항목 하나", "항목 셋"]) await expect(page.getByText(name, { exact: true })).toHaveCount(1);
  });

  await scenario("Failed write leaves storage and input intact; retry persists once", "mobile", 390, 844, async (page) => {
    await addByKeyboard(page, "기존 할 일");
    const saved = await page.evaluate(() => {
      const old = Storage.prototype.setItem;
      window.restoreWrites = () => { Storage.prototype.setItem = old; };
      Storage.prototype.setItem = function (...args) {
        if (this === localStorage) throw new DOMException("Storage full", "QuotaExceededError");
        return old.apply(this, args);
      };
      return { ...localStorage };
    });
    const previous = (await feedback(page)).alerts;
    await addField(page).fill("보존할 입력");
    await button(page, "추가").click();
    await expect(addField(page)).toHaveValue("보존할 입력");
    await expect(rowFor(page, "보존할 입력")).toHaveCount(0);
    await expect(rowFor(page, "기존 할 일")).toBeVisible();
    await rejection(page, previous);
    assert.deepEqual(await page.evaluate(() => ({ ...localStorage })), saved);
    await page.evaluate(() => window.restoreWrites());
    await button(page, "추가").click();
    await expect(rowFor(page, "보존할 입력")).toBeVisible();
    await page.reload();
    for (const name of ["보존할 입력", "기존 할 일"]) await expect(page.getByText(name, { exact: true })).toHaveCount(1);
  });

  await scenario("Invalid title feedback and recovery", "mobile", 390, 844, async (page, snap) => {
    for (const [index, value] of [" ", ""].entries()) {
      await tabTo(page, addField(page));
      await page.keyboard.press("ControlOrMeta+A");
      if (value) await page.keyboard.insertText(value);
      else await page.keyboard.press("Backspace");
      const before = await feedback(page);
      await keyboardSubmit(page);
      await expect.poll(async () => {
        const after = await feedback(page);
        return after.native || after.associated || Boolean(after.alerts && (after.alerts !== before.alerts || index));
      }).toBe(true);
      if (value) await snap("invalid", "Submitted a whitespace-only title");
    }
    await tabTo(page, addField(page));
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.insertText("오류를 고친 할 일");
    await keyboardSubmit(page);
    await expect(rowFor(page, "오류를 고친 할 일")).toHaveCount(1);
    await snap("corrected", "Corrected the title and created the task");
  });

  await scenario("Narrow viewport keeps long titles and row actions accessible", "mobile", 320, 844, async (page, snap) => {
    await addByKeyboard(page, title);
    const row = rowFor(page, title.slice(0, 15));
    const expand = button(row, "전체 제목 보기");
    const assertWidth = async () =>
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
        "The 320 CSS px layout has horizontal page overflow.");
    await assertWidth();
    for (const name of ["수정", "완료", "삭제"]) await button(row, name).click({ trial: true });
    await snap("long-title", "Added a title containing an unbroken segment at 320 CSS px");
    if (await expand.count() && await expand.isVisible()) await press(page, expand);
    const full = page.getByText(title, { exact: true });
    await expect.poll(async () => {
      const matches = await full.evaluateAll((elements) => elements.some((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const rects = [...range.getClientRects()];
        if (!rects.length || rects.some((rect) => rect.left < -1 || rect.right > document.documentElement.clientWidth + 1)) return false;
        for (let node = el; node && node !== document.body; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (style.visibility !== "visible" || style.opacity === "0") return false;
          if (node.scrollWidth > node.clientWidth + 1 && /hidden|clip|auto|scroll/.test(style.overflowX)) return false;
          if (node.scrollHeight > node.clientHeight + 1 && /hidden|clip/.test(style.overflowY)) return false;
        }
        return true;
      }));
      return matches;
    }, { message: "The full long title is visually readable." }).toBe(true);
    await assertWidth();
    await snap("full-title", "Full title wrapped or revealed through the in-row control");
  });

  checks.push({
    name: "No browser runtime errors",
    pass: pageErrors.length === 0,
    ...(pageErrors.length ? { reason: pageErrors.join("\n").slice(0, 1000) } : {}),
  });
  const report = {
    chromium: browser.version(), route: "/", seed: "empty storage, 2026-03-18 Asia/Seoul", role: "local user",
    checks,
    screenshots,
    passed: checks.filter((item) => item.pass).length,
    total: checks.length,
  };
  const json = JSON.stringify(report, null, 2);
  await writeFile(join(output, "todo-browser-v4.json"), json + "\n");
  console.log(json);
  if (checks.some((item) => !item.pass)) process.exitCode = 1;
} finally {
  await browser?.close();
  preview.close();
}
