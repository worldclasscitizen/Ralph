import { createServer, type Server } from "node:http";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { capacityForProject } from "../src/capacity.js";
import { startDashboard } from "../src/dashboard.js";
import { saveConfig, statePaths } from "../src/state.js";
import type { ConnectionConfig, ProjectConfig } from "../src/types.js";
import { resolveExecutable } from "../src/util.js";
import { git } from "../src/workspace/manager.js";

vi.mock("../src/util.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/util.js")>();
  return { ...original, resolveExecutable: vi.fn(original.resolveExecutable) };
});

let root: string;
const servers: Server[] = [];
const credentialEnv = "RALPH_FIXTURE_DEEPSEEK_KEY";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ralph-capacity-"));
  await git(root, ["init"]);
  vi.stubEnv("RALPH_CONFIG_HOME", join(root, "fixture-config"));
  vi.stubEnv("RALPH_CREDENTIAL_STORE", "file");
  vi.stubEnv(credentialEnv, "fixture-token");
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
  vi.unstubAllEnvs();
  vi.mocked(resolveExecutable).mockReset();
  await rm(root, { recursive: true, force: true });
});

function settings(connections: ConnectionConfig[]): ProjectConfig {
  return {
    schemaVersion: 1,
    projectRoot: root,
    preset: "balanced",
    initializedAt: new Date().toISOString(),
    connections,
    routes: {} as ProjectConfig["routes"],
    overrides: {},
    verifierCommands: [],
    catalogVersion: 2,
  };
}

async function deepseek() {
  const requests: Array<{ path?: string; authorization?: string }> = [];
  const fixture = { status: 200, total: "0.00" };
  const server = createServer((request, response) => {
    requests.push({
      path: request.url,
      authorization: request.headers.authorization,
    });
    response.writeHead(fixture.status, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        balance_infos: [
          {
            currency: "USD",
            total_balance: fixture.total,
            granted_balance: "0.00",
            topped_up_balance: fixture.total,
          },
        ],
      }),
    );
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing fixture port");
  const connection: ConnectionConfig = {
    id: "deepseek:api",
    adapter: "deepseek-api",
    provider: "deepseek",
    mode: "api",
    enabled: true,
    baseUrl: `http://127.0.0.1:${address.port}/`,
    apiKeyEnv: credentialEnv,
  };
  return { connection, fixture, requests };
}

it("serves real balance responses and reuses cache until refresh or expiry", async () => {
  const { connection, fixture, requests } = await deepseek();
  const config = settings([
    connection,
    { ...connection, id: "disabled-api", enabled: false },
    {
      id: "zai:general",
      adapter: "zai-general-api",
      provider: "zai",
      enabled: true,
      mode: "api",
    },
    {
      id: "anthropic:claude-login",
      adapter: "claude-code-builtin",
      provider: "anthropic",
      enabled: true,
      mode: "builtin",
    },
  ]);
  await saveConfig(root, config);
  const dashboard = await startDashboard(root, { port: 0 });
  servers.push(dashboard.server);
  const load = async (refresh = false) => {
    const response = await fetch(
      dashboard.url + "api/capacity" + (refresh ? "?refresh=1" : ""),
    );
    expect(response.status).toBe(200);
    return response.json();
  };

  const [first, concurrent] = await Promise.all([load(), load()]);
  expect(concurrent).toEqual(first);
  expect(requests).toEqual([
    { path: "/user/balance", authorization: "Bearer fixture-token" },
  ]);
  expect(first).toMatchObject({
    "deepseek:api": {
      status: "exact",
      balances: [{ currency: "USD", total: "0.00" }],
    },
    "zai:general": { status: "unavailable", kind: "api_balance" },
    "anthropic:claude-login": { status: "unavailable", kind: "subscription" },
  });
  expect(first).not.toHaveProperty("disabled-api");
  expect(await load()).toEqual(first);
  expect(requests).toHaveLength(1);

  fixture.status = 503;
  expect((await load(true))["deepseek:api"]).toEqual({
    ...first["deepseek:api"],
    status: "stale",
  });
  expect(requests).toHaveLength(2);

  const cache = join((await statePaths(root)).dashboard, "capacity-v3.json");
  const expired = new Date(Date.now() - 6 * 60_000);
  await utimes(cache, expired, expired);
  fixture.status = 200;
  fixture.total = "12.40";
  expect((await load())["deepseek:api"]).toMatchObject({
    status: "exact",
    balances: [{ currency: "USD", total: "12.40" }],
  });
  expect(requests).toHaveLength(3);

  fixture.status = 401;
  expect((await load(true))["deepseek:api"]).toMatchObject({
    status: "auth_required",
  });
  expect((await load())["deepseek:api"]).not.toHaveProperty("balances");
});

it("reports missing API credentials without contacting the provider", async () => {
  const { connection, requests } = await deepseek();
  vi.stubEnv(credentialEnv, undefined);
  const result = await capacityForProject(root, settings([connection]));
  expect(result[connection.id]).toMatchObject({ status: "auth_required" });
  expect(result[connection.id]).not.toHaveProperty("balances");
  expect(requests).toEqual([]);
});

it("reads Codex account windows over the subprocess protocol with API credentials removed", async () => {
  const stub = join(root, "app-server.mjs");
  await writeFile(
    stub,
    `
    import { createInterface } from "node:readline";
    if (process.argv.slice(2).join(" ") !== "app-server --stdio" ||
        process.env.OPENAI_API_KEY || process.env.OPENAI_BASE_URL) process.exit(1);
    let initialized = false;
    for await (const line of createInterface({ input: process.stdin })) {
      const request = JSON.parse(line);
      if (request.id === 1 && request.method === "initialize") {
        initialized = true;
        console.log("provider notification");
        console.log(JSON.stringify({ id: 1, result: {} }));
        continue;
      }
      if (!initialized || request.id !== 2 || request.method !== "account/rateLimits/read") process.exit(1);
      console.log(JSON.stringify({ id: 2, result: { rateLimitsByLimitId: {
        codex: {
          limitName: "Codex",
          primary: { usedPercent: 53, windowDurationMins: 300, resetsAt: 1794884400 },
          secondary: { usedPercent: 100, windowDurationMins: 10080 },
        },
      } } }));
      break;
    }`,
  );
  vi.stubEnv("OPENAI_API_KEY", "fixture-only-key");
  vi.stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:1");
  vi.mocked(resolveExecutable).mockResolvedValue({
    command: process.execPath,
    prefix: [stub],
  });
  const connection: ConnectionConfig = {
    id: "openai:codex-login",
    adapter: "codex-builtin",
    provider: "openai",
    enabled: true,
    mode: "builtin",
  };
  const result = await capacityForProject(root, settings([connection]));
  expect(result[connection.id]).toMatchObject({
    kind: "subscription",
    status: "exact",
    windows: [
      {
        label: "Codex primary",
        durationMinutes: 300,
        remainingPercent: 47,
        resetsAt: new Date(1794884400 * 1000).toISOString(),
      },
      { label: "Codex secondary", durationMinutes: 10080, remainingPercent: 0 },
    ],
  });
});
