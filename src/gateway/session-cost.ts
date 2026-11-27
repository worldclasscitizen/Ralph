import type { EventEnvelope } from "../graph/schema.js";
import type { AgentUsage } from "../types.js";

type Rates = { input: number; output: number; cached: number; cacheWrite?: number; source: string };
const openai = "https://developers.openai.com/api/docs/pricing";
const claude = "https://platform.claude.com/docs/en/about-claude/pricing";
const gemini = "https://cloud.google.com/model-garden/pricing";
const glm = "https://docs.z.ai/guides/overview/pricing";
const deepseek = "https://api-docs.deepseek.com/quick_start/pricing";
const prices: Record<string, Rates> = {
  "openai/gpt-6.2-sol": { input: 2, cached: 0.1, output: 10, source: openai },
  "openai/gpt-6.1-sol": { input: 2, cached: 0.1, output: 10, source: openai },
  "openai/gpt-6.2-astra": { input: 8, cached: 0.4, output: 40, source: openai },
  "openai/gpt-6-astra": { input: 10, cached: 1, output: 50, source: openai },
  "anthropic/claude-opus-5-5": { input: 4, cached: 0.2, output: 20, cacheWrite: 5, source: claude },
  "google/gemini-4-neon": { input: 3, cached: 0.15, output: 15, source: gemini },
  "google/gemini-4-hydrogen": { input: 1.5, cached: 0.075, output: 7.5, source: gemini },
  "zai/glm-5.3": { input: 1.4, cached: 0.26, output: 4.4, source: glm },
  "zai/glm-5.3-flash": { input: 0.15, cached: 0.03, output: 0.5, source: glm },
  "deepseek/deepseek-flash": { input: 0.3, cached: 0.006, output: 1.2, source: deepseek },
};

function priceFor(connectionId: string, modelId: string): Rates | undefined {
  const provider = connectionId.split(":")[0];
  const model = provider === "google"
    ? modelId.replace(/-(?:low|medium|high|xhigh)$/, "")
    : provider === "deepseek" && ["deepseek-v4.1-flash", "deepseek-v4-flash"].includes(modelId)
      ? "deepseek-flash"
    : modelId;
  return prices[`${provider}/${model}`];
}

function pricedUsage(rates: Rates, usage: AgentUsage) {
  const { inputTokens, outputTokens, cachedTokens, cacheWriteTokens } = usage;
  if (inputTokens === undefined || outputTokens === undefined || cachedTokens === undefined) return;
  if (rates.cacheWrite !== undefined && cacheWriteTokens === undefined) return;
  const input = inputTokens - cachedTokens - (cacheWriteTokens ?? 0);
  if (input < 0 || ((cacheWriteTokens ?? 0) > 0 && rates.cacheWrite === undefined)) return;
  return (input * rates.input + cachedTokens * rates.cached +
    (cacheWriteTokens ?? 0) * (rates.cacheWrite ?? 0) + outputTokens * rates.output) / 1_000_000;
}

export function sessionCost(events: EventEnvelope[]) {
  const attempts = new Set<string>();
  const recorded = new Set<string>();
  const models = new Map<string, {
    connectionId: string; modelId: string; calls: number; pricedCalls: number;
    usd: number; inputTokens: number; cachedTokens: number; outputTokens: number; source?: string;
  }>();
  for (const event of events) {
    if (event.type === "invocation.started") attempts.add(event.payload.attemptId);
    if (event.type !== "invocation.finished" || recorded.has(event.payload.attemptId)) continue;
    const { attemptId, connectionId, modelId, usage } = event.payload;
    recorded.add(attemptId);
    attempts.add(attemptId);
    const key = JSON.stringify([connectionId, modelId]);
    const row = models.get(key) ?? {
      connectionId, modelId, calls: 0, pricedCalls: 0, usd: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0,
    };
    row.calls++;
    const rates = priceFor(connectionId, modelId);
    const estimate = rates && usage && pricedUsage(rates, usage);
    if (estimate !== undefined) {
      row.usd += estimate;
      row.pricedCalls++;
      row.inputTokens += usage?.inputTokens ?? 0;
      row.cachedTokens += usage?.cachedTokens ?? 0;
      row.outputTokens += usage?.outputTokens ?? 0;
      row.source = rates?.source;
    }
    models.set(key, row);
  }
  const rows = [...models.values()];
  const pricedCalls = rows.reduce((total, row) => total + row.pricedCalls, 0);
  return {
    calls: attempts.size,
    pricedCalls,
    inFlight: attempts.size - recorded.size,
    usd: pricedCalls ? rows.reduce((total, row) => total + row.usd, 0) : null,
    rows: rows.map((row) => ({ ...row, usd: row.pricedCalls ? row.usd : null })),
  };
}
