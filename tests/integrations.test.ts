import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  homedir: () => fixture.home,
}));

it("installs, reports, and removes only the selected host integrations", async () => {
  fixture.home = await mkdtemp(join(tmpdir(), "ralph-host-integrations-"));
  try {
    const { installIntegrations, integrationStatus, uninstallIntegrations } =
      await import("../src/integrations.js");
    const installed = async () =>
      (await integrationStatus())
        .filter((row) => row.installed)
        .map((row) => row.name);
    expect(await installed()).toEqual([]);
    await installIntegrations(["codex", "claude"]);
    expect(await installed()).toEqual(["codex", "claude"]);
    const expected = await readFile("integrations/codex/SKILL.md", "utf8");
    expect(
      await readFile(
        join(fixture.home, ".agents", "skills", "ralph", "SKILL.md"),
        "utf8",
      ),
    ).toBe(expected);
    await expect(installIntegrations(["unknown-host"])).rejects.toThrow(
      "unknown-host",
    );
    await installIntegrations([]);
    expect(await installed()).toEqual([
      "codex",
      "claude",
      "antigravity",
      "gemini",
    ]);
    await uninstallIntegrations(["codex"]);
    expect(await installed()).toEqual(["claude", "antigravity", "gemini"]);
    await uninstallIntegrations([]);
    await uninstallIntegrations([]);
    expect(await installed()).toEqual([]);
  } finally {
    await rm(fixture.home, { recursive: true, force: true });
  }
});
