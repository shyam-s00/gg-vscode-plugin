# Gopher Glide for VS Code

[![Visual Studio Marketplace Version](https://vsmarketplacebadges.dev/version/gopherglide.gg-plugin.svg)](https://marketplace.visualstudio.com/items?itemName=gopherglide.gg-plugin)
[![Visual Studio Marketplace Installs](https://vsmarketplacebadges.dev/installs/gopherglide.gg-plugin.svg)](https://marketplace.visualstudio.com/items?itemName=gopherglide.gg-plugin)
[![Open VSX Version](https://img.shields.io/open-vsx/v/gopherglide/gg-plugin?label=Open%20VSX)](https://open-vsx.org/extension/gopherglide/gg-plugin)
[![CI](https://github.com/shyam-s00/gg-vscode-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/shyam-s00/gg-vscode-plugin/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Gopher Glide (`gg`)** is a modern, zero-scripting API traffic simulation and performance benchmarking CLI built in Go — a lightweight alternative to tools like k6, Gatling, or Locust that runs straight from standard `.http` files. No agents, no servers to stand up, no boilerplate code.

This extension brings `gg`'s traffic-simulation workflow directly into VS Code:

- **One-click runs** — execute a traffic simulation, or scaffold a new run config, straight from any `.http` file or `.gg.yaml` config via CodeLens, the editor title bar, or the right-click menu, with a built-in profile picker (smoke, load, stress, soak, spike, and 16 more) for zero-config runs.
- **Native run dashboard** — a dedicated Gopher Glide panel shows a live stage timeline, RPS chart, error rate, and latency percentiles while a simulation runs — no terminal TUI involved.
- **Live control & built-in Autopilot** — steer a run while it is going: nudge the target rate with bias steppers, pin or release a fixed rate hold (`Hold RPS` / `Release Hold`), drop click-time labeled marks, launch built-in **Autopilot** (**Find Ceiling** & **SLO Guard**), watch live rolling error-mix breakdowns, and stop cleanly so the snapshot is saved. Live control needs `gg` v1.3.0+ and Autopilot / Hold / click-time marks need `gg` v1.5.0+ — see [Live control](#live-control).
- **Native snapshot workflow** — browse, view, and diff `gg`'s semantic JSON snapshots in an interactive split-pane panel (sortable/searchable endpoint table, expandable inferred-schema tree, status-code distribution charts, Autopilot outcome banners, and marks/bias/hold timelines with source attribution), export Markdown/HTML reports or copy PR-ready Markdown (`gg snap report`), run `gg snap assert` to gate regressions, and prune old snapshots by ID, tag, or age — entirely inside the panel, no terminal involved.
- **AI Agents & MCP integration (`gg` v1.5.0+)** — native zero-config GitHub Copilot Agent Mode integration (`McpServerDefinitionProvider`), 1-click **Configure AI Agents…** (`gg.configureAiAgents`) for Copilot custom agents (`.github/agents/gg-*.agent.md`), `.vscode/mcp.json`, `.mcp.json` (`--attach`), and Claude/Cursor skills (`.claude/skills/gg/SKILL.md`), plus live agent-run adoption in the Run panel (`🤖 STARTED BY AI AGENT`) and opt-in **Allow AI Steer** on daemon-routed user runs.
- **Schema-validated config** — JSON Schema completion and validation for `.gg.yaml` files, covering stages, snapshot tuning, and built-in profiles.
- **Zero manual setup** — the extension downloads and manages the `gg` binary for you, with update checks and diagnostics built into Settings → Gopher Glide.

Learn more and read the full docs at [gopherglide.dev](https://gopherglide.dev).

## Features

- **Run `.http` files against a profile** — pick from 21 built-in profiles (flash-sale, soak, chaos, ddos, etc.) or a custom one, with RPS/duration overrides, optional **Autopilot SLO Guard**, and snapshot capture.
- **Built-in Autopilot (`gg` v1.5.0+)** — launch **Autopilot: Find Ceiling…** from the top of the profile picker (or `gg.runFindCeiling`) to automatically ramp RPS until your p99 / error-rate SLO breaches and confirm the sustainable ceiling, or protect any run with **SLO Guard** (at launch or mid-run via **Guard SLO…**).
- **Run `.gg.yaml` config files directly** — the config is the single source of truth, with optional SLO Guard and snapshot capture.
- **Live run dashboard** — status (including final Autopilot outcome), elapsed time, target/actual RPS, error rate, latency percentiles (p50/p95/p99) with rolling 5s window tooltips, a live 1-line **Error Mix** breakdown strip, a responsive RPS chart with `mm:ss` X-axis ticks, and a stage timeline.
- **Live control (`gg` v1.3.0+ / v1.5.0+)** — bias steppers (`-10`, `-5`, `+5`, `+10`, `Reset`), **Hold RPS** / **Release Hold** (`gg` v1.5.0+), click-time **Drop Mark** (`gg` v1.5.0+), mid-run **Guard SLO…** / **Stop Autopilot**, and a clean **Stop** (with **Force Stop** fallback). See [Live control](#live-control).
- **AI Agents & MCP integration (`gg` v1.5.0+)** — zero-config GitHub Copilot Agent Mode via VS Code's `McpServerDefinitionProvider`, 1-click **Configure AI Agents…** for Copilot custom agents, `.vscode/mcp.json`, `.mcp.json` (`--attach`), and Claude/Cursor skills, live agent-run adoption (`🤖 STARTED BY AI AGENT`), and opt-in **Allow AI Steer**. See [AI Agents & MCP](#ai-agents--mcp).
- **Snapshot workflows & report export** — browse captured snapshots in a tree view, view endpoint details, diff two snapshots, export shareable Markdown / HTML reports (`gg.exportSnapReport`) or copy PR-ready Markdown (`gg.copySnapReportMarkdown`), run `gg snap assert` as a CI-style gate, or prune old snapshots.
- **Snapshot view & diff panels** — split-pane layout with a resizable, searchable endpoint table and an expandable inferred-schema tree + status-code distribution charts. Snap View renders Autopilot outcome banners, `Origin: 🤖 Agent` badges, and a full `MARK` / `BIAS` / `HOLD` / `RELEASE` timeline with source attribution (`User`, `⚡ Autopilot`, `🤖 Agent`); Snap Diff warns when either run had manual steering, holds, or Autopilot.
- **`.gg.yaml` language support & scaffolding** — schema-driven autocomplete/validation, Ctrl+Click navigation from `httpFile:`, and commands to scaffold `.gg.yaml` or `.http` test files.
- **Auto-managed `gg` binary** — detects, downloads, and updates the `gg` CLI for you, with a status bar indicator, manual override via `gg.binaryPath`, and automatic MCP binary path syncing on update.

## Requirements

This extension drives the [`gg` CLI](https://github.com/shyam-s00/gopher-glide). By default it downloads and manages the right binary for your platform automatically on first use — no manual install needed. See [gopherglide.dev](https://gopherglide.dev) for CLI documentation and `.http`/`.gg.yaml` file format details.

- **Live control** (bias, marks, clean Stop) requires `gg` **v1.3.0+**.
- **Built-in Autopilot, Rate Hold, click-time marks, live Error Mix, Snapshot report export, and AI Agents / MCP** require `gg` **v1.5.0+**.

Everything else works with older versions; the extension automatically adapts to the installed `gg` binary and offers 1-click upgrade guidance when a feature needs a newer CLI.

## Live control

Once a run starts, the dashboard shows a **Director Bias** bar and a **Drop Mark** button above the chart:

- **Bias steppers** (`-10`, `-5`, `+5`, `+10`) raise or lower the target request rate on top of whatever the profile is doing; the badge shows the total bias in effect and `Reset` returns it to 0. gg applies a change within about a second; the chart and target-RPS card follow at the next heartbeat (every 5 s by default — lower `gg.heartbeatIntervalSeconds` for snappier feedback).
- **Drop Mark** asks for a label (for example `cache-cleared`) and annotates the run. Marks show as labeled lines on the chart (prefixed with `⚡` for Autopilot marks and `🤖` for AI agent marks). On `gg` v1.5.0+, the timestamp is captured when you click **Drop Mark** rather than when you finish typing the label.
- **Rate Hold & Built-in Autopilot (`gg` v1.5.0+)** — pin the target rate with **Hold RPS** / **Release Hold** (drawn as `📌` ticks on the chart), start **Guard SLO…** mid-run or from the run picker, or launch **Autopilot: Find Ceiling…** from the profile picker or `gg.runFindCeiling`. Stopping Autopilot preserves the active rate hold until you release it. A live 1-line error-mix strip below the metric cards shows rolling 4xx/5xx/transport/extract counts and top failing endpoints.
- **Stop** asks `gg` to finish the run itself, so a snapshot started with `--snap` is saved with all your bias changes and marks — on every platform, including Windows. While `gg` wraps up, the button reads *Stopping…* and then becomes **Force Stop**, which kills `gg` immediately (a snapshot being written is lost).
- Bias changes and marks are stored in the snapshot. **View Snapshot** lists them under *Manual changes*, and **Diff Snapshots** warns when either run had any, because manual bias changes the load and can make peak RPS and latency not like for like.

### With an older `gg`

If the `gg` in use is older than v1.3.0, the controls are not shown; a notice says *Live Control needs Gopher Glide v1.3.0+ (installed: vX)* and offers the fitting next step:

| How `gg` was installed | What the notice offers |
|---|---|
| Downloaded by the extension | **Update gg** (available once the run ends) |
| Found on `$PATH` or via `GG_PATH` | **Install managed gg** — a copy managed by the extension, which takes priority; your own `gg` is left untouched |
| Picked with *Select Binary Path*, or `gg.installationMode` is `pathOnly` | **Open Settings** — the extension never replaces a binary you chose, so update that `gg` yourself |

The run itself is unaffected: it runs, charts and saves snapshots as before, and **Stop** ends it with a signal (`gg` still writes the snapshot on macOS and Linux).

## AI Agents & MCP

With `gg` v1.5.0+, the extension supervises a shared per-workspace `gg mcp` daemon so AI agents and the VS Code Run panel stay in sync:

- **GitHub Copilot Agent Mode (zero-config):** registered natively via VS Code's `McpServerDefinitionProvider` (`gopherglide.gg`) — Copilot discovers `gg`'s MCP tools automatically with no workspace config edits. Use **Gopher Glide: Configure AI Agents…** (`$(sparkle)` in the Run panel title bar) to also install `.github/agents/gg-{journey,pilot,triage}.agent.md`.
- **Claude Code, Cursor & Windsurf:** run **Gopher Glide: Configure AI Agents…** to write `.mcp.json` (using `["mcp", "--attach"]`) and `.claude/skills/gg/SKILL.md`, preview changes with `--print`, or repair existing `--attach` entries. When `.mcp.json` or `.vscode/mcp.json` uses `--attach`, the extension automatically starts the shared daemon on workspace open.
- **Live adoption & safety:** runs started by an AI agent stream straight into the Run panel with a **`🤖 STARTED BY AI AGENT`** badge (or queue safely if you already have a user run live). Enable `gg.daemon.routeUserRuns` to route your own runs through the shared daemon and opt in per run with **Allow AI Steer**. Diagnostics are logged to **Output → Gopher Glide Daemon**.

## Extension Settings

| Setting | Type | Default | Description |
|---|---|---|---|
| `gg.binaryPath` | string | `""` | Absolute path to the `gg` binary. Leave empty to use the auto-managed binary (or `$PATH`). |
| `gg.autoUpdateCheck` | boolean | `true` | Automatically check for a newer `gg` CLI version on activation. |
| `gg.installationMode` | string | `"auto"` | `auto` downloads/updates automatically, `manual` prompts first, `pathOnly` never downloads. |
| `gg.defaultProfile` | string | `""` | Profile to pre-select in the Quick Pick (e.g. `flash-sale`). Leave empty to always prompt. |
| `gg.snapshotsDir` | string | `""` | Override directory for snapshot storage (`--snap-dir`). Leave empty for `gg`'s platform default. |
| `gg.heartbeatIntervalSeconds` | number | `0` | Heartbeat cadence for headless runs (`--heartbeat-interval`). `0` uses `gg`'s own default (5s). |
| `gg.daemon.routeUserRuns` | boolean | `false` | Route editor-initiated runs through the shared `gg mcp` daemon (`gg` v1.5.0+) instead of direct stdin mode. |
| `gg.daemon.startOnOpen` | boolean | `false` | Start the shared `gg mcp` daemon automatically when opening a workspace (`gg` v1.5.0+). |
| `gg.daemon.maxRps` | number | `1000` | Maximum RPS allowed for daemon-supervised runs (`--max-rps`). |
| `gg.daemon.maxDuration` | string | `"10m"` | Maximum duration allowed for daemon-supervised runs (`--max-duration`). |
| `gg.daemon.maxSessions` | number | `2` | Maximum concurrent AI agent sessions (`--max-sessions`). |
| `gg.daemon.allowHosts` | string[] | `[]` | Restrict daemon targets (`--allow-host`). When empty, literal hosts are auto-scanned from workspace `.http` files. |

## Commands

| Command | Title |
|---|---|
| `gg.run` | Run |
| `gg.runFindCeiling` | Autopilot: Find Ceiling… |
| `gg.runConfig` | Run (Config) |
| `gg.copyCommand` | Copy Command |
| `gg.generateConfig` | Generate Config |
| `gg.newHttpTest` | New HTTP Test File |
| `gg.refreshSnaps` | Refresh Snapshots |
| `gg.viewSnap` | View Snapshot |
| `gg.exportSnapReport` | Export Report (MD / HTML)… |
| `gg.copySnapReportMarkdown` | Copy PR Markdown |
| `gg.diffSnaps` | Diff Snapshots |
| `gg.assertSnaps` | Assert Snapshots |
| `gg.pruneSnaps` | Prune Snapshots |
| `gg.configureAiAgents` | Configure AI Agents… |
| `gg.selectBinaryPath` | Select Binary Path |
| `gg.checkForUpdates` | Check for Updates / Install |
| `gg.openSettings` | Open Settings |

All commands are grouped under the `gg` category in the Command Palette.

## Known Issues

- On `gg` v1.3.x–v1.4.x, a mark is timed when `gg` receives it, so typing time is included (fixed on `gg` v1.5.0+ with click-time marks).
- On Windows, only a `gg` v1.3.0+ run can be stopped without losing its snapshot; older versions are killed outright by Stop.

Please [open an issue](https://github.com/shyam-s00/gg-vscode-plugin/issues) if you run into another.

## Release Notes

See [CHANGELOG.md](CHANGELOG.md) for the full version history.

## License

[MIT](LICENSE)
