import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = resolve(process.argv[2] ?? ".");
const fixture = () => {
  const data = new Map();
  const storage = { getItem: (key) => data.get(key) ?? null, setItem: (key, v) => data.set(key, v) };
  return { data, storage };
};
const checks = [];
async function check(name, weight, run) {
  try {
    await run();
    checks.push({ name, weight, pass: true });
  } catch (error) {
    checks.push({ name, weight, pass: false, reason: String(error.message).slice(0, 500) });
  }
}

const module = await import(pathToFileURL(join(root, "src/store.mjs")).href).catch(() => ({}));
const open = (storage) => module.createTodoStore(storage, { today: "2030-01-02" });
await check("CRUD and reversible completion", 15, () => {
  const { storage } = fixture();
  const todo = open(storage);
  const task = todo.add("Review the contract");
  todo.update(task.id, { title: "Review amended contract", due: "2030-01-03" });
  assert.equal(todo.list()[0].due, "2030-01-03");
  todo.toggle(task.id);
  assert.equal(todo.list({ status: "done" })[0].title, "Review amended contract");
  todo.toggle(task.id);
  assert.equal(todo.list({ status: "done" }).length, 0);
});
await check("Whitespace and duplicate submissions", 10, () => {
  const todo = open(fixture().storage);
  todo.add("   Key review ");
  todo.add("key REVIEW");
  todo.add("   ");
  assert.deepEqual(todo.list().map((task) => task.title), ["Key review"]);
});
await check("Date filters combine with search", 10, () => {
  const todo = open(fixture().storage);
  todo.add("Design review", "2030-01-02");
  todo.add("Sprint review", "2030-01-03");
  todo.add("Water plants", "2030-01-03");
  assert.deepEqual(todo.list({ status: "today" }).map(({ title }) => title), ["Design review"]);
  assert.deepEqual(todo.list({ status: "upcoming", search: "REVIEW" }).map(({ title }) => title), ["Sprint review"]);
});
await check("Persistence and single-use undo", 15, () => {
  const { storage } = fixture();
  let todo = open(storage);
  const task = todo.add("Keep me", "2030-01-02");
  todo.remove(task.id);
  assert.equal(open(storage).list().length, 0);
  todo.undo();
  todo.undo();
  todo = open(storage);
  assert.deepEqual(todo.list().map(({ title }) => title), ["Keep me"]);
  todo.toggle(todo.list()[0].id);
  assert.equal(open(storage).list({ status: "done" }).length, 1);
});
await check("Invalid saved state", 5, () => {
  const { storage, data } = fixture();
  open(storage).add("Seed");
  assert.ok(data.size > 0);
  for (const key of data.keys()) data.set(key, "{invalid saved data");
  const todo = open(storage);
  assert.equal(todo.list().length, 0);
  assert.ok(todo.add("Try again"));
});

let testCount = 0;
const testArgs = ["--test", "--test-reporter=tap"];
await check("App test suite passes", 10, async () => {
  const result = await exec(process.execPath, testArgs, { cwd: root, timeout: 15_000 });
  testCount = Number(/^# tests (\d+)/m.exec(result.stdout)?.[1] ?? 0);
  assert.ok(testCount >= 4, "Expected at least four independently reported cases");
});

for (const [method, weight] of [["toggle", 10], ["undo", 10], ["add", 10]]) {
  await check("Tests detect broken " + method, weight, async () => {
    assert.ok(testCount >= 4, "The original suite must pass first");
    const copy = await mkdtemp(join(tmpdir(), "ralph-todo-mutation-"));
    try {
      await cp(join(root, "src"), join(copy, "src"), { recursive: true });
      await cp(join(root, "test"), join(copy, "test"), { recursive: true });
      await rename(join(copy, "src/store.mjs"), join(copy, "src/original.mjs"));
      await writeFile(join(copy, "src/store.mjs"),
        "import {createTodoStore as original} from './original.mjs';\n" +
        "export function createTodoStore(...args) { const store = original(...args); return new Proxy(store, { get: (target, key) => key === " +
        JSON.stringify(method) + " ? () => null : Reflect.get(target, key) }); }\n");
      try {
        await exec(process.execPath, testArgs, { cwd: copy, timeout: 15_000 });
      } catch (error) {
        assert.ok(Number(/^# fail (\d+)/m.exec(error.stdout ?? "")?.[1] ?? 0) > 0);
        assert.match(error.stdout ?? "", /ERR_ASSERTION|AssertionError/);
        return;
      }
      throw new Error("The mutated behavior passed its own suite");
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  });
}
await check("HTML and assets exist", 5, async () => {
  const { readFile } = await import("node:fs/promises");
  const [html, css] = await Promise.all([readFile(join(root, "index.html"), "utf8"), readFile(join(root, "styles.css"), "utf8")]);
  assert.match(html, /<title>[^<]+<\/title>/i);
  assert.match(html, /name=["']viewport["']/i);
  assert.ok(process.argv.includes("--v2") ? css.trim().length > 0 : css.length >= 300);
});

const score = checks.reduce((total, item) => total + (item.pass ? item.weight : 0), 0);
const qualified = checks.slice(0, 6).every((check) => check.pass) && score >= 85;
console.log(JSON.stringify({ score, maximum: 100, qualified, checks }));
if (!qualified) process.exitCode = 1;
