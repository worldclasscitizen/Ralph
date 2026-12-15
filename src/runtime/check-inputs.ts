import { posix } from "node:path";
import { git } from "../workspace/manager.js";

// Read literal command arguments as data. Do not run a shell, load modules,
// or use the candidate package's npm executable while authorizing repairs.
function argumentsOf(line: string) {
  const words: string[] = [];
  let word = "", quote = "";
  const push = () => { if (word) words.push(word); word = ""; };
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote !== "'" && c === "\\" && /[\s"'\\=]/.test(line[i + 1] ?? "")) {
      word += line[++i];
    } else if (quote) {
      if (quote === c) quote = "";
      else word += c;
    } else if (c === "'" || c === '"') quote = c;
    else if (/[\s;&|<>]/.test(c)) push();
    else word += c;
  }
  if (quote) return;
  push();
  return words;
}

async function packageScripts(root: string, head: string) {
  const entry = await git(root, ["ls-tree", "-l", head, "--", "package.json"]);
  if (!entry) return {};
  const object = /^100(?:644|755) blob ([0-9a-f]+)\s+(\d+)\tpackage\.json$/.exec(entry);
  if (!object || Number(object[2]) > 1_048_576) return;
  const content = await git(root, ["cat-file", "blob", object[1]!]);
  try {
    const scripts = JSON.parse(content)?.scripts ?? {};
    if (typeof scripts === "object" && !Array.isArray(scripts)) return scripts as Record<string, unknown>;
  } catch {
    // A damaged manifest cannot establish a safe edit boundary.
  }
}

export async function protectedCheckInputs(root: string, heads: string[], commands: string[]) {
  const inputs = new Set<string>();
  const pending = [...commands];
  const visited = new Set<string>();
  let manifests: Awaited<ReturnType<typeof packageScripts>>[] | undefined;
  for (const line of pending) {
    if (/^node --check [\w./-]+$/.test(line)) continue;
    const words = argumentsOf(line);
    if (!words) return;
    for (const [i, arg] of words.entries()) {
      const file = arg.replace(/^--?[\w-]+=/, "").replaceAll("\\", "/");
      inputs.add(posix.normalize(file));
      if (!/^(?:npm|npm\.cmd)$/i.test(arg)) continue;
      inputs.add("package.json");
      const action = words[i + 1];
      const script: string | undefined = action === "run" || action === "run-script" ? words[i + 2]
        : action === "test" || action === "t" ? "test" : undefined;
      if (!script || script.startsWith("-") || words.some((w) => /^(?:-w|--workspace|--prefix)/.test(w))) return;
      if (visited.has(script)) continue;
      visited.add(script);
      manifests ??= await Promise.all([...new Set(heads)].map((head) => packageScripts(root, head)));
      let found = false;
      for (const scripts of manifests) {
        if (!scripts) return;
        const hooks: string[] = ["pre" + script, script, "post" + script];
        for (const key of hooks) {
          if (!Object.hasOwn(scripts, key)) continue;
          const command = scripts[key];
          if (typeof command !== "string") return;
          pending.push(command);
          if (key === script) found = true;
        }
      }
      if (!found) return;
    }
  }
  return [...inputs];
}
