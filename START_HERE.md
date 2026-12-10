# Develop Ralph locally

For the published package, start with the [README](README.md), [한국어 README](README.ko.md), or [setup guide](docs/getting-started.md). The [0.4.3 release notes](docs/releases/0.4.3.md) describe what ships today.

## Build and try this checkout

Use Node.js 22 or later. Build the runtime and dashboard from the Ralph checkout.

```bash
npm ci
npm run build
```

In a separate clean Git project, run the built CLI. Replace the path with your checkout.

```bash
node /path/to/Ralph/dist/cli.js init
node /path/to/Ralph/dist/cli.js auth setup
node /path/to/Ralph/dist/cli.js run "Explain what this project does. Keep it read-only."
node /path/to/Ralph/dist/cli.js dashboard --open
```

Consumer state stays under the path returned by `git rev-parse --git-path ralph`. Host integrations use the same CLI and require exact-plan approval for changes.

## Verify a change

| Command | What it checks |
| --- | --- |
| `npm test` | Unit, integration, and runtime behavior, including Git worktrees and simulated providers |
| `npm run test:e2e` | How Chromium interacts with the packaged dashboard |
| `npm run smoke` | A tarball install and CLI execution in a temporary Git project |
| `npm run docs:check` and `npm run docs:build` | Documentation links, README parity, and the VitePress build |

[Benchmarks](docs/reliability/benchmarks.md) · [Test coverage](docs/project/test-coverage.md) · [Release workflow](docs/RELEASING.md)

## Find the code

`src/graph` compiles the dependency graph, `src/runtime` owns execution, and `src/storage` persists evidence. `src/gateway` routes calls, `src/loop` implements worker iterations, `src/workspace` manages Git, and `ui/src` builds the local dashboard. The archived Bash runtime lives under `legacy`.
