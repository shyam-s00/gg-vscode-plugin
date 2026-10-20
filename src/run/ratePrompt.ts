import * as vscode from 'vscode';

import type { GgRunner, RunExitInfo } from './runner';

const SUCCESSFUL_RUN_COUNT_KEY = 'gg.successfulRunCount';
const RATE_PROMPTED_KEY = 'gg.ratePromptShown';
const RUNS_BEFORE_PROMPT = 3;

const MARKETPLACE_REVIEW_URL =
  'https://marketplace.visualstudio.com/items?itemName=gopherglide.gg-plugin&ssr=false#review-details';

/**
 * A run counts when it was allowed to finish: a clean exit (code 0, no signal)
 * that the user did not cut short. A stopped run exits 0 as well — that is how
 * a clean stop works — but it is an abort, not a completed run.
 */
export function isSuccessfulRun(info: Pick<RunExitInfo, 'code' | 'signal' | 'stopRequested'>): boolean {
  return info.code === 0 && info.signal === null && !info.stopRequested;
}

/**
 * Tracks successful headless runs (see {@link isSuccessfulRun}) in `globalState`
 * and shows a one-time "rate the extension" toast after the third.
 *
 * "Successful run" does NOT mean all HTTP requests passed — it just means the
 * user exercised the extension's core feature through to completion rather
 * than stopping mid-run.
 */
export class RatePrompter implements vscode.Disposable {
  private readonly _unsubscribe: () => void;

  constructor(
    private readonly context: vscode.ExtensionContext,
    runner: GgRunner,
  ) {
    this._unsubscribe = runner.onExit((info) => {
      if (isSuccessfulRun(info)) {
        void this._onSuccessfulRun();
      }
    });
  }

  dispose(): void {
    this._unsubscribe();
  }

  private async _onSuccessfulRun(): Promise<void> {
    if (this.context.globalState.get<boolean>(RATE_PROMPTED_KEY, false)) {
      return;
    }

    const count = this.context.globalState.get<number>(SUCCESSFUL_RUN_COUNT_KEY, 0) + 1;
    await this.context.globalState.update(SUCCESSFUL_RUN_COUNT_KEY, count);

    if (count < RUNS_BEFORE_PROMPT) {
      return;
    }

    // Mark as shown before awaiting the user's response so a second run
    // completing while the dialog is open can't trigger a second prompt.
    await this.context.globalState.update(RATE_PROMPTED_KEY, true);

    const choice = await vscode.window.showInformationMessage(
      'Enjoying Gopher Glide? A quick review helps others find it. ⭐',
      'Rate on Marketplace',
      'Not Now',
    );

    if (choice === 'Rate on Marketplace') {
      await vscode.env.openExternal(vscode.Uri.parse(MARKETPLACE_REVIEW_URL));
    }
  }
}
