import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter } from "../src/providers/index.js";
import { classifyProviderError } from "../src/providers/errors.js";
import { ProviderGateway } from "../src/gateway/gateway.js";
import { BudgetCounter } from "../src/runtime/budget.js";
import { DEFAULT_BUDGET } from "../src/graph/schema.js";
import { routesFor } from "../src/gateway/routing.js";
import { AntigravityBuiltinAdapter, CodexBuiltinAdapter, codexWorkspaceConfig } from "../src/providers/cli.js";
import * as util from "../src/util.js";
import type {
  AgentRequest,
  ConnectionConfig,
  ProjectConfig,
  RouteEntry,
  TaskContract,
} from "../src/types.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
it("limits Windows Git trust to the invocation worktree without changing sandbox permissions", () => {
  const root = 'C:\\repo with spaces\\name"quoted';
  const args = codexWorkspaceConfig(root, "win32");
  expect(args).toEqual([
    "-c", 'shell_environment_policy.set.GIT_CONFIG_COUNT="1"',
    "-c", 'shell_environment_policy.set.GIT_CONFIG_KEY_0="safe.directory"',
    "-c", `shell_environment_policy.set.GIT_CONFIG_VALUE_0=${JSON.stringify(root.replaceAll("\\", "/"))}`,
  ]);
  expect(args.join(" ")).not.toContain("--global");
  expect(args.join(" ")).not.toContain("*");
  expect(codexWorkspaceConfig(root, "linux")).toEqual([]);
});
const variants = [
  {
    adapter: "openai-api",
    body: {
      model: "model",
      output: [
        {
          type: "message",
          content: [{ type: "output_text", text: '{"ok":true}' }],
        },
      ],
    },
  },
  {
    adapter: "anthropic-api",
    body: { model: "model", content: [{ type: "text", text: '{"ok":true}' }] },
  },
  {
    adapter: "gemini-api",
    body: { candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] },
  },
  {
    adapter: "deepseek-api",
    body: {
      model: "model",
      choices: [{ message: { content: '{"ok":true}' } }],
    },
  },
  {
    adapter: "zai-general-api",
    body: {
      model: "model",
      choices: [{ message: { content: '{"ok":true}' } }],
    },
  },
];
const connection = (adapter: string): ConnectionConfig => ({
  id: `fixture:${adapter}`,
  adapter,
  provider: adapter,
  enabled: true,
  mode: "api",
  baseUrl: "https://fixture.invalid",
  apiKeyEnv: "RALPH_PROTOCOL_FIXTURE_KEY",
});
const config = {
  connections: [],
  verifierCommands: [],
} as unknown as ProjectConfig;
const request: AgentRequest = {
  runId: "test",
  nodeId: "test",
  role: "critic",
  projectRoot: process.cwd(),
  prompt: "Return required JSON",
  model: {
    connectionId: "fixture",
    provider: "fixture",
    modelId: "model",
    displayName: "model",
    mode: "api",
  },
};
it("runs Codex without interactive approval while retaining the sandbox on start and resume", async () => {
  const run = vi.spyOn(util, "runCommand").mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
  const adapter = new CodexBuiltinAdapter();
  const signal = new AbortController().signal;
  try {
    await adapter.invoke(request, signal);
    await adapter.invoke({ ...request, role: "worker" }, signal);
    await adapter.invoke({ ...request, role: "worker", sessionId: "fixture-session" }, signal);
    const [read, worker, resume] = run.mock.calls.map(([, args]) => args);
    for (const args of [read!, worker!, resume!]) {
      expect(args).toContain('approval_policy="never"');
      expect(args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    }
    expect(read![read!.indexOf("--sandbox") + 1]).toBe("read-only");
    expect(worker![worker!.indexOf("--sandbox") + 1]).toBe("workspace-write");
    expect(resume!.slice(0, 2)).toEqual(["exec", "resume"]);
  } finally {
    run.mockRestore();
  }
});
it("preserves a structured Codex failure when stderr omits the provider message", async () => {
  const message = "Invalid schema for response_format: missing required field";
  const run = vi.spyOn(util, "runCommand").mockResolvedValue({
    stdout: JSON.stringify({ type: "turn.failed", error: { message } }),
    stderr: "",
    exitCode: 1,
  });
  try {
    const result = await new CodexBuiltinAdapter().invoke(request, new AbortController().signal);
    expect(result.error?.message).toBe(message);
  } finally {
    run.mockRestore();
  }
});
it.each(["claude-sonnet-5-5-medium", "gpt-oss-120b-medium"])(
  "blocks %s on the Gemini subscription before invoking the CLI",
  async (modelId) => {
    vi.stubEnv("PATH", "");
    const result = await new AntigravityBuiltinAdapter().invoke(
      { ...request, model: { ...request.model, modelId } },
      new AbortController().signal,
    );
    expect(result.error).toMatchObject({ kind: "policy_denial", retryable: false });
  },
);
it.each(["critic", "worker"] as const)(
  "applies the %s time limit at the Gemini subscription process and CLI",
  async (role) => {
    const run = vi.spyOn(util, "runCommand").mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
    const signal = new AbortController().signal;
    try {
      await new AntigravityBuiltinAdapter().invoke(
        { ...request, role, model: { ...request.model, modelId: "gemini-4-neon" } },
        signal,
      );
      const [command, args, options] = run.mock.calls[0]!;
      expect(command).toBe("agy");
      expect(args[args.indexOf("--print-timeout") + 1]).toBe(role === "critic" ? "0s" : "10m");
      expect(options?.timeoutMs).toBe(role === "critic" ? undefined : 900_000);
      expect(options?.signal).toBe(signal);
    } finally {
      run.mockRestore();
    }
  },
);
it("uses Gemini's structured result and records an empty reply after headless command denial", async () => {
  const run = vi.spyOn(util, "runCommand");
  const schema = { type: "object" };
  const response = (result: object, stderr = "") => ({
    stdout: JSON.stringify({ event: "result", result }) + "\n", stderr, exitCode: 0,
  });
  run.mockResolvedValueOnce(response({ status: "SUCCESS", response: "", structured_output: { ok: true } }))
    .mockResolvedValueOnce(response({ status: "SUCCESS", response: "" }, "headless mode cannot prompt for permission"));
  const adapter = new AntigravityBuiltinAdapter();
  const review = { ...request, outputSchema: schema, model: { ...request.model, modelId: "gemini-4-neon" } };
  const signal = new AbortController().signal;
  try {
    expect(await adapter.invoke(review, signal)).toMatchObject({ text: '{"ok":true}', exitCode: 0 });
    expect(run.mock.calls[0]?.[1]).toContain("--json-schema");
    expect((await adapter.invoke(review, signal)).error).toMatchObject({
      kind: "empty_response", message: expect.stringContaining("headless tool permission"),
    });
  } finally {
    run.mockRestore();
  }
});
describe("API transport conformance with recorded protocol shapes", () => {
  it.each(["deepseek-api", "zai-general-api"])(
    "requests structured, evidence-only reviews from %s",
    async (adapter) => {
      vi.stubEnv("RALPH_PROTOCOL_FIXTURE_KEY", "fixture-value");
      const configEntry = connection(adapter);
      const useResponses = adapter === "deepseek-api";
      if (useResponses) configEntry.baseUrl = "https://api.deepseek.com";
      const fetch = vi.fn(async (_url: string, _options: RequestInit) => Response.json(useResponses
        ? { status: "completed", output_text: '{"ok":true}' }
        : { choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }] }));
      vi.stubGlobal("fetch", fetch);
      const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
      const result = await createAdapter(configEntry, config).invoke({
        ...request, responseFormat: "json", outputSchema: schema, evidenceOnly: true,
      }, new AbortController().signal);
      const [url, options] = fetch.mock.calls[0]!;
      const body = JSON.parse(String(options.body));
      expect(url.endsWith(useResponses ? "/responses" : "/chat/completions")).toBe(true);
      expect(body.tools).toBeUndefined();
      if (useResponses) expect(body.text.format).toMatchObject({ type: "json_schema", schema });
      else expect(body.response_format).toEqual({ type: "json_object" });
      expect(result).toMatchObject({ text: '{"ok":true}', finishReason: useResponses ? "completed" : "stop" });
    },
  );
  it.each(variants)(
    "normalizes $adapter text without inventing usage",
    async ({ adapter, body }) => {
      vi.stubEnv("RALPH_PROTOCOL_FIXTURE_KEY", "fixture-value");
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json(body)),
      );
      const transport = createAdapter(connection(adapter), config);
      expect((await transport.detect()).installed).toBe(true);
      expect((await transport.authStatus()).status).toBe("authenticated");
      const r = await transport.invoke(request, new AbortController().signal);
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.text)).toEqual({ ok: true });
      expect(r.usage).toBeUndefined();
    },
  );
  it.each(variants)(
    "normalizes $adapter rate limits and retry headers",
    async ({ adapter }) => {
      vi.stubEnv("RALPH_PROTOCOL_FIXTURE_KEY", "fixture-value");
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json(
            { error: { message: "Too many requests" } },
            { status: 429, headers: { "retry-after": "3" } },
          ),
        ),
      );
      const r = await createAdapter(connection(adapter), config).invoke(
        request,
        new AbortController().signal,
      );
      expect(r.error?.kind).toBe("rate_limit");
      expect(r.error?.retryable).toBe(true);
      expect(r.error?.retryAfterMs).toBe(3000);
    },
  );
  it("runs a compatible API worker's bounded file tools and preserves unknown aggregate usage", async () => {
    const root = await mkdtemp(join(tmpdir(), "ralph-api-tools-"));
    vi.stubEnv("RALPH_PROTOCOL_FIXTURE_KEY", "fixture-value");
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "write",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: JSON.stringify({
                        path: "allowed.txt",
                        content: "ok",
                        expectedSha256: null,
                      }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: "Done" } }],
          usage: { prompt_tokens: 5, completion_tokens: 2 },
        }),
      );
    vi.stubGlobal("fetch", fetch);
    const r = await createAdapter(connection("deepseek-api"), config).invoke(
      {
        ...request,
        role: "worker",
        projectRoot: root,
        writePaths: ["allowed.txt"],
        readPaths: ["allowed.txt"],
      },
      new AbortController().signal,
    );
    expect(r.exitCode).toBe(0);
    expect(await readFile(join(root, "allowed.txt"), "utf8")).toBe("ok");
    expect(r.usage).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it.each(["deepseek-api", "zai-general-api"] as const)("requests structured JSON from %s", async (id) => {
    vi.stubEnv("RALPH_PROTOCOL_FIXTURE_KEY", "fixture-value");
    const fetch = vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: '{"ok":true}' } }] }));
    vi.stubGlobal("fetch", fetch);
    const result = await createAdapter(connection(id), config).invoke(
      { ...request, role: "critic", responseFormat: "json" }, new AbortController().signal,
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(fetch.mock.calls[0]![1].body).response_format).toEqual({ type: "json_object" });
  });
  it("builds every role from just DeepSeek and GLM and recovers a failed candidate", async () => {
    vi.stubEnv("RALPH_PROTOCOL_FIXTURE_KEY", "fixture-value");
    const connections = [
      connection("deepseek-api"),
      connection("zai-general-api"),
    ];
    const routes = connections.map((c) => ({
      connectionId: c.id,
      provider: c.provider,
      modelId: "model",
      displayName: "model",
      reasoningEffort: "high",
      score: 80,
      qualityScore: 80,
      source: "override",
    })) as RouteEntry[];
    const cfg = {
      ...config,
      connections,
      routes: Object.fromEntries(
        [
          "backend_core",
          "worker",
          "critic",
          "contractPlanner",
          "adjudicator",
        ].map((k) => [k, routes]),
      ),
    } as unknown as ProjectConfig;
    const contract = {
      taskType: "backend_core",
      executionProfile: "balanced",
    } as TaskContract;
    let attempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        attempts++;
        return attempts <= 2
          ? Response.json(
              { error: { message: "temporarily unavailable" } },
              { status: 503 },
            )
          : Response.json({
              choices: [{ message: { content: '{"ok":true}' } }],
            });
      }),
    );
    const gateway = new ProviderGateway(
      cfg,
      new BudgetCounter(DEFAULT_BUDGET),
      async () => {},
      0,
    );
    for (const role of [
      "contractPlanner",
      "worker",
      "critic",
      "adjudicator",
    ] as const) {
      const selected = routesFor(cfg, contract, role);
      expect(
        selected.routes.every((r) =>
          connections.some((c) => c.id === r.connectionId),
        ),
      ).toBe(true);
      const r = await gateway.invoke(
        selected.routes,
        { ...request, role },
        new AbortController().signal,
      );
      expect(r.result.exitCode).toBe(0);
    }
  });
  it("classifies expired CLI OAuth credentials as permanent authentication failure", () => {
    const error = classifyProviderError({
      message:
        "Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.",
    });
    expect(error.kind).toBe("authentication");
    expect(error.retryable).toBe(false);
  });
});

