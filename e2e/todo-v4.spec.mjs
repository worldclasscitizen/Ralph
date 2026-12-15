import { test, expect } from "@playwright/test";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";

// Deliberately small reference UI. Three injected faults exercise the verifier, not an AI.
const html =
  '<!doctype html><html lang="ko"><meta name="viewport" content="width=device-width,initial-scale=1"><form><input placeholder="할 일 입력" aria-label="할 일 입력"><label>\n 마감일 (선택) <input type="date"></label><button>추가</button></form><input type="search" aria-label="검색"><select aria-label="상태 필터"><option>전체</option><option>오늘</option><option>예정</option><option>완료</option></select><div role="alert"></div><ul></ul><button id="undo" hidden>삭제 취소</button><script type="module" src="./src/app.mjs"></script></html>';

function referenceApp(faulty) {
  const el = (s) => document.querySelector(s);
  const field = el("form input"),
    date = el("[type=date]"),
    alert = el("[role=alert]");
  const undo = el("#undo"),
    search = el("[type=search]"),
    filter = el("select");
  let tasks = JSON.parse(localStorage.getItem("tasks") || "[]"),
    removed;
  const exists = (title) =>
    tasks.some((t) => t.title.toLowerCase() === title.toLowerCase());
  function save(next) {
    try {
      localStorage.setItem("tasks", JSON.stringify(next));
    } catch {
      alert.textContent = "저장 실패";
      if (faulty) field.value = "";
      return false;
    }
    tasks = next;
    alert.textContent = "";
    render();
    return true;
  }
  function render() {
    el("ul").replaceChildren();
    for (const t of tasks) {
      if (!t.title.includes(search.value)) continue;
      if (filter.value === "오늘" && (t.done || t.date !== "2026-03-18"))
        continue;
      if (filter.value === "예정" && (t.done || t.date <= "2026-03-18"))
        continue;
      if (filter.value === "완료" && !t.done) continue;
      const row = document.createElement("li");
      el("ul").append(row);
      const title = document.createElement("span");
      title.textContent = t.title;
      row.append(title);
      function button(name, fn) {
        const b = document.createElement("button");
        b.textContent = name;
        b.onclick = fn;
        row.append(b);
      }
      button("수정", () => {
        const edit = document.createElement("input");
        edit.setAttribute("aria-label", "할 일 수정");
        edit.value = t.title;
        row.append(edit);
        button("저장", () => {
          const value = edit.value.trim();
          if (!faulty && !value) {
            alert.textContent = "빈 제목";
            return;
          }
          if (!faulty && exists(value)) {
            alert.textContent = "중복 제목";
            return;
          }
          save(tasks.map((x) => (x === t ? { ...t, title: value } : x)));
        });
      });
      button(t.done ? "다시 열기" : "완료", () =>
        save(tasks.map((x) => (x === t ? { ...x, done: !x.done } : x))),
      );
      button("삭제", () => {
        removed = t;
        undo.hidden = false;
        save(tasks.filter((x) => x !== t));
      });
    }
  }
  undo.onclick = () => {
    if (!faulty && exists(removed.title)) {
      alert.textContent = "중복 복원 불가";
      return;
    }
    save([...tasks, removed]);
    undo.hidden = true;
  };
  search.oninput = filter.onchange = render;
  el("form").onsubmit = (e) => {
    e.preventDefault();
    const title = field.value.trim();
    if (!title || exists(title)) {
      alert.textContent = "입력 오류";
      return;
    }
    if (save([...tasks, { title, date: date.value }])) field.value = "";
  };
  render();
}

test("v4 recognizes multiline date labels and catches invalid edits, duplicates and lost input", async ({}, info) => {
  test.setTimeout(60000);
  const dir = info.outputPath("v4");
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "index.html"), html);
  await writeFile(join(dir, "styles.css"), "");
  await writeFile(join(dir, "src/store.mjs"), "");
  for (const faulty of [false, true]) {
    await writeFile(
      join(dir, "src/app.mjs"),
      "(" + referenceApp.toString() + ")(" + faulty + ")",
    );
    const output = join(dir, String(faulty));
    const status = await promisify(execFile)(process.execPath, [
      resolve("assets/benchmarks/todo-browser-v4.mjs"),
      dir,
      output,
      "--design-captures",
    ]).then(
      () => 0,
      (e) => e.code,
    );
    const report = JSON.parse(
      await readFile(join(output, "todo-browser-v4.json"), "utf8"),
    );
    const failed = report.checks.filter((t) => !t.pass);
    expect(failed, JSON.stringify(failed)).toHaveLength(faulty ? 3 : 0);
    expect(report.total).toBe(8);
    expect(report.screenshots).toHaveLength(9);
    expect(status).toBe(faulty ? 1 : 0);
    if (faulty)
      expect(failed.map((t) => t.name.split(" ")[0])).toEqual([
        "Undo",
        "Reject",
        "Failed",
      ]);
  }
});
