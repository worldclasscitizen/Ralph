import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

function parts(version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version))
    throw new Error("Expected a stable release version");
  const values = version.split(".").map(Number);
  if (!values.every(Number.isSafeInteger)) throw new Error("Invalid version");
  return values;
}

export function verifyVersion(previous, current, lock, approved) {
  const [major, minor, patch] = parts(previous);
  parts(current);
  const nextPatch = [major, minor, patch + 1].join(".");
  const larger = [major, minor + 1, 0].join(".") === current ||
    [major + 1, 0, 0].join(".") === current;
  if (current !== nextPatch && !(larger && approved === current))
    throw new Error(`Expected ${nextPatch} or an explicitly approved minor/major release`);
  if (lock.version !== current || lock.packages?.[""]?.version !== current)
    throw new Error("Lockfile version mismatch");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = process.argv[2];
  if (!/^[0-9a-f]{40}$/.test(base)) throw new Error("Expected base commit SHA");
  const previous = JSON.parse(execFileSync("git", ["show", base + ":package.json"], { encoding: "utf8" }));
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  verifyVersion(previous.version, version, JSON.parse(readFileSync("package-lock.json", "utf8")),
    process.env.APPROVED_RALPH_VERSION);
  if (!readFileSync("docs/releases/" + version + ".md", "utf8").trim())
    throw new Error("Release notes required");
}
