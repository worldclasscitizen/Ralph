import { startDashboard } from "../dist/dashboard.js";
import { startRun } from "../dist/runtime/supervisor.js";
import { dashboardProject } from "../tests/fixtures/dashboard-project.mjs";

const project = await dashboardProject();
try {
  const plan = await project.plan();
  const result = await startRun(plan);
  if (result.status !== "completed") throw new Error(result.message ?? result.status);
  const dashboard = await startDashboard(project.root, {
    port: Number(process.env.RALPH_TEST_PORT ?? 7349),
  });
  process.once("SIGTERM", () => {
    dashboard.server.close(() => void project.remove());
    dashboard.server.closeAllConnections();
  });
  console.log(JSON.stringify({ url: dashboard.url, root: project.root, runId: plan.runId }));
} catch (error) {
  await project.remove();
  throw error;
}
