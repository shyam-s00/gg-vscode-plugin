import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigManager } from './config/config';
import { RunCommands } from './commands';
import { GgHttpCodeLensProvider, GgYamlCodeLensProvider } from './providers/codeLens';
import { GgYamlDefinitionProvider } from './providers/definitionProvider';
import { ScaffoldCommands } from './scaffolding/scaffolding';
import { initSnapDetailPanel } from './snap/snapDetailPanel';
import { SnapBrowser } from './snap/snapTreeProvider';
import { Installer } from './installer/installer';
import { supportsV15 } from './installer/version';
import { inspectWorkspaceAiStatus, syncManagedMcpBinaryPaths } from './ai/aiConfig';
import { AiConfigurator } from './ai/aiConfigurator';
import { GgMcpServerProvider, registerGgMcpServerProvider } from './ai/mcpServerProvider';
import { DaemonRunController } from './mcp/daemonRunController';
import { GgMcpDaemonService, type DaemonStartOptions } from './mcp/daemonService';
import { scanWorkspaceHttpHosts } from './mcp/httpHosts';
import { RatePrompter } from './run/ratePrompt';
import { GgRunner } from './run/runner';
import { RunPanel } from './run/panel/panel';
import { StatusBarManager } from './ui/statusBar';

// This method is called when the extension activates
// (on .http file open or workspace containing .http files).
export function activate(context: vscode.ExtensionContext) {
	console.log('Gopher Glide extension activated (triggered by .http file or workspace).');

	// 1. Boot config manager — registers gg.selectBinaryPath & gg.checkForUpdates commands.
	const configMgr = ConfigManager.create(context);

	// 2. Boot status bar — shows a spinner immediately, updates after install resolves.
	const statusBar = new StatusBarManager(configMgr);
	context.subscriptions.push(statusBar);

	// 3. Boot installer — plugs real logic into the checkForUpdates command stub.
	const installer = new Installer(context, configMgr);
	context.subscriptions.push(installer);

	// 3b. Boot the headless runner, shared MCP daemon supervisor (lazy), and register gg.run / gg.runConfig.
	//     runner.dispose() stops any direct gg process; daemonService.dispose() closes daemon stdin on deactivation.
	const runner = new GgRunner();
	context.subscriptions.push(runner);
	const daemonService = new GgMcpDaemonService();
	context.subscriptions.push(daemonService);
	const daemonOutput = vscode.window.createOutputChannel('Gopher Glide Daemon');
	context.subscriptions.push(daemonOutput, {
		dispose: daemonService.onLog((line) => daemonOutput.appendLine(line)),
	});
	const daemonController = new DaemonRunController(runner, daemonService);
	context.subscriptions.push(daemonController);

	const resolveWorkspaceRoot = (targetPath?: string): string | undefined => {
		if (targetPath) {
			const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(targetPath));
			if (folder) {
				return folder.uri.fsPath;
			}
			return path.dirname(targetPath);
		}
		const activeFile = vscode.window.activeTextEditor?.document.uri;
		if (activeFile?.scheme === 'file') {
			const folder = vscode.workspace.getWorkspaceFolder(activeFile);
			if (folder) {
				return folder.uri.fsPath;
			}
		}
		return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	};

	const resolveDaemonOptions = async (binPath: string, targetPath?: string): Promise<DaemonStartOptions | undefined> => {
		const workspaceRoot = resolveWorkspaceRoot(targetPath);
		if (!workspaceRoot) {
			return undefined;
		}
		const cfg = configMgr.config;
		const allowHosts = cfg.daemon.allowHosts.length > 0
			? cfg.daemon.allowHosts
			: await scanWorkspaceHttpHosts(workspaceRoot);
		return {
			binaryPath: binPath,
			workspaceRoot,
			snapshotsDir: cfg.snapshotsDir || undefined,
			maxRps: cfg.daemon.maxRps,
			maxDuration: cfg.daemon.maxDuration,
			maxSessions: cfg.daemon.maxSessions,
			allowHosts,
		};
	};

	const runCommands = new RunCommands(context, configMgr, installer, runner, daemonController, resolveDaemonOptions);
	context.subscriptions.push(runCommands);

	// 3b-i. Native Copilot MCP Server Definition Provider (guarded for VS Code forks)
	//       and `gg.configureAiAgents` onboarding flow.
	const mcpProvider = new GgMcpServerProvider({
		daemon: daemonService,
		getBinaryPath: () => configMgr.effectiveBinaryPath,
		getVersion: (bin) => installer.getInstalledGgVersion(bin),
		resolveDaemonOptions: (bin) => resolveDaemonOptions(bin),
	});
	context.subscriptions.push(mcpProvider);
	const mcpReg = registerGgMcpServerProvider(mcpProvider);
	context.subscriptions.push(mcpReg.disposable);

	const aiConfigurator = new AiConfigurator({
		context,
		configMgr,
		installer,
		daemonService,
		resolveWorkspaceRoot: () => resolveWorkspaceRoot(),
		resolveDaemonOptions: (bin) => resolveDaemonOptions(bin),
		mcpProviderRegistered: mcpReg.registered,
	});
	context.subscriptions.push(aiConfigurator);

	// Sync managed binary paths in `.vscode/mcp.json` / `.mcp.json` and refresh Copilot MCP definitions on install.
	context.subscriptions.push(
		installer.onDidInstallBinary((newBin) => {
			for (const folder of vscode.workspace.workspaceFolders ?? []) {
				syncManagedMcpBinaryPaths(folder.uri.fsPath, newBin);
			}
			mcpProvider.notifyChanged();
		}),
	);

	// 3b-ii. Rate-prompt tracker — fires once after 3 clean gg runs.
	context.subscriptions.push(new RatePrompter(context, runner));

	// 3c. Boot the run dashboard — subscribes to `daemonController` (direct + shared daemon runs).
	const runPanel = new RunPanel(daemonController, context.extensionUri, {
		resolveVersion: (bin) => installer.getInstalledGgVersion(bin),
		resolveUpgradeAction: (bin) => installer.getUpgradeAction(bin),
	});
	context.subscriptions.push(runPanel);
	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(RunPanel.VIEW_ID, runPanel, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
	);

	context.subscriptions.push({
		dispose: daemonController.onAgentRunQueued(() => {
			void vscode.window.showInformationMessage(
				'Gopher Glide: An AI agent started a load test — it will appear in the Run panel when your current run finishes.',
			);
		}),
	});

	// 3d. Register CodeLens providers for .http/.rest files and *.gg.yaml configs.
	//     Pattern-based selectors, not `language: 'http'` — that language id is
	//     only registered if some other extension happens to claim it.
	const httpCodeLens = new GgHttpCodeLensProvider();
	context.subscriptions.push(httpCodeLens);
	context.subscriptions.push(
		vscode.languages.registerCodeLensProvider({ pattern: '**/*.{http,rest}' }, httpCodeLens),
	);

	const yamlCodeLens = new GgYamlCodeLensProvider();
	context.subscriptions.push(yamlCodeLens);
	context.subscriptions.push(
		vscode.languages.registerCodeLensProvider({ pattern: '**/*.gg.yaml' }, yamlCodeLens),
	);

	// .gg.yaml language support & scaffolding
	const definitionProvider = new GgYamlDefinitionProvider();
	context.subscriptions.push(definitionProvider);
	context.subscriptions.push(
		vscode.languages.registerDefinitionProvider({ pattern: '**/*.gg.yaml' }, definitionProvider),
	);

	context.subscriptions.push(new ScaffoldCommands());

	// Snapshot browser — Snaps section in the Gopher Glide panel.
	initSnapDetailPanel(context);
	const snapBrowser = new SnapBrowser(configMgr, installer);
	context.subscriptions.push(snapBrowser);
	context.subscriptions.push({
		dispose: daemonController.onDaemonSnapEvent(() => {
			void snapBrowser.refresh();
		}),
	});

	// 4. Ensure the binary is present / up-to-date, then refresh the status bar.
	//    Fire-and-forget so activation is never blocked.
	const maybeStartDaemonOnOpen = async () => {
		const workspaceRoot = resolveWorkspaceRoot();
		if (!workspaceRoot) {
			return;
		}
		const aiStatus = inspectWorkspaceAiStatus(workspaceRoot);
		const hasAttachConfig = aiStatus.vscodeMcp.usesAttach || aiStatus.rootMcp.usesAttach;
		if (!configMgr.config.daemon.startOnOpen && !hasAttachConfig) {
			return;
		}
		const binPath = configMgr.effectiveBinaryPath;
		const version = await installer.getInstalledGgVersion(binPath);
		if (!supportsV15(version)) {
			return;
		}
		const opts = await resolveDaemonOptions(binPath);
		if (opts) {
			await daemonService.ensureStarted(opts);
		}
	};

	const runInstallCycle = () => {
		statusBar.setLoading();
		installer
			.ensureInstalled()
			.then(() => statusBar.refresh())
			.then(() => maybeStartDaemonOnOpen())
			.then(() => aiConfigurator.maybePromptOnboarding())
			.catch((err: unknown) => {
				console.error('[Gopher Glide] ensureInstalled error:', err);
				void statusBar.refresh(); // still try to show real state
			});
	};

	// Start the shared daemon immediately (without waiting on GitHub update checks)
	// when `gg.daemon.startOnOpen` is enabled or `--attach` is configured, so the
	// daemon is listening before Claude Code / Cursor spawns `gg mcp --attach`.
	void maybeStartDaemonOnOpen().catch((err: unknown) => {
		console.warn('[Gopher Glide] early daemon start skipped:', err);
	});

	runInstallCycle();

	// 5. Re-run the cycle when settings that affect binary resolution change,
	//    and restart an idle daemon when snapshotsDir or daemon settings change.
	context.subscriptions.push(
		configMgr.onDidChangeConfig(({ changedKeys }) => {
			if (
				changedKeys.includes('binaryPath') ||
				changedKeys.includes('installationMode')
			) {
				runInstallCycle();
				mcpProvider.notifyChanged();
			}
			if (changedKeys.includes('snapshotsDir') || changedKeys.includes('daemon')) {
				void daemonService.restartIfIdle().catch((err: unknown) => {
					console.warn('[Gopher Glide] daemon restartIfIdle failed:', err);
				});
			}
		}),
	);

}

// This method is called when the extension is deactivated.
export function deactivate() {}