it("gives API planners read-only evidence tools and refuses unadvertised writes", async () => {
  const { writeFile } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "ralph-read-tools-"));
  await writeFile(join(root, "fact.txt"), "Verified repository fact");
  vi.stubEnv("RALPH_PROTOCOL_FIXTURE_KEY", "fixture-value");
  let turn = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init.body));
      expect(body.tools.map((t: any) => t.function.name)).toContain(
        "read_file",
      );
      expect(body.tools.map((t: any) => t.function.name)).not.toContain(
        "write_file",
      );
      expect(body.tools.map((t: any) => t.function.name)).not.toContain(
        "run_verifier",
      );
      turn++;
      if (turn === 1)
        return Response.json({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: "read",
                    type: "function",
                    function: {
                      name: "read_file",
                      arguments: JSON.stringify({ path: "fact.txt" }),
                    },
                  },
                ],
              },
            },
          ],
        });
      if (turn === 2) {
        expect(body.messages.at(-1).content).toContain(
          "Verified repository fact",
        );
        return Response.json({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: "write",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: JSON.stringify({
                        path: "outside.txt",
                        content: "unauthorized",
                        expectedSha256: null,
                      }),
                    },
                  },
                ],
              },
            },
          ],
        });
      }
      expect(body.messages.at(-1).content).toContain(
        "outside approved node scope",
      );
      return Response.json({
        choices: [{ message: { content: "Repository evidence inspected" } }],
      });
    }),
  );
  const adapter = createAdapter(connection("deepseek-api"), config);
  const result = await adapter.invoke(
    {
      ...request,
      role: "contractPlanner",
      projectRoot: root,
      readPaths: ["fact.txt"],
    },
    new AbortController().signal,
  );
  expect(result.exitCode).toBe(0);
  expect(turn).toBe(3);
  await expect(readFile(join(root, "outside.txt"), "utf8")).rejects.toThrow();
});

it("excludes provider-private reasoning parts from Gemini output artifacts", async () => {
  vi.stubEnv("RALPH_PROTOCOL_FIXTURE_KEY", "fixture-value");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: "Internal private trace" },
                { text: "Public answer" },
              ],
            },
          },
        ],
      }),
    ),
  );
  const result = await createAdapter(connection("gemini-api"), config).invoke(
    request,
    new AbortController().signal,
  );
  expect(result.text).toBe("Public answer");
});
