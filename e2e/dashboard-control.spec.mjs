import { expect, test } from "@playwright/test";
import { access, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { startRun, storeFor } from "../dist/runtime/supervisor.js";
import { startDashboard } from "../dist/dashboard.js";
import { git } from "../dist/workspace/manager.js";
import { planRun } from "../dist/nodes/planner.js";
import { GenericProcessAdapter } from "../dist/providers/api.js";
import { planHash } from "../dist/interaction/approval.js";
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
const view = (page, name) =>
  page.getByRole("navigation", { name: "세션 화면", exact: true }).getByRole("button", { name, exact: true });


test("approves the reviewed plan once and applies an ordinary result automatically", async ({ page }) => {
  await withDashboard(page, {}, async ({ root, plan }) => {
    const proposal = await plan("Approve a plan from the dashboard");
    const endpoint = new URL(`/api/v2/runs/${proposal.runId}/decision`, page.url()).href;
    const store = await storeFor(root, proposal.runId);
    const panel = page.getByRole("complementary", { name: "확인 요청" });
    await expect(panel.getByRole("heading", { name: "계획을 검토해 주세요" })).toBeVisible();
    await panel.getByRole("button", { name: "나중에" }).click();
    await expect(panel).toHaveCount(0);
    await page.getByRole("button", { name: "확인 요청 보기" }).click();
    const { controlToken } = await (await page.request.get(new URL("/api/v2/session", page.url()).href)).json();
    const stale = await page.request.post(endpoint, {
      headers: { "X-Ralph-Token": controlToken }, data: { kind: "plan", token: "old-plan" },
    });
    expect(stale.status()).toBe(409);
    expect((await store.state()).attempts).toBe(0);
    await expect(panel.getByRole("button", { name: "승인하고 시작" })).toBeEnabled();
    const [one, other] = await Promise.all([1, 2].map(() => page.request.post(endpoint, {
      headers: { "X-Ralph-Token": controlToken }, data: { kind: "plan", token: planHash(proposal) },
    })));
    expect([one.status(), other.status()].sort()).toEqual([202, 409]);
    await expect.poll(async () => (await store.state()).status).toBe("completed");
    await expect(panel).toHaveCount(0);
    expect(await git(root, ["rev-list", "--count", `${proposal.baseHead}..HEAD`])).toBe("1");

    // Exercise controlled usage on the real journal in addition to the mock provider's unpriced calls.
    const revision = (await store.state()).revision;
    const attemptId = randomUUID();
    const invocation = { attemptId, nodeId: "work", generation: 0, iteration: 1,
      connectionId: "openai:api", modelId: "gpt-6.2-sol" };
    await expect.poll(async () => Boolean(await store.liveOwner())).toBe(false);
    await store.acquire();
    try {
      await store.append({ type: "invocation.started",
        payload: { ...invocation, role: "worker", invocationId: randomUUID() } }, revision);
      await store.append({ type: "invocation.finished", payload: {
        ...invocation, durationMs: 1250, usage: { inputTokens: 1000, cachedTokens: 0, outputTokens: 100, totalTokens: 1100 },
      } }, revision);
    } finally {
      await store.release();
    }

    const reviewUrl = new URL(`/api/v2/runs/${proposal.runId}/review?node=work`, page.url()).href;
    expect((await page.request.get(reviewUrl)).status()).toBe(403);
    const response = await page.request.get(reviewUrl, { headers: { "X-Ralph-Token": controlToken } });
    expect(response.ok()).toBe(true);
    const review = await response.json();
    expect(review.request).toBe("Approve a plan from the dashboard");
    expect(review.result.outputHead).toBe(await git(root, ["rev-parse", "HEAD"]));
    expect(review.node.evidence.some((entry) => entry.checks.some((check) => check.exitCode === 0))).toBe(true);
    expect(review.calls.find((call) => call.id === attemptId)).toMatchObject({ tokens: 1100, durationMs: 1250, usd: 0.003 });
    expect(review).not.toHaveProperty("config");

    await page.locator(".review-request summary").click();
    await expect(page.locator(".review-request p")).toHaveText(review.request);
    await view(page, "비용").click();
    const costs = page.getByRole("table", { name: "호출별 비용" });
    await expect(costs.getByRole("columnheader", { name: "API 환산 비용 (USD)" })).toBeVisible();
    await expect(costs.getByRole("row").filter({ hasText: "gpt-6.2-sol" })).toContainText("1,100");
    await expect(costs.getByRole("row").filter({ hasText: "gpt-6.2-sol" })).toContainText("$0.0030");
    await expect(costs.getByRole("row")).toHaveCount(review.calls.length + 1);
    await expect(page.getByText(/사용량 또는 단가를 확인할 수 없는 호출/)).toBeVisible();
    await view(page, "완료 결과").click();
    await expect(page.locator(".review-page").getByText(review.result.outputHead.slice(0, 12))).toBeVisible();
    await expect(page.locator(".review-page").getByText("right.txt", { exact: true })).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await view(page, "타임라인").click();
    await expect(page.locator(".review-page").getByRole("heading", { name: "실행 타임라인" })).toBeVisible();
    await expect(page.locator(".review-page").getByRole("button", { name: /호출 종료.*gpt-6.2-sol/ })).toBeVisible();
    const elapsedTime = page.locator(".review-event-detail .review-value")
      .filter({ hasText: "경과 시각" }).locator("dd");
    await expect(elapsedTime).toHaveText(/^\+\d{2}:\d{2}$/);
    expect(await elapsedTime.evaluate((element) => {
      const text = document.createRange();
      text.selectNodeContents(element);
      return text.getClientRects().length;
    })).toBe(1);
    await view(page, "노드 상세").click();
    await page.getByLabel("노드 선택").selectOption("work");
    await expect(page.getByRole("heading", { name: "실제 수행 단계" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "계획의 완료 기준" })).toBeVisible();
    await expect(page.locator(".review-node-evidence").getByText("exit 0").first()).toBeVisible();
    await expect(page.locator(".review-node-observation").getByText("부분 관측", { exact: true })).toBeVisible();
    expect(await page.locator(".review-page").evaluate((panel) => panel.scrollWidth <= panel.clientWidth)).toBe(true);

  });
});

test("shows the chosen Arena design, reason, and both candidates before approval", async ({ page }) => {
  await withDashboard(page, { riskTier: "T2" }, async ({ root, plan }) => {
    const template = await plan("Arena fixture plan");
    const goal = "Compare designs for the integration boundary";
    const alternatives = {
      a: "Add a second integration boundary",
      b: "Preserve the current integration boundary",
    };
    const reason = "The current callers retain their existing interface";
    const proposal = {
      workers: [{
        nodeId: "work",
        title: "Review integration paths",
        goal,
        taskType: template.contract.taskType,
        readPaths: ["**"],
        writePaths: template.contract.include,
        acceptanceCriteria: template.contract.acceptanceCriteria,
        requiredCapabilities: [],
        flow: { inputs: [], outputs: [], resources: [] },
        verifierIds: template.contract.verifierCommands,
        budget: { maxIterations: 1 },
      }],
      orderDependencies: [],
    };

    const invoke = GenericProcessAdapter.prototype.invoke;
    let arena;
    try {
      GenericProcessAdapter.prototype.invoke = async function (request, signal) {
        if (request.nodeId === "arena-judge") {
          return { exitCode: 0, text: JSON.stringify({ choice: "b", reason }) };
        }
        const candidate = /^arena-([ab])$/.exec(request.nodeId)?.[1];
        if (candidate) {
          return { exitCode: 0, text: JSON.stringify({ design: alternatives[candidate], proposal }) };
        }
        return invoke.call(this, request, signal);
      };
      arena = await planRun(root, goal, {
        contract: { ...template.contract, goal },
        arena: true,
      });
    } finally {
      GenericProcessAdapter.prototype.invoke = invoke;
    }

    expect(arena.arena).toMatchObject({ selected: "b", reason });
    await page.reload();
    await expect(page.getByRole("heading", { name: goal, exact: true })).toBeVisible();
    const panel = page.getByRole("complementary", { name: "확인 요청" });
    await expect(panel.getByText("선택된 안 B", { exact: true })).toBeVisible();
    await expect(panel.getByText(reason, { exact: true })).toBeVisible();
    for (const key of ["a", "b"]) {
      const details = panel.locator("details").filter({ hasText: key.toUpperCase() + " · 유효" });
      await details.locator("summary").click();
      await expect(details.getByText(alternatives[key], { exact: true })).toBeVisible();
    }
    await expect(panel.getByRole("button", { name: "승인하고 시작" })).toBeEnabled();
  });
});

test("answers a numbered question or types an answer in the same session before approving", async ({ page }) => {
  await withDashboard(page, { question: true }, async ({ root }) => {
    let run;
    try {
      await planRun(root, "Set up my notification behavior");
    } catch (error) {
      run = error.runId;
    }
    expect(run).toBeTruthy();
    const panel = page.getByRole("complementary", { name: "확인 요청" });
    await expect(panel.getByRole("heading", { name: "알림을 언제 보여줄까요?" })).toBeVisible();
    await page.getByRole("button", { name: /^보고/ }).click();
    await expect(page.locator(".review-page").getByRole("heading", { name: "보고 센터" })).toBeVisible();
    await expect(page.locator(".review-report").first()).toHaveAttribute("data-priority", "input");
    await page.getByRole("button", { name: "확인 요청 보기", exact: true }).last().click();
    await expect(panel.getByRole("button", { name: "답변 보내기" })).toBeDisabled();
    await panel.getByText("중요한 알림만 표시", { exact: true }).click();
    await expect(panel.getByRole("radio", { name: "중요한 알림만 표시" })).toBeChecked();
    await panel.getByRole("button", { name: "직접 답변 입력" }).click();
    await panel.getByRole("textbox", { name: "답변" }).fill("실패 알림은 바로 보여주세요.");
    await panel.getByRole("button", { name: "선택지 보기" }).click();
    await expect(panel.getByRole("radio", { name: "중요한 알림만 표시" })).toBeChecked();
    await panel.getByRole("button", { name: "직접 답변 입력" }).click();
    await expect(panel.getByRole("textbox", { name: "답변" })).toHaveValue("실패 알림은 바로 보여주세요.");
    await panel.getByRole("button", { name: "답변 보내기" }).click();
    await expect(panel.getByRole("button", { name: "승인하고 시작" })).toBeVisible();
    const store = await storeFor(root, run);
    expect((await store.readAfter()).filter((event) => event.type === "invocation.started" &&
      event.payload.role === "worker")).toHaveLength(0);
    expect(await git(root, ["rev-list", "--count", "HEAD"])).toBe("1");
    await panel.getByRole("button", { name: "승인하고 시작" }).click();
    await expect.poll(async () => (await store.state()).status).toBe("completed");
  });
});

test("applies a T3 result with one final approval and reuses completed nodes", async ({ page }) => {
  await withDashboard(page, { riskTier: "T3" }, async ({ root, plan, start }) => {
    const approved = await plan("Review a high-risk change");
    const waiting = await start(approved);
    expect(waiting.status).toBe("awaiting_input");
    expect(await git(root, ["rev-parse", "HEAD"])).toBe(approved.baseHead);
    const panel = page.getByRole("complementary", { name: "확인 요청" });
    await expect(panel.getByRole("heading", { name: "최종 결과를 반영할까요?" })).toBeVisible();
    await expect(panel.getByText("right.txt", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "변경 내용 보기" }).click();
    await expect(panel.locator("pre")).toContainText("diff --git");
    await panel.getByRole("button", { name: "승인하고 반영" }).click();
    const store = await storeFor(root, approved.runId);
    await expect.poll(async () => (await store.state()).status).toBe("completed");
    expect((await store.state()).attempts).toBe(waiting.attempts);
    expect(await git(root, ["rev-list", "--count", `${approved.baseHead}..HEAD`])).toBe("1");
  });
});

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
    const history = page.getByLabel("그래프 이력");
    await history.selectOption("latest");
    await expect(node(page, "validate")).toHaveAttribute("data-tone", "done");
    await history.press("Escape");
    await expect(page.getByRole("region", { name: "실행 메뉴" })).toHaveCount(0);
    await view(page, "타임라인").click();
    await page.getByLabel("이벤트 유형").selectOption("recovery");
    await expect(page.locator(".review-activity").first()).toContainText(/복구|재시도/);
    await page.getByRole("button", { name: /^보고/ }).click();
    await expect(page.locator(".review-report").first()).toHaveAttribute("data-priority", "incident");
    await expect(page.locator('.review-report[data-priority="result"]').first()).toBeVisible();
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
