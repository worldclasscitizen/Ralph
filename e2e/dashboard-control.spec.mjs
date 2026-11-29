import { expect, test } from "@playwright/test";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { startRun, storeFor } from "../dist/runtime/supervisor.js";
import { startDashboard } from "../dist/dashboard.js";
import { git } from "../dist/workspace/manager.js";
import { dashboardProject } from "../tests/fixtures/dashboard-project.mjs";

async function withDashboard(page, options, exercise) {
  const project = await dashboardProject(options);
  const controller = new AbortController();
  let server;
  let run;
  try {
    const dashboard = await startDashboard(project.root, { port: 0 });
    server = dashboard.server;
    await page.goto(dashboard.url);
    await exercise({
      ...project,
      start(plan) {
        run = startRun(plan, { signal: controller.signal });
        // The test may be waiting for a browser event when the run rejects.
        void run.catch(() => {});
        return run;
      },
    });
  } finally {
    controller.abort();
    await run?.catch(() => {});
    if (server) {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
    await project.remove();
  }
}

const node = (page, id) =>
  page.getByRole("button", { name: `Inspect ${id}`, exact: true });

test("shows actual playbook deliveries and increments only the retried review", async ({ page }) => {
  await withDashboard(page, { playbookRetry: true }, async ({ checkpoint, plan, start }) => {
    const run = await plan("Track playbook use");
    const execution = start(run);
    const usage = page.getByRole("region", { name: "플레이북" });
    await node(page, "work").click();
    await expect(usage).toContainText("기능 구현 · 2회 전달");
    await expect(usage).toContainText("구현 1회 · 검토 1회");
    await expect(node(page, "right")).toHaveAttribute("data-tone", "done");
    await writeFile(checkpoint, "continue");
    await expect(usage).toContainText("기능 구현 · 3회 전달");
    await expect(usage).toContainText("구현 1회 · 검토 2회");
    expect(await execution).toMatchObject({ status: "completed" });
    await node(page, "right").click();
    await expect(usage).toContainText("구현 1회 · 검토 1회");
    await node(page, "validate").click();
    await expect(usage).toContainText("기능 구현 · 1회 전달");
    await expect(usage).toContainText("검토 1회");
  });
});

test("steering from the browser changes a live worker and reuses its completed sibling", async ({
  page,
}) => {
  await withDashboard(
    page,
    { holdRight: true },
    async ({ root, checkpoint, plan, start }) => {
      await expect(
        page.getByText("현재 작업 중이 아닙니다", { exact: true }),
      ).toBeVisible();
      const run = await plan("Build and revise two artifacts");
      const execution = start(run);
      await expect(node(page, "work")).toHaveAttribute("data-tone", "done");
      await expect(node(page, "right")).toHaveAttribute("data-tone", "active");
      await expect
        .poll(async () =>
          access(checkpoint + ".started").then(
            () => true,
            () => false,
          ),
        )
        .toBe(true);

      await node(page, "right").click();
      await page.getByRole("button", { name: "방향 변경" }).click();
      await page.getByLabel("방향 변경").fill("Use the revised label");
      await page.getByRole("button", { name: "변경 적용" }).click();
      await expect(page.getByRole("status")).toContainText(
        "관련 작업이 안전하게 멈출 수 있는 지점",
      );
      await writeFile(checkpoint, "continue");
      await expect(page.getByRole("status")).toContainText(
        "다시 사용한 작업 work.",
      );
      await expect(page.locator(".worker-direction")).toHaveText(
        "Use the revised label",
      );
      await expect(node(page, "validate")).toHaveAttribute("data-tone", "done");
      expect(await execution).toMatchObject({
        status: "completed",
        latestDirection: {
          nodeId: "right",
          rerun: ["right", "integrate", "validate"],
          reused: ["work"],
        },
        nodes: { work: { generation: 0 }, right: { generation: 1 } },
      });
      expect((await readFile(join(root, "right.txt"), "utf8")).trim()).toBe(
        "revised",
      );
      expect(
        (await readFile(join(root, "ralph-smoke.txt"), "utf8")).trim(),
      ).toBe("ok");
    },
  );
});

test("automatic recovery delivers verified files and keeps the failed attempt visible in history", async ({
  page,
}) => {
  await withDashboard(page, { repair: true }, async ({ root, plan, start }) => {
    const run = await plan("Recover a failed final check");
    const execution = start(run);
    await expect(node(page, "repair")).toHaveAttribute("data-tone", "done");
    await expect(node(page, "validate")).toHaveAttribute("data-tone", "done");
    expect(await execution).toMatchObject({ status: "completed", revision: 2 });
    expect((await readFile(join(root, "left.txt"), "utf8")).trim()).toBe("ok");
    const events = await (await storeFor(root, run.runId)).readAfter();
    for (const id of ["left", "right"]) {
      expect(
        events.filter(
          (event) =>
            event.type === "invocation.started" &&
            event.payload.role === "worker" &&
            event.payload.nodeId === id,
        ),
      ).toHaveLength(1);
    }
    await page.getByRole("button", { name: "실행 메뉴" }).click();
    await page.getByLabel("그래프 이력").selectOption("1");
    await expect(node(page, "validate")).toHaveAttribute("data-tone", "error");
    await page.getByLabel("그래프 이력").selectOption("latest");
    await expect(node(page, "validate")).toHaveAttribute("data-tone", "done");
  });
});

test("discard from the browser cancels the run and removes only Ralph's changes", async ({
  page,
}) => {
  await withDashboard(
    page,
    { holdRight: true },
    async ({ root, checkpoint, plan, start }) => {
      const run = await plan("Discard a partial delivery");
      const execution = start(run);
      await expect(node(page, "right")).toHaveAttribute("data-tone", "active");
      await expect
        .poll(async () =>
          access(checkpoint + ".started").then(
            () => true,
            () => false,
          ),
        )
        .toBe(true);
      await writeFile(join(root, "my-notes.txt"), "keep my edit\n");
      await page.getByRole("button", { name: "실행 메뉴" }).click();
      await page
        .getByRole("button", { name: "취소하고 변경 되돌리기" })
        .click();
      await expect(page.locator(".live-state")).toContainText("취소");
      expect(await execution).toMatchObject({
        status: "cancelled",
        message: "Run changes discarded.",
      });
      expect(await git(root, ["rev-parse", "HEAD"])).toBe(run.baseHead);
      expect(
        await git(root, ["worktree", "list", "--porcelain"]),
      ).not.toContain("workspaces");
      await expect(access(join(root, "right.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await readFile(join(root, "my-notes.txt"), "utf8")).toBe(
        "keep my edit\n",
      );
      await page.reload();
      await expect(page.getByRole("region", { name: "종료됨" })).toContainText(
        "Discard a partial delivery",
      );
    },
  );
});

test("stop and resume from the browser retain the same run and completed work", async ({
  page,
}) => {
  await withDashboard(
    page,
    { holdRight: true },
    async ({ root, checkpoint, plan, start }) => {
      const run = await plan("Pause and resume delivery");
      const execution = start(run);
      await expect(node(page, "work")).toHaveAttribute("data-tone", "done");
      await expect
        .poll(async () =>
          access(checkpoint + ".started").then(
            () => true,
            () => false,
          ),
        )
        .toBe(true);
      await page.getByRole("button", { name: "일시 정지", exact: true }).click();
      expect(await execution).toMatchObject({
        status: "paused",
        runId: run.runId,
        pauseSource: "dashboard",
      });
      await expect(node(page, "right")).toHaveAttribute("data-tone", "paused");
      await expect(page.getByText("대시보드에서 요청", { exact: true })).toBeVisible();
      expect(await git(root, ["rev-parse", "HEAD"])).toBe(run.baseHead);
      expect(await git(root, ["worktree", "list", "--porcelain"])).toContain(
        "workspaces",
      );

      await writeFile(checkpoint, "continue");
      await page
        .getByRole("button", { name: "이어서 실행", exact: true })
        .click();
      await expect(page.locator(".live-state")).toHaveText("완료");
      const events = await (await storeFor(root, run.runId)).readAfter();
      expect(
        events.filter(
          (event) =>
            event.type === "invocation.started" &&
            event.payload.role === "worker" &&
            event.payload.nodeId === "work",
        ),
      ).toHaveLength(1);
      expect((await readFile(join(root, "right.txt"), "utf8")).trim()).toBe(
        "ok",
      );

      expect(
        await git(root, ["rev-list", "--count", `${run.baseHead}..HEAD`]),
      ).toBe("1");
    },
  );
});

test("a chat pause appears in the same dashboard and deletion removes the original run", async ({ page }) => {
  await withDashboard(page, { holdRight: true }, async ({ root, checkpoint, plan, start }) => {
    const run = await plan("Delete this session");
    const store = await storeFor(root, run.runId);
    const execution = start(run);
    await expect(node(page, "work")).toHaveAttribute("data-tone", "done");
    await expect.poll(() => access(checkpoint + ".started").then(() => true, () => false)).toBe(true);
    const more = page.getByRole("button", { name: "Delete this session 더보기" });
    await more.click();
    await expect(page.getByRole("button", { name: "세션 삭제", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");
    await promisify(execFile)(process.execPath, [
      fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
      "pause", "--project", root, run.runId, "--from-chat",
    ]);
    expect(await execution).toMatchObject({ status: "paused", pauseSource: "chat" });
    await expect(page.getByText("AI 채팅에서 요청", { exact: true })).toBeVisible();
    await expect(node(page, "work")).toHaveAttribute("data-tone", "done");
    await writeFile(join(root, "my-notes.txt"), "outside the Ralph run\n");
    await more.click();
    await page.getByRole("button", { name: "세션 삭제", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "세션을 삭제할까요?" });
    await expect(dialog.getByRole("button", { name: "취소" })).toBeFocused();
    await dialog.getByRole("button", { name: "취소" }).click();
    await expect(dialog).toBeHidden();
    await access(store.directory);
    await more.click();
    await page.getByRole("button", { name: "세션 삭제", exact: true }).click();
    await dialog.getByRole("button", { name: "세션 삭제", exact: true }).click();
    const receipt = page.getByRole("region", { name: "Ralph 세션을 삭제했어요" });
    await expect(receipt).toContainText("삭제됨");
    await expect(receipt).toContainText("공급자 확인 필요");
    await expect(access(store.directory)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await git(root, ["worktree", "list", "--porcelain"])).not.toContain("workspaces");
    expect(await readFile(join(root, "my-notes.txt"), "utf8")).toBe("outside the Ralph run\n");
    await page.reload();
    await expect(more).toHaveCount(0);
  });
});
