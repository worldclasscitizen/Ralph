import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DashboardExplanations,
  readExplanationItems,
} from "../src/dashboard/explanations.js";
import type { ExplanationItem } from "../src/dashboard/explanation-input.js";
import { CodexBuiltinAdapter } from "../src/providers/cli.js";
import { saveConfig } from "../src/state.js";
import type { ProjectConfig } from "../src/types.js";
import { git } from "../src/workspace/manager.js";

let root: string;
const title = {
  kind: "title",
  text: "Collect repository evidence",
} satisfies ExplanationItem;
const report = {
  kind: "report",
  text: "Reviewed owner@example.invalid for repository evidence",
} satisfies ExplanationItem;

const model = (modelId: string) => ({
  connectionId: "openai:codex-login",
  provider: "openai",
  modelId,
  displayName: modelId,
  mode: "builtin" as const,
});

async function configure(models: string[], enabled = true) {
  await saveConfig(root, {
    schemaVersion: 1,
    projectRoot: root,
    preset: "balanced",
    initializedAt: new Date().toISOString(),
    connections: [
      {
        id: "openai:codex-login",
        adapter: "codex-builtin",
        provider: "openai",
        mode: "builtin",
        enabled,
        models,
      },
    ],
    routes: {} as ProjectConfig["routes"],
    overrides: {},
    verifierCommands: [],
    catalogVersion: 2,
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ralph-explanations-"));
  await git(root, ["init"]);
  vi.spyOn(CodexBuiltinAdapter.prototype, "authStatus").mockResolvedValue({
    status: "authenticated",
  });
  vi.spyOn(CodexBuiltinAdapter.prototype, "listModels").mockResolvedValue([
    model("gpt-6-luna"),
    model("gpt-5.6-luna"),
    model("gpt-6.2-sol"),
  ]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

it("rejects empty, oversized, and unsupported explanation inputs", () => {
  for (const items of [
    null,
    [],
    [null],
    [{ ...title, kind: "provider" }],
    [{ ...title, text: " " }],
    [{ ...title, text: "a".repeat(801) }],
    Array.from({ length: 17 }, () => title),
  ]) {
    expect(() => readExplanationItems({ items })).toThrow(
      "Invalid dashboard explanation request",
    );
  }
  expect(readExplanationItems({ items: [title] })).toEqual([title]);
});

it("uses an approved lightweight model, redacts input, and explains each changed item once", async () => {
  await configure(["gpt-5.6-luna", "gpt-6.2-sol"]);
  const invoke = vi
    .spyOn(CodexBuiltinAdapter.prototype, "invokeText")
    .mockResolvedValueOnce({
      exitCode: 0,
      text: '{"explanations":["저장소 자료 모으기","저장소 정보를 확인했어요."]}',
    })
    .mockResolvedValueOnce({
      exitCode: 0,
      text: '{"explanations":["확인한 자료 정리하기"]}',
    });
  const explanations = new DashboardExplanations();
  const [first, second] = await Promise.all([
    explanations.request(root, [title, report, title]),
    explanations.request(root, [report, title]),
  ]);
  expect(first.explanations).toEqual([
    "저장소 자료 모으기",
    "저장소 정보를 확인했어요.",
    "저장소 자료 모으기",
  ]);
  expect(second.explanations).toEqual([
    "저장소 정보를 확인했어요.",
    "저장소 자료 모으기",
  ]);
  expect(invoke).toHaveBeenCalledTimes(1);
  const [selected, prompt] = invoke.mock.calls[0]!;
  expect(selected).toBe("gpt-5.6-luna");
  expect(prompt).not.toContain("owner@example.invalid");
  expect(JSON.parse(prompt.split("\n").at(-1)!)).toEqual([
    title,
    { ...report, text: "Reviewed [REDACTED] for repository evidence" },
  ]);

  const changed = { ...title, text: "Summarize reviewed evidence" };
  expect(await explanations.request(root, [title, changed])).toEqual({
    status: "ready",
    explanations: ["저장소 자료 모으기", "확인한 자료 정리하기"],
  });
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(JSON.parse(invoke.mock.calls[1]![1].split("\n").at(-1)!)).toEqual([
    changed,
  ]);
});

it("keeps cached text when a batch is invalid and skips repeated calls during cooldown", async () => {
  await configure(["gpt-6-luna"]);
  const invoke = vi
    .spyOn(CodexBuiltinAdapter.prototype, "invokeText")
    .mockResolvedValueOnce({
      exitCode: 0,
      text: '{"explanations":["저장소 자료 모으기"]}',
    })
    .mockResolvedValueOnce({ exitCode: 0, text: '{"explanations":[]}' });
  const explanations = new DashboardExplanations();
  await explanations.request(root, [title]);
  for (let i = 0; i < 2; i++) {
    expect(await explanations.request(root, [title, report])).toEqual({
      status: "unavailable",
      explanations: ["저장소 자료 모으기", null],
    });
  }
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("leaves original text usable when no eligible model is configured", async () => {
  await configure(["gpt-6.2-sol"]);
  const invoke = vi
    .spyOn(CodexBuiltinAdapter.prototype, "invokeText")
    .mockRejectedValue(new Error("Unexpected provider call"));
  const explanations = new DashboardExplanations();
  expect(await explanations.request(root, [title])).toEqual({
    status: "unavailable",
    explanations: [null],
  });
  await configure(["gpt-6-luna"], false);
  expect(await new DashboardExplanations().request(root, [title])).toEqual({
    status: "unavailable",
    explanations: [null],
  });
  expect(invoke).not.toHaveBeenCalled();
});
