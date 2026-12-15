import { RalphError } from "../util.js";
import type { GraphRevision, WorkerAgreement } from "./schema.js";

const relates = (rule: WorkerAgreement, id: string) =>
  rule.producer === id || rule.consumer === id;
const pair = (from: string, to: string) => JSON.stringify([from, to]);
const invalid = (detail: string) => new RalphError(detail, "invalid_graph", 4);

export function checkAgreements(graph: GraphRevision) {
  if (!graph.agreements) return; // Previously approved graphs have no agreement field.
  const workers = new Map(
    graph.nodes
      .filter((n) => n.kind === "worker" && n.nodeId !== "repair")
      .map((n) => [n.nodeId, n]),
  );
  const known = new Set<string>();
  const pairs = new Set<string>();
  for (const {
    producer,
    consumer,
    operation,
    success,
    failure,
  } of graph.agreements) {
    if (
      producer === consumer ||
      !workers.has(producer) ||
      !workers.has(consumer)
    )
      throw invalid(
        "Agreements require two distinct existing workers: " +
          pair(producer, consumer),
      );
    const key = JSON.stringify([
      producer,
      consumer,
      operation.trim().toLowerCase(),
    ]);
    if (known.has(key))
      throw invalid("Duplicate or conflicting agreement: " + key);
    if (success.trim() === failure.trim())
      throw invalid("Success and failure must be distinguishable: " + key);
    known.add(key);
    pairs.add(pair(producer, consumer));
  }
  function requirePair(from: string, to: string, value: string) {
    if (!pairs.has(pair(from, to)))
      throw invalid(
        "Missing behavior agreement from " +
          from +
          " to " +
          to +
          " for " +
          value,
      );
  }
  for (const consumer of workers.values()) {
    for (const { from, path } of consumer.flow?.inputs ?? [])
      requirePair(from, consumer.nodeId, path);
    for (const producer of workers.values()) {
      if (producer === consumer) continue;
      for (const resource of producer.flow?.resources ?? []) {
        if (resource.access !== "write") continue;
        const other = consumer.flow?.resources.find(
          (r) => r.id === resource.id,
        );
        if (
          other &&
          (other.access === "read" ||
            !pairs.has(pair(consumer.nodeId, producer.nodeId)))
        )
          requirePair(producer.nodeId, consumer.nodeId, resource.id);
      }
    }
  }
}

export function agreementInstructions(graph: GraphRevision, id?: string) {
  const rules = (graph.agreements ?? []).filter(
    (rule) => !id || id === "repair" || relates(rule, id),
  );
  return rules.length
    ? [
        "작업 간 공통 규칙을 적용하고 성공·실패 경로를 확인하세요. " +
          JSON.stringify(rules),
      ]
    : [];
}

// Changing a behavior invalidates both participants. Renaming a failed peer during
// recovery preserves the surviving worker's role and the actual terms.
export function agreementTerms(graph: GraphRevision, id: string) {
  const all =
    id === "repair" ||
    graph.nodes.find((n) => n.nodeId === id)?.kind === "validate";
  return (graph.agreements ?? [])
    .filter((rule) => all || relates(rule, id))
    .map(({ producer, consumer, ...terms }) => ({
      role:
        producer === id ? "producer" : consumer === id ? "consumer" : "review",
      ...terms,
    }));
}

export function replaceParticipant(
  graph: GraphRevision,
  from: string,
  to: string,
) {
  return graph.agreements?.map((rule) => ({
    ...rule,
    producer: rule.producer === from ? to : rule.producer,
    consumer: rule.consumer === from ? to : rule.consumer,
  }));
}
