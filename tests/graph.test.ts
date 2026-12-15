import { describe, it, expect, vi } from "vitest";
import fc from "fast-check";
import { mkdtemp, readFile, appendFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_BUDGET,
  digest,
  type GraphRevision,
} from "../src/graph/schema.js";
import {
  compileGraph,
  compileGraphProposal,
  singleGraph,
  topological,
} from "../src/graph/compiler.js";
import { reviseGraph } from "../src/graph/revisions.js";
import { RunStore } from "../src/storage/run-store.js";
import { agreementInstructions, replaceParticipant } from "../src/graph/agreements.js";
import { graphPlannerPrompt } from "../src/prompts.js";
import { validateContract } from "../src/contracts.js";
import { schedule } from "../src/graph/scheduler.js";
import {
  approvePlan,
  assertPlanApproved,
} from "../src/interaction/approval.js";

const envelope = {
  readPaths: ["**"],
  writePaths: ["src/**"],
  exclude: [".git/**"],
  verifierIds: ["check"],
  budget: DEFAULT_BUDGET,
};
function graph(): GraphRevision {
  return singleGraph("test-run", {
    taskType: "backend_core",
    goal: "Change code",
    readPaths: ["**"],
    writePaths: ["src/a.ts"],
    acceptanceCriteria: ["check passes"],
    requiredCapabilities: [],
    inputArtifacts: [],
    verifierIds: ["check"],
    budget: { maxIterations: 6 },
  });
}
const rule = {
  producer: "work", consumer: "test", operation: "publish record", input: "id and name",
  success: "saved record", failure: "conflict", onFailure: "retain original and ask for a new name",
  invariants: ["a name occurs at most once"],
};
describe("graph compiler", () => {
  it("explains artifact and verifier semantics and still rejects the observed invalid model graphs", () => {
    const contract = validateContract({ taskType: "backend_core", goal: "Implement code", acceptanceCriteria: ["Checks pass"] }, "/fixture");
    const prompt = graphPlannerPrompt(contract, "test-run", envelope);
    const schema = JSON.parse(prompt.match(/Graph JSON Schema: ([^\n]+)/)![1]!);
    expect(schema.properties.workers.items.properties).not.toHaveProperty("inputArtifacts");
    expect(schema.properties.workers.items.properties).not.toHaveProperty("generation");
    expect(prompt).toContain('Available capability IDs: []');
    expect(prompt).toContain('Approved verifier command strings: ["check"]');
    const valid = graph();
    for (const mutate of [
      (g: GraphRevision) => g.edges.push({ ...g.edges[0]!, kind: "order" }),
      (g: GraphRevision) => g.nodes[0]!.inputArtifacts.push("src/a.ts"),
      (g: GraphRevision) => { g.nodes[0]!.verifierIds = ["invented-check"]; },
      (g: GraphRevision) => g.nodes[0]!.requiredCapabilities.push("javascript"),
    ]) {
      const invalid = structuredClone(valid);
      mutate(invalid);
      expect(() => compileGraph(invalid, envelope)).toThrow();
    }
    expect(compileGraph(valid, envelope).nodes).toHaveLength(3);
  });
  it("adds runtime nodes and builds a file handoff from a worker proposal", () => {
    const { nodeId, kind, generation, inputArtifacts, ...task } = graph().nodes[0]!;
    const source = { ...task, nodeId, title: "Build store",
      flow: { inputs: [], outputs: ["src/a.ts"], resources: [] } };
    const consumer = { ...source, nodeId: "test", title: "Verify store", writePaths: ["src/test.ts"],
      flow: { inputs: [{ from: nodeId, path: "src/a.ts" }], outputs: [], resources: [] } };
    const proposal = { workers: [source, consumer], agreements: [rule], orderDependencies: [
      { from: nodeId, to: "test" }, { from: nodeId, to: "test" },
    ] };
    for (const agreements of [[], [rule, rule], [{ ...rule, consumer: "missing" }],
      [{ ...rule, failure: rule.success }], [{ ...rule, onFailure: "  " }], [{ ...rule, invariants: [] }]]) {
      expect(() => compileGraphProposal({ ...proposal, agreements }, "reviewed", task, envelope)).toThrow();
    }
    const compiled = compileGraphProposal(proposal, "reviewed", task, envelope);
    expect(compiled).toMatchObject({ runId: "reviewed", revision: 1, reason: "initial" });
    expect(compiled.nodes.map((node) => [node.kind, node.generation])).toEqual([
      ["worker", 0], ["worker", 0], ["integrate", 0], ["validate", 0],
    ]);
    expect(compiled.edges.filter((edge) => edge.to === "test")).toEqual([
      { from: nodeId, to: "test", kind: "artifact" },
    ]);
    expect(() => compileGraphProposal({
      ...proposal, workers: [{ ...source, writePaths: ["README.md"] }, consumer],
    }, "reviewed", task, envelope)).toThrow(/outside approval/);
  });
  it("keeps behavior agreements parallel and rechecks both participants when terms change", () => {
    const { nodeId, kind, generation, inputArtifacts, ...task } = graph().nodes[0]!;
    const producer = { ...task, nodeId, title: "Produce", flow: { inputs: [], outputs: [], resources: [] } };
    const consumer = { ...structuredClone(producer), nodeId: "test", title: "Consume", writePaths: ["src/view.ts"] };
    const unrelated = { ...structuredClone(producer), nodeId: "other", title: "Other", writePaths: ["src/doc.ts"] };
    const proposal = { workers: [producer, consumer, unrelated], agreements: [rule], orderDependencies: [] };
    expect(() => compileGraphProposal({ ...proposal, agreements: undefined }, "shared", task, envelope)).toThrow(/shared interfaces/);
    expect(compileGraphProposal({ ...proposal, agreements: [] }, "independent", task, envelope).agreements).toEqual([]);
    const g = compileGraphProposal(proposal, "shared", task, envelope);
    expect(g.edges.every(e => !["test", "work", "other"].includes(e.to))).toBe(true);
    expect(agreementInstructions(g, "work")).toEqual(agreementInstructions(g, "test"));
    expect(agreementInstructions(g, "repair")).toEqual(agreementInstructions(g));
    expect(agreementInstructions(g, "other")).toEqual([]);
    expect(agreementInstructions(g, "test")[0]).toContain(rule.onFailure);
    expect(replaceParticipant(g, "work", "recover-1")![0]).toMatchObject({producer: "recover-1", consumer: "test"});
    expect(replaceParticipant(g, "test", "recover-2")![0]).toMatchObject({producer: "work", consumer: "recover-2"});
    const next = reviseGraph(g, { ...g, agreements: [{ ...rule, failure: "conflict or invalid" }] }, {}, envelope);
    expect(next.nodes.slice(0, 3).map(n => n.generation)).toEqual([1, 1, 0]);
    expect(() => reviseGraph(g, { ...g, agreements: undefined }, {}, envelope)).toThrow(/agreements/);
    const shared = structuredClone(g);
    shared.nodes[0]!.flow!.resources.push({id:"report", access:"write"});
    shared.nodes[1]!.flow!.resources.push({id:"report", access:"read"});
    expect(() => compileGraph({ ...shared, agreements: [] }, envelope)).toThrow(/Missing behavior/);
    expect(compileGraph(shared, envelope).agreements).toEqual([rule]);
    shared.nodes[1]!.flow!.resources[0]!.access = "write";
    expect(compileGraph(shared, envelope).agreements).toEqual([rule]);
  });
  it("rejects invalid references, cycles, duplicate IDs and unverified writes", () => {
    const g = graph();
    expect(() =>
      compileGraph(
        {
          ...g,
          edges: [...g.edges, { from: "missing", to: "work", kind: "order" }],
        },
        envelope,
      ),
    ).toThrow(/Unknown/);
    expect(() =>
      compileGraph(
        {
          ...g,
          edges: [...g.edges, { from: "validate", to: "work", kind: "order" }],
        },
        envelope,
      ),
    ).toThrow(/cycle/);
    expect(() =>
      compileGraph({ ...g, nodes: [...g.nodes, g.nodes[0]!] }, envelope),
    ).toThrow(/Duplicate/);
    expect(() => compileGraph({ ...g, edges: [] }, envelope)).toThrow(
      /validation/,
    );
  });
  it("rejects writes outside approval and traversal", () => {
    for (const path of [
      "README.md",
      "../outside",
      "C:/temp/out",
      ".git/config",
    ]) {
      const g = graph();
      g.nodes[0]!.writePaths = [path];
      expect(() => compileGraph(g, envelope)).toThrow();
    }
  });
  it("serializes overlapping workers without introducing cycles", () => {
    const g = graph();
    g.nodes.splice(1, 0, { ...g.nodes[0]!, nodeId: "second" });
    g.edges.push({ from: "second", to: "integrate", kind: "artifact" });
    const compiled = compileGraph(g, envelope);
    expect(compiled.edges).toContainEqual({
      from: "work",
      to: "second",
      kind: "artifact",
    });
    expect(topological(compiled).indexOf("work")).toBeLessThan(
      topological(compiled).indexOf("second"),
    );
  });
  it("compiles a declared file handoff and rejects unknown inputs and conflicting ownership", () => {
    const g = graph();
    expect(() => compileGraph(g, { ...envelope, minWorkers: 2 })).toThrow(/at least 2 workers/);
    const source = g.nodes[0]!;
    source.flow = { inputs: [], outputs: ["src/a.ts"], resources: [] };
    const consumer = {
      ...source, nodeId: "consumer", writePaths: ["src/ab.ts"],
      flow: { inputs: [{ from: "work", path: "src/a.ts" }], outputs: [], resources: [] },
    };
    g.nodes.push(consumer);
    g.edges.push({ from: "consumer", to: "integrate", kind: "artifact" });
    expect(compileGraph(g, envelope).edges).toContainEqual({ from: "work", to: "consumer", kind: "artifact" });
    consumer.flow.inputs[0]!.path = "src/missing.ts";
    expect(() => compileGraph(g, envelope)).toThrow(/declared by producer/);
    consumer.flow.inputs = [];
    expect(compileGraph(g, envelope).edges).toHaveLength(3);
    consumer.writePaths = ["src/a.ts"];
    expect(() => compileGraph(g, envelope)).toThrow(/write overlapping/);
    consumer.flow.inputs = [{ from: "work", path: "src/a.ts" }];
    g.edges.push({ from: "consumer", to: "work", kind: "order" });
    expect(() => compileGraph(g, envelope)).toThrow(/cycle/);
  });
  it("topological ordering respects generated chain edges", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 30 }), (count) => {
        const g = graph();
        g.nodes = Array.from({ length: count }, (_, i) => ({
          ...g.nodes[0]!,
          nodeId: `n${i}`,
        }));
        g.edges = Array.from({ length: count - 1 }, (_, i) => ({
          from: `n${i}`,
          to: `n${i + 1}`,
          kind: "order" as const,
        }));
        expect(topological(g)).toEqual(g.nodes.map((n) => n.nodeId));
      }),
    );
  });
  it("only increments changed nodes and their descendants", () => {
    const g = graph(),
      next = structuredClone(g);
    next.nodes[0]!.goal = "Updated implementation";
    const revised = reviseGraph(g, next, {}, envelope);
    expect(revised.nodes.every((n) => n.generation === 1)).toBe(true);
    expect(() =>
      reviseGraph(
        g,
        next,
        { work: { status: "running", generation: 0, iteration: 1 } },
        envelope,
      ),
    ).toThrow(/active/);
  });
});
describe("durable graph state", () => {
  it("waits for an active writer of a shared resource while unrelated work proceeds", async () => {
    const store = new RunStore(await mkdtemp(join(tmpdir(), "ralph-resource-")), "test-run");
    const g = graph();
    const worker = g.nodes[0]!;
    worker.flow = { inputs: [], outputs: [], resources: [{ id: "service:local", access: "write" }] };
    g.nodes.splice(1, 0,
      { ...worker, nodeId: "reader", writePaths: ["src/b.ts"],
        flow: { inputs: [], outputs: [], resources: [{ id: "service:local", access: "read" }] } },
      { ...worker, nodeId: "independent", writePaths: ["src/c.ts"],
        flow: { inputs: [], outputs: [], resources: [] } },
    );
    g.edges.push({ from: "reader", to: "integrate", kind: "artifact" }, { from: "independent", to: "integrate", kind: "artifact" });
    await store.acquire();
    try {
      await store.append({ type: "graph.revised", payload: { graph: compileGraph(g, envelope) } }, 1);
      let finishWriter!: () => void;
      const independentStarted = new Promise<void>((resolve) => { finishWriter = resolve; });
      const events: string[] = [];
      const state = await schedule(g, store, 3, async (node) => {
        events.push(`start:${node.nodeId}`);
        if (node.nodeId === "independent") finishWriter();
        if (node.nodeId === "work") await independentStarted;
        events.push(`finish:${node.nodeId}`);
        return { nodeId: node.nodeId, generation: node.generation, outcome: "completed",
          inputDigest: "test", artifactIds: [], evidenceIds: [], summary: "Done" };
      }, new AbortController().signal);
      expect(events.indexOf("start:independent")).toBeLessThan(events.indexOf("finish:work"));
      expect(events.indexOf("start:reader")).toBeGreaterThan(events.indexOf("finish:work"));
      expect(state.nodes.validate?.status).toBe("completed");
    } finally {
      await store.release();
    }
  });
  it("serializes concurrent appends and reconstructs without executing effects", async () => {
    const root = await mkdtemp(join(tmpdir(), "ralph-store-"));
    const store = new RunStore(root, "test-run");
    await store.acquire();
    await store.append(
      { type: "graph.revised", payload: { graph: graph() } },
      1,
    );
    await Promise.all(
      Array.from({ length: 20 }, () =>
        store.append({ type: "runtime.elapsed", payload: { ms: 1 } }, 1),
      ),
    );
    expect((await store.state()).activeMs).toBe(20);
    expect((await store.readAfter(18)).map((e) => e.seq)).toEqual([19, 20, 21]);
    await store.saveSnapshot();
    await writeFile(join(store.directory, "snapshot.json"), "broken");
    expect((await store.loadSnapshot()).activeMs).toBe(20);
    await store.release();
  });
  it("rejects a second owner and repairs only an incomplete tail", async () => {
    const root = await mkdtemp(join(tmpdir(), "ralph-store-"));
    const store = new RunStore(root, "test-run");
    await store.acquire();
    await expect(new RunStore(root, "other-run").acquire()).rejects.toThrow(
      /supervisor/,
    );
    await store.append(
      { type: "graph.revised", payload: { graph: graph() } },
      1,
    );
    await appendFile(store.journal.path, '{"torn":');
    await expect(store.journal.read()).rejects.toThrow(/tail/);
    expect(await store.journal.read(true)).toHaveLength(1);
    const text = await readFile(store.journal.path, "utf8");
    await writeFile(store.journal.path, text.replace('"seq":1', '"seq":2'));
    await expect(store.journal.read(true)).rejects.toThrow(/integrity/);
    await store.release();
  });
  it("schedules independent work concurrently and waits for fan-in", async () => {
    const root = await mkdtemp(join(tmpdir(), "ralph-schedule-"));
    const store = new RunStore(root, "test-run");
    await store.acquire();
    const g = graph();
    g.nodes.splice(1, 0, {
      ...g.nodes[0]!,
      nodeId: "second",
      writePaths: ["src/b.ts"],
    });
    g.edges.push({ from: "second", to: "integrate", kind: "artifact" });
    await store.append({ type: "graph.revised", payload: { graph: g } }, 1);
    let active = 0,
      max = 0;
    let release!: () => void;
    const barrier = new Promise<void>((r) => (release = r));
    const done: string[] = [];
    const state = await schedule(
      g,
      store,
      2,
      async (n) => {
        active++;
        max = Math.max(max, active);
        if (n.kind === "integrate")
          expect(done).toEqual(expect.arrayContaining(["work", "second"]));
        if (n.kind === "worker") {
          if (active === 2) release();
          await barrier;
        }
        active--;
        done.push(n.nodeId);
        return {
          nodeId: n.nodeId,
          generation: 0,
          inputDigest: digest(n),
          outcome: "completed",
          artifactIds: [],
          evidenceIds: [],
          summary: "ok",
        };
      },
      new AbortController().signal,
    );
    expect(max).toBe(2);
    expect(
      Object.values(state.nodes).every((n) => n.status === "completed"),
    ).toBe(true);
    await store.release();
  });
  it("marks descendants blocked instead of reporting success", async () => {
    const root = await mkdtemp(join(tmpdir(), "ralph-schedule-"));
    const store = new RunStore(root, "test-run");
    await store.acquire();
    await store.append(
      { type: "graph.revised", payload: { graph: graph() } },
      1,
    );
    const state = await schedule(
      graph(),
      store,
      1,
      async () => {
        throw new Error("no route");
      },
      new AbortController().signal,
    );
    expect(state.nodes.work?.status).toBe("blocked");
    expect(state.nodes.validate?.status).toBe("blocked");
    await store.release();
  });
  it("fails the run before dispatch when the running state cannot be recorded", async () => {
    const root = await mkdtemp(join(tmpdir(), "ralph-schedule-"));
    const store = new RunStore(root, "test-run");
    const topology = graph();
    await store.acquire();
    try {
      await store.append({ type: "graph.revised", payload: { graph: topology } }, 1);
      const failure = new Error("Node journal write failed");
      vi.spyOn(store, "append").mockRejectedValueOnce(failure);
      const execute = vi.fn();

      await expect(schedule(topology, store, 1, execute, new AbortController().signal))
        .rejects.toBe(failure);
      expect(execute).not.toHaveBeenCalled();
      expect((await store.state()).nodes.work?.status).toBe("pending");
      expect((await store.state()).nodes.integrate?.status).toBe("pending");
    } finally {
      await store.release();
    }
  });
});

