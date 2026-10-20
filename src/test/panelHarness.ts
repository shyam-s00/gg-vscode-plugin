import * as vscode from 'vscode';

import { RunPanel, RunPanelOptions, RunPanelState } from '../run/panel/panel';
import { GgRunner } from '../run/runner';

/**
 * A RunPanel with a fake resolved view, so reveal/post calls stay in-process
 * (no real `gg.runView.focus` command) and every posted state can be inspected.
 */
export function createPanelWithFakeView(runner: GgRunner, options: RunPanelOptions = {}) {
  const posted: RunPanelState[] = [];
  const listeners: Array<(msg: unknown) => unknown> = [];
  const noop = { dispose: () => undefined };
  const view = {
    webview: {
      options: {},
      html: '',
      cspSource: 'test',
      asWebviewUri: (u: vscode.Uri) => u,
      onDidReceiveMessage: (fn: (msg: unknown) => unknown) => { listeners.push(fn); return noop; },
      postMessage: (m: { type: string; state: RunPanelState }) => { posted.push(m.state); return Promise.resolve(true); },
    },
    onDidDispose: () => noop,
    show: () => undefined,
  } as unknown as vscode.WebviewView;

  const extensionUri = vscode.Uri.file(require('path').join(__dirname, '..', '..'));
  const panel = new RunPanel(runner, extensionUri, options);
  panel.resolveWebviewView(view);
  /** Delivers a message the way the webview would. */
  const sendFromWebview = async (msg: unknown): Promise<void> => {
    for (const fn of listeners) { await fn(msg); }
  };
  return { panel, posted, sendFromWebview };
}
