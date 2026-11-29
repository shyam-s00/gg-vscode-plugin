// ─────────────────────────────────────────────────────────────────────────────
// Literal host extraction from workspace `.http` / `.rest` files for
// `gg mcp --allow-host`. Pure + small fs scanner (zero vscode imports).
// ─────────────────────────────────────────────────────────────────────────────

import * as fs from 'fs';
import * as path from 'path';

const HTTP_LINE_RE = /^(?:(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+)?(https?:\/\/\S+)/i;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out', '.vscode-test', '.idea', 'target', 'build']);

export interface ExtractedHttpHosts {
  hosts: string[];
  hasTemplatedHost: boolean;
}

/**
 * Extracts literal `host` / `host:port` targets from `.http` text.
 * If any request URL contains a `{{var}}` template in its authority/host,
 * `hasTemplatedHost` is set to `true` so callers can fall back to unrestricted.
 */
export function extractHostsFromHttpText(text: string): ExtractedHttpHosts {
  const hosts = new Set<string>();
  let hasTemplatedHost = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//') || line.startsWith('@')) {
      continue;
    }
    const match = HTTP_LINE_RE.exec(line);
    if (!match) {
      continue;
    }
    const rawUrl = match[2];
    const schemeEnd = rawUrl.indexOf('://');
    const afterScheme = rawUrl.slice(schemeEnd + 3);
    const authority = afterScheme.split(/[/?#]/, 1)[0];
    if (!authority) {
      continue;
    }
    if (authority.includes('{{') || authority.includes('}}')) {
      hasTemplatedHost = true;
      continue;
    }
    try {
      const parsed = new URL(rawUrl);
      if (parsed.host) {
        hosts.add(parsed.host.toLowerCase());
      }
    } catch {
      // Malformed or templated URL — treat as templated to avoid blocking valid runs.
      hasTemplatedHost = true;
    }
  }

  return { hosts: [...hosts].sort(), hasTemplatedHost };
}

/**
 * Recursively scans `.http` / `.rest` files under `rootDir` for literal target hosts.
 * Returns `[]` (unrestricted) if any file uses templated hosts or no literal hosts are found.
 */
export async function scanWorkspaceHttpHosts(rootDir: string, maxFiles = 100): Promise<string[]> {
  const hosts = new Set<string>();
  let scanned = 0;
  let sawTemplated = false;

  async function walk(dir: string): Promise<void> {
    if (scanned >= maxFiles || sawTemplated) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (scanned >= maxFiles || sawTemplated) {
        return;
      }
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          await walk(path.join(dir, entry.name));
        }
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      if (ext !== '.http' && ext !== '.rest') {
        continue;
      }
      scanned++;
      try {
        const text = await fs.promises.readFile(path.join(dir, entry.name), 'utf-8');
        const res = extractHostsFromHttpText(text);
        if (res.hasTemplatedHost) {
          sawTemplated = true;
          return;
        }
        res.hosts.forEach((h) => hosts.add(h));
      } catch {
        // ignore unreadable file
      }
    }
  }

  await walk(rootDir);
  if (sawTemplated) {
    return [];
  }
  return [...hosts].sort();
}
