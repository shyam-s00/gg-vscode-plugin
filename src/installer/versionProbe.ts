import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import { GgVersion } from './version';

// ─────────────────────────────────────────────────────────────────────────────
// Reads a gg binary's version via `gg --version`, caching per binary so
// repeated lookups (status bar, run panel, update checks) don't each spawn a
// process. Kept free of `vscode` so it is directly unit-testable.
// ─────────────────────────────────────────────────────────────────────────────

/** Runs `bin args…` and resolves with trimmed stdout; rejects on failure/timeout. */
export function execBinary(bin: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    childProcess.execFile(bin, args, { timeout: 8_000 }, (err, stdout) =>
      err ? reject(err) : resolve(stdout.trim()),
    ),
  );
}

export interface FileStamp {
  mtimeMs: number;
  size: number;
}

export interface VersionProbeDeps {
  exec: (bin: string, args: string[]) => Promise<string>;
  /** Resolves a binary name or path to its on-disk stamp, or `undefined` if it can't be found. */
  stamp: (binPath: string) => Promise<FileStamp | undefined>;
}

/**
 * Finds the file a command would run: absolute/relative paths are used as-is;
 * a bare name (e.g. `gg`) is searched on `PATH` (with `PATHEXT` on Windows).
 */
export async function resolveBinaryFile(
  binPath: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const isFile = async (p: string): Promise<boolean> => {
    try {
      return (await fs.promises.stat(p)).isFile();
    } catch {
      return false;
    }
  };

  if (binPath.includes('/') || binPath.includes('\\') || path.isAbsolute(binPath)) {
    return (await isFile(binPath)) ? binPath : undefined;
  }

  const delimiter = platform === 'win32' ? ';' : ':';
  const exts = platform === 'win32'
    ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean)]
    : [''];
  const pathVar = env.PATH ?? env.Path ?? '';
  for (const dir of pathVar.split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = path.join(dir, binPath + ext);
      if (await isFile(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

async function defaultStamp(binPath: string): Promise<FileStamp | undefined> {
  const file = await resolveBinaryFile(binPath);
  if (!file) {
    return undefined;
  }
  try {
    const st = await fs.promises.stat(file);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return undefined;
  }
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  version: GgVersion | undefined;
}

export class GgVersionProbe {
  private readonly _cache = new Map<string, CacheEntry>();
  private readonly _inFlight = new Map<string, Promise<GgVersion | undefined>>();
  private readonly _deps: VersionProbeDeps;

  constructor(deps: Partial<VersionProbeDeps> = {}) {
    this._deps = { exec: deps.exec ?? execBinary, stamp: deps.stamp ?? defaultStamp };
  }

  /**
   * The version of the binary at `binPath` (a path, or a bare name resolved
   * via PATH), or `undefined` if it can't be run or its output isn't a
   * recognisable version. Never throws.
   *
   * Cached per path while the file's mtime and size are unchanged — replacing
   * the binary (an update, a different build) invalidates it automatically.
   * Failures are not cached, so a fixed install is picked up on the next call.
   */
  async get(binPath: string): Promise<GgVersion | undefined> {
    const stamp = await this._deps.stamp(binPath).catch(() => undefined);
    if (!stamp) {
      // Not found on disk/PATH: nothing stable to key a cache on, and the
      // exec below is expected to fail fast. Still let it try (exotic launchers).
      return this._probe(binPath, undefined);
    }

    const key = `${binPath}\u0000${stamp.mtimeMs}\u0000${stamp.size}`;
    const hit = this._cache.get(binPath);
    if (hit && hit.mtimeMs === stamp.mtimeMs && hit.size === stamp.size) {
      return hit.version;
    }

    const pending = this._inFlight.get(key);
    if (pending) {
      return pending;
    }
    const run = this._probe(binPath, stamp).finally(() => this._inFlight.delete(key));
    this._inFlight.set(key, run);
    return run;
  }

  /** Drops cached entries (all, or one path). Mostly useful for tests. */
  clear(binPath?: string): void {
    if (binPath === undefined) {
      this._cache.clear();
    } else {
      this._cache.delete(binPath);
    }
  }

  private async _probe(binPath: string, stamp: FileStamp | undefined): Promise<GgVersion | undefined> {
    let output: string;
    try {
      output = await this._deps.exec(binPath, ['--version']);
    } catch {
      return undefined;
    }
    const version = GgVersion.parse(output);
    if (stamp) {
      this._cache.set(binPath, { mtimeMs: stamp.mtimeMs, size: stamp.size, version });
    }
    return version;
  }
}
