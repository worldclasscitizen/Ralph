import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  antigravityWindows,
  readAntigravityCapacity,
} from "../src/providers/antigravity-capacity.js";

it("reads official quota fractions and reset times without inventing balances", () => {
  const now = Date.parse("2026-11-17T00:00:00Z");
  expect(
    antigravityWindows(
      {
        "gemini-5h": {
          remaining_fraction: 0.8768,
          reset_time: "2026-11-17T03:00:00Z",
        },
        "gemini-weekly": { remaining_fraction: 0, reset_in_seconds: 7200 },
        "gemini-argon-wtu-weekly": { remaining_fraction: 0.81 },
        "gemini-disabled": { remaining_fraction: 0.5, disabled: true },
        "3p-5h": { remaining_fraction: 0.5, reset_in_seconds: 900 },
        "3p-weekly": { remaining_fraction: 0.8 },
        credits: { remaining_amount: 7 },
        "gemini-fraction-out-of-range": { remaining_fraction: 101 },
        "gemini-negative-fraction": { remaining_fraction: -0.2 },
        "gemini-not-finite": { remaining_fraction: Infinity },
      },
      now,
    ),
  ).toEqual([
    {
      label: "gemini-5h",
      remainingPercent: 87.7,
      durationMinutes: 300,
      resetsAt: "2026-11-17T03:00:00.000Z",
    },
    {
      label: "gemini-weekly",
      remainingPercent: 0,
      durationMinutes: 10080,
      resetsAt: "2026-11-17T02:00:00.000Z",
    },
    {
      label: "gemini-argon-wtu-weekly",
      remainingPercent: 81,
      durationMinutes: 10080,
    },
  ]);
});

it.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "captures Gemini quota through the CLI terminal hook without sending a model request",
  async () => {
    const bin = await mkdtemp(join(tmpdir(), "ralph-fake-agy-"));
    try {
      await writeFile(join(bin, "agy"), `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const [flag, mode, settingsFlag, rawSettings] = process.argv.slice(2);
if (flag !== "--mode" || mode !== "plan" || settingsFlag !== "--settings" ||
    process.argv.length !== 6 || !process.stdin.isTTY || process.env.GEMINI_API_KEY) process.exit(1);
const { statusLine } = JSON.parse(rawSettings);
if (!statusLine.enabled || statusLine.type !== "command") process.exit(1);
const result = spawnSync(statusLine.command, { shell: true, input: JSON.stringify({
  product: "antigravity",
  quota: {
    "gemini-5h": { remaining_fraction: 0.31 },
    "gemini-weekly": { remaining_fraction: 0.62 },
    "gemini-argon-wtu-weekly": { remaining_fraction: 0.75 },
    "3p-5h": { remaining_fraction: 0.91 },
  },
}) });
if (result.status !== 0) process.exit(1);
process.stdin.resume();
`, { mode: 0o755 });
      vi.stubEnv("PATH", bin + delimiter + process.env.PATH);
      vi.stubEnv("GEMINI_API_KEY", "fixture-key");
      await expect(readAntigravityCapacity()).resolves.toMatchObject({
        kind: "subscription", status: "exact",
        windows: [
          { label: "gemini-5h", remainingPercent: 31, durationMinutes: 300 },
          { label: "gemini-weekly", remainingPercent: 62, durationMinutes: 10080 },
          { label: "gemini-argon-wtu-weekly", remainingPercent: 75, durationMinutes: 10080 },
        ],
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(bin, { recursive: true, force: true });
    }
  },
);

it.runIf(process.platform === "win32")("keeps Gemini quota unavailable without a supported terminal hook", async () => {
  const result = await readAntigravityCapacity();
  expect(result.status).toBe("unavailable");
  expect(result.windows).toBeUndefined();
});
