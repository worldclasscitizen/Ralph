import type { ProjectConfig, RouteEntry, TaskType, AgentRole } from "../types.js";
import { TASK_TYPES } from "../types.js";
import { RalphError } from "../util.js";

const order = [
  { provider: "openai", mode: "builtin", adapters: ["codex-builtin"], model: /^gpt-6\.2-sol$/, label: "GPT-6.2 Sol" },
  { provider: "anthropic", mode: "builtin", adapters: ["claude-code-builtin"], model: /^claude-opus-5-5(?:-(?:thinking|high|xhigh)(?:-fast)?)?$/, label: "Opus 5.5" },
  { provider: "google", mode: "builtin", adapters: ["antigravity-builtin", "gemini-cli-builtin"], model: /^gemini-4-neon(?:-(?:low|medium|high|xhigh))?$/, label: "Gemini 4 Neon" },
  { provider: "zai", mode: "api", adapters: ["zai-general-api", "zai-coding-plan"], model: /^glm-5\.3$/, label: "GLM 5.3" },
  { provider: "deepseek", mode: "api", adapters: ["deepseek-api"], model: /^deepseek-(?:v4-)?flash$/, label: "DeepSeek Flash" },
] as const;

export function todoBenchmarkRouting(config: ProjectConfig): ProjectConfig {
  const advertised = Object.values(config.routes).flat();
  const routes: RouteEntry[] = [];
  for (const [index, family] of order.entries()) {
    const connection = config.connections.find((item) =>
      item.enabled && item.mode === family.mode &&
      (family.adapters as readonly string[]).includes(item.adapter) &&
      availableModels(item).some((id) => family.model.test(id)),
    );
    if (!connection) continue;
    const modelId = availableModels(connection).find((id) => family.model.test(id))!;
    const prior = advertised.find((r) => r.connectionId === connection.id && r.modelId === modelId);
    routes.push({
      connectionId: connection.id, provider: family.provider, modelId,
      displayName: family.label, reasoningEffort: prior?.reasoningEffort ?? "high",
      score: order.length - index, source: "override",
    });
  }
  if (!routes.length)
    throw new RalphError("No configured Todo benchmark model is available", "model_unavailable", 10);
  const roles: Array<TaskType | AgentRole> = [...TASK_TYPES, "contractPlanner", "worker", "router", "critic", "adjudicator", "metaPrompter"];
  return {
    ...config,
    benchmarkRouting: "todo",
    routes: Object.fromEntries(roles.map((role) => [role, routes])) as ProjectConfig["routes"],
    routePolicies: {},
  };

  function availableModels(connection: ProjectConfig["connections"][number]): string[] {
    return connection.models?.length ? connection.models :
      [...new Set(advertised.filter((route) => route.connectionId === connection.id).map((route) => route.modelId))];
  }
}

export function todoCrossReviewRoutes(
  config: ProjectConfig,
  implemented: ReadonlyArray<Pick<RouteEntry, "connectionId">>,
): RouteEntry[] {
  const candidates = config.routes.critic;
  const selected = new Set(implemented.map((item) => item.connectionId));
  const implementing = candidates.filter((route) => selected.has(route.connectionId));
  if (!implementing.length) return candidates;
  const last = Math.max(...implementing.map((route) => order.findIndex((family) => family.provider === route.provider)));
  const later = candidates.filter((route) => order.findIndex((family) => family.provider === route.provider) > last);
  const sameApi = implementing.filter((route) => route.provider === "zai" || route.provider === "deepseek");
  const review = [...later, ...sameApi];
  if (!review.length)
    throw new RalphError("No independent Todo benchmark reviewer is available after the implementing model", "model_unavailable", 10);
  return review;
}
