import { describe, expect, it } from "vitest";
import { sessionCost } from "../src/gateway/session-cost.js";
import type { EventEnvelope } from "../src/graph/schema.js";
import type { AgentUsage } from "../src/types.js";

describe("cost of one session", () => {
  const finish = (attemptId: string, connectionId: string, modelId: string, usage?: AgentUsage) =>
    ({ type: "invocation.finished", payload: { attemptId, connectionId, modelId, usage } }) as EventEnvelope;

  it("charges cache hits separately and counts missing calls without treating them as free", () => {
    const known = finish("1","openai:codex-login","gpt-6.2-sol",{inputTokens:1000,cachedTokens:500,outputTokens:200});
    const unknown = finish("2","google:antigravity-login","gemini-4-neon-high",{inputTokens:1000,outputTokens:200});
    const data = sessionCost([known,known,unknown]);
    expect(data.calls).toBe(2);
    expect(data.pricedCalls).toBe(1);
    expect(data.usd).toBeCloseTo(0.00305);
    expect(data.rows[1]?.usd).toBeNull();
    expect(sessionCost([unknown]).usd).toBeNull();
  });

  it("does not charge Claude cache writes as ordinary cached input", () => {
    const data = sessionCost([finish("1","anthropic:claude-login","claude-opus-5-5",
      {inputTokens:1000,cachedTokens:200,cacheWriteTokens:300,outputTokens:100})]);
    expect(data.usd).toBeCloseTo(0.00554);
  });
});