it("stores immutable redacted artifacts and refuses corrupted duplicates", async () => {
  const root = await mkdtemp(join(tmpdir(), "ralph-artifacts-"));
  const store = new RunStore(root, "artifact-test");
  await expect(store.graph()).rejects.toThrow(/No graph/);
  await expect(
    store.append({ type: "runtime.elapsed", payload: { ms: 1 } }, 1),
  ).rejects.toThrow(/owning/);
  await store.release();
  const value = {
    apiKey: "credential",
    findings: [{ ok: true, count: 2, note: null }],
  };
  const id = await store.putArtifact(value);
  expect(await store.putArtifact(value)).toBe(id);
  expect(((await store.artifact(id)) as any).apiKey).toBe("[REDACTED]");
  await writeFile(
    join(store.directory, "artifacts", `${id}.json`),
    JSON.stringify({ changed: true }),
  );
  await expect(store.putArtifact(value)).rejects.toThrow(/integrity/);
});
it("treats malformed middle records, including empty lines, as corruption", async () => {
  for (const middle of ["not-json", ""]) {
    const root = await mkdtemp(join(tmpdir(), "ralph-corrupt-")),
      store = new RunStore(root, "broken");
    await store.acquire();
    try {
      await store.append({ type: "runtime.elapsed", payload: { ms: 1 } }, 1);
      await appendFile(store.journal.path, middle + "\n");
      await expect(store.journal.read(true)).rejects.toThrow(/corrupt/);
    } finally {
      await store.release();
    }
  }
});
it("interruption waits for the running executor and does not start descendants", async () => {
  const root = await mkdtemp(join(tmpdir(), "ralph-interrupt-")),
    store = new RunStore(root, "test-run"),
    controller = new AbortController();
  await store.acquire();
  try {
    await store.append(
      { type: "graph.revised", payload: { graph: graph() } },
      1,
    );
    const state = await schedule(
      graph(),
      store,
      1,
      async () => {
        controller.abort();
        throw "Executor stopped";
      },
      controller.signal,
    );
    expect(state.nodes.work?.status).toBe("interrupted");
    expect(state.nodes.integrate?.status).toBe("pending");
    expect(state.nodes.work?.error).toBe("Executor stopped");
  } finally {
    await store.release();
  }
});
it("does not queue missing node states or nodes with unfinished inputs", async () => {
  const { readyNodes } = await import("../src/graph/scheduler.js");
  const { replay } = await import("../src/storage/run-store.js");
  const state = replay("test-run", []);
  expect(readyNodes(graph(), state)).toEqual([]);
  state.nodes.integrate = { status: "queued", generation: 0, iteration: 0 };
  expect(readyNodes(graph(), state)).toEqual([]);
});
