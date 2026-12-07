import { defineConfig } from "vitepress";

export default defineConfig({
  title: "Ralph",
  description: "Quality-first, evidence-driven multi-agent orchestration",
  cleanUrls: true,
  vite: { build: { emptyOutDir: false } },
  themeConfig: {
    nav: [
      { text: "Guide", link: "/getting-started" },
      { text: "Dashboard", link: "/dashboard/" },
      { text: "Reference", link: "/reference/cli" },
      { text: "Roadmap", link: "/project/roadmap" },
    ],
    sidebar: [
      {
        text: "Getting started",
        items: [
          { text: "Install and first run", link: "/getting-started" },
          { text: "Adoption", link: "/ADOPTION" },
          { text: "Ralph Dashboard", link: "/dashboard/" },
        ],
      },
      {
        text: "Concepts",
        items: [
          { text: "Quality-first routing", link: "/concepts/quality-routing" },
          { text: "Architecture", link: "/architecture/" },
          { text: "Providers", link: "/providers/" },
        ],
      },
      {
        text: "Reliability",
        items: [
          { text: "Verification gates", link: "/reliability/verification" },
          { text: "Benchmarks", link: "/reliability/benchmarks" },
          { text: "Coverage baseline", link: "/reliability/COVERAGE_BASELINE" },
        ],
      },
      {
        text: "Release history and migration",
        items: [
          { text: "v0.2 to v0.3", link: "/migration/v0.3" },
          { text: "Ralph 0.4.2", link: "/releases/0.4.2" },
        ],
      },
      {
        text: "Reference",
        items: [
          { text: "CLI", link: "/reference/cli" },
          { text: "Releasing", link: "/RELEASING" },
        ],
      },
      {
        text: "Project",
        items: [
          { text: "Maturity", link: "/project/maturity" },
          { text: "Roadmap", link: "/project/roadmap" },
        ],
      },
    ],
    socialLinks: [
      { icon: "github", link: "https://github.com/worldclasscitizen/Ralph" },
    ],
    search: { provider: "local" },
  },
});
