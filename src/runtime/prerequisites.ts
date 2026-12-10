import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { NodeSpec } from "../graph/schema.js";
import { commandExists } from "../util.js";

export async function readableProjectFile(root: string, path: string): Promise<string> {
  const target = await realpath(resolve(root, path));
  const rel = relative(await realpath(root), target);
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) ||
      rel.split(sep).some((segment) => segment.toLowerCase() === ".git") || !(await stat(target)).isFile())
    throw new Error("Expected a readable file inside the worktree");
  await access(target, constants.R_OK);
  return target;
}

export async function hashProjectFile(root: string, path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(await readableProjectFile(root, path))) hash.update(chunk);
  return { path, sha256: hash.digest("hex") };
}

export async function verificationFiles(root: string, paths: string[]) {
  try {
    return await Promise.all([...new Set(paths)].sort().map((path) => hashProjectFile(root, path)));
  } catch {
    // An unobservable input cannot establish a reusable verification receipt.
    return undefined;
  }
}

export async function inspectPrerequisites(root: string, prerequisites: NonNullable<NodeSpec["prerequisites"]>) {
  return Promise.all(prerequisites.map(async (prerequisite) => {
    try {
      if (prerequisite.kind === "file") {
        await readableProjectFile(root, prerequisite.path);
      } else {
        const path = await commandExists(prerequisite.name, { executable: true, cwd: root });
        if (!path) throw new Error("Tool is unavailable");
      }
      return { ...prerequisite, ready: true };
    } catch {
      return { ...prerequisite, ready: false };
    }
  }));
}
