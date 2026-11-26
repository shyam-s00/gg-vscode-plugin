// ─────────────────────────────────────────────────────────────────────────────
// gg version parsing/comparison — pure (no vscode/child_process), unit-testable.
//
// The version is for display and upgrade eligibility only. Whether live
// control is available is decided by the `started` handshake, never by this.
// ─────────────────────────────────────────────────────────────────────────────

/** `Version:` line of `gg --version`, e.g. "  Version:    v1.2.9-dev" (release builds omit the `v`). */
const VERSION_LINE = /^\s*Version:\s*v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/im;

/** Any bare semver, e.g. "v1.3.0", "1.3.0", "gg 1.3.0-rc1". Not preceded by a digit/dot so dates and longer dotted runs don't match. */
const ANY_SEMVER = /(?<![\d.])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/;

export class GgVersion {
  /** First version of gg that speaks the Live Control Protocol. */
  static readonly MIN_CONTROL_VERSION = new GgVersion(1, 3, 0, undefined, 'v1.3.0');
  /** First version of gg with built-in Autopilot, Rate Hold, click-time marks, and MCP daemon. */
  static readonly MIN_V15_VERSION = new GgVersion(1, 5, 0, undefined, 'v1.5.0');

  constructor(
    public readonly major: number,
    public readonly minor: number,
    public readonly patch: number,
    /** Suffix after `-` (e.g. "dev", "rc1"); kept for display only. */
    public readonly prerelease: string | undefined,
    public readonly raw: string,
  ) {}

  /**
   * Parses "1.3.0", "v1.3.0", "v1.3.0-dev", a GitHub tag, or gg's multi-line
   * `--version` output. Returns `undefined` for empty/unrecognised input;
   * never throws.
   */
  static parse(raw?: string): GgVersion | undefined {
    if (!raw?.trim()) {
      return undefined;
    }
    const match = VERSION_LINE.exec(raw) ?? ANY_SEMVER.exec(raw);
    if (!match) {
      return undefined;
    }

    const [, maj, min, pat, pre] = match;
    const major = Number(maj);
    const minor = Number(min);
    const patch = Number(pat);
    if (![major, minor, patch].every(Number.isSafeInteger)) {
      return undefined;
    }
    return new GgVersion(major, minor, patch, pre || undefined, raw.trim());
  }

  /**
   * Compares major.minor.patch only. A prerelease of X counts as X (not
   * "before X"): gg's own dev builds are `v1.3.0-dev` and already have LCP.
   */
  compare(other: GgVersion): -1 | 0 | 1 {
    const a = [this.major, this.minor, this.patch];
    const b = [other.major, other.minor, other.patch];
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) {
        return a[i] > b[i] ? 1 : -1;
      }
    }
    return 0;
  }

  isAtLeast(min: GgVersion): boolean {
    return this.compare(min) >= 0;
  }

  /** Normalised display form, always with a `v` prefix, e.g. "v1.3.0-dev". */
  toString(): string {
    const core = `v${this.major}.${this.minor}.${this.patch}`;
    return this.prerelease ? `${core}-${this.prerelease}` : core;
  }
}

/**
 * True when `latest` is strictly newer than `installed` (core version only).
 * A local build that is equal to or newer than the latest release — including
 * a `-dev` build of it — never counts as outdated, so it is never nagged to "update".
 */
export function isUpdateAvailable(installed: GgVersion, latest: GgVersion): boolean {
  return installed.compare(latest) < 0;
}

/** True when `version` is `v1.5.0` or newer (display/UI gating only; live controls still gate on `started.capabilities`). */
export function supportsV15(version: GgVersion | undefined): boolean {
  return version?.isAtLeast(GgVersion.MIN_V15_VERSION) ?? false;
}
