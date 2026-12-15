import { expect, it } from "vitest";
import { verifyVersion } from "../scripts/check-version.mjs";
import { VERSION } from "../src/version.js";

const lock = (version: string) => ({ version, packages: { "": { version } } });

it("requires the next patch and both lockfile versions", () => {
  expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  expect(() => verifyVersion("0.4.9", "0.4.10", lock("0.4.10"))).not.toThrow();
  for (const version of ["0.4.9", "0.4.8", "0.4.11", "0.4.010", "0.4.10-rc"])
    expect(() => verifyVersion("0.4.9", version, lock(version), version)).toThrow();
  expect(() => verifyVersion("0.4.9", "0.4.10", { ...lock("0.4.9"), version: "0.4.10" })).toThrow();
  expect(() => verifyVersion("0.4.9", "0.4.10", { ...lock("0.4.10"), version: "0.4.9" })).toThrow();
});

it.each(["0.5.0", "1.0.0"])("requires exact owner approval for %s", (v) => {
  expect(() => verifyVersion("0.4.3", v, lock(v), "2.0.0")).toThrow();
  expect(() => verifyVersion("0.4.3", v, lock(v), v)).not.toThrow();
});
