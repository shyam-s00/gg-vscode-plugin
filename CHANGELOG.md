# Change Log

## [3.0.0] - 2026-10-19

### Added

- Live control for runs on `gg` v1.3.0 or newer. While a run is going you can steer it from the dashboard:
  - **Director bias** steppers (`-10`, `-5`, `+5`, `+10`, `Reset`) raise or lower the target rate on top of the profile, with a badge showing the bias in effect. Each change is marked on the RPS chart.
  - **Drop Mark** labels a moment of the run (for example `cache-cleared` or `deploy-canary`). Marks appear as labeled lines on the chart and are saved in the snapshot. A mark is stamped when gg receives it, that is, when you confirm its label.
- **Clean Stop** (`gg` v1.3.0 or newer). Stop now asks `gg` to finish the run itself, so a `--snap` snapshot is written even on Windows, where a process signal cannot let `gg` shut down gracefully. If `gg` is stuck, the button becomes **Force Stop**. Older `gg` versions are stopped with a signal as before.
- **Manual changes in snapshots.** Snap View shows an event list (marks and bias changes, with running totals) and four figures: final bias, peak bias, how long bias was active and when it first changed. Snap Diff warns when either snapshot had manual changes, since they can make peak RPS and latency not like for like. Snapshots from older `gg` versions say that this was not recorded.
- On `gg` older than v1.3.0 the dashboard stays read-only and explains why, with the right next step for how `gg` was installed: update the managed copy, install a managed copy next to a `gg` on your PATH, or open Settings when you picked a custom path or use "PATH only" mode.

### Changed

- The product is now called "Gopher Glide" everywhere in the UI.
- Stop shows its progress ("Stopping", "Stopping — finalizing…") and is ignored for a second after the first click, so a double-click cannot cut off a snapshot being written.
- The update check compares versions properly: a local or development build that is the same as or newer than the latest release is no longer offered an "update".
- Runs you stop yourself no longer count towards the one-time "rate the extension" prompt.
- The chart's rate axis grows with the data, so it no longer clips when bias pushes the rate above the profile's highest stage.

### Fixed

- A rejected live-control command (for example an invalid bias) no longer ends the run in the dashboard.
- Starting a new run while the previous one was still shutting down could stop the new run, or show the old run's results in the dashboard.
- Starting a run with a missing `gg` binary and immediately starting another could send a stop signal to the whole extension host process.

## [2.0.0] - 2026-07-27

### Added

- Run `.http` files against built-in or custom `gg` profiles, with RPS/duration overrides and snapshot capture
- Run `.gg.yaml` config files directly
- Live run dashboard (status, RPS chart, stage timeline, latency/error metrics) docked in a bottom panel
- Snapshot browser tree view with view/diff/assert/prune workflows
- `.gg.yaml` schema validation and Ctrl+Click navigation to referenced `.http` files
- Scaffolding commands to generate a `.gg.yaml` config or a new `.http` test file
- Auto-managed `gg` binary with status bar indicator, update checks, and manual path override
- CodeLens, editor title button, and context menu run entry points

### Changed

- Redesigned the snapshot view and diff panels with a new split-pane layout: a resizable, sortable endpoint table on the left and a detail pane on the right with an expandable inferred-schema tree and status-code distribution charts. Added per-column visibility toggles and endpoint search/filtering.
- Reorganized the webview panel codebase internally to separate view markup, styles, and client-side logic from panel logic (no additional user-facing change)