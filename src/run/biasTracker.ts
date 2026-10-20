// ─────────────────────────────────────────────────────────────────────────────
// What bias to show while commands are in flight — pure, no I/O.
//
//   displayed = (gg's cumulative bias, from the last ack/heartbeat) + (deltas we
//               have sent that gg has not answered yet)
//
// gg's own value always wins: every ack/heartbeat replaces the base, and a
// delta stops counting the moment its reply (ack or error) arrives. So the
// optimistic part can never drift — however many clicks, errors or slow
// replies there are, the display converges to gg's cumulative.
//
// This relies on gg writing replies and heartbeats to one ordered stream: a
// heartbeat that already includes a delta comes after that delta's ack.
// ─────────────────────────────────────────────────────────────────────────────

export class BiasTracker {
  private _acked = 0;
  private readonly _inFlight = new Map<string, number>();

  /** gg's last reported cumulative bias (0 until it says otherwise). */
  get acked(): number {
    return this._acked;
  }

  /** Bias to show: gg's value plus deltas still awaiting a reply. */
  get displayed(): number {
    let total = this._acked;
    for (const delta of this._inFlight.values()) {
      total += delta;
    }
    return total;
  }

  get inFlightCount(): number {
    return this._inFlight.size;
  }

  /** A bias command with this `delta` was written to gg. */
  sent(id: string, delta: number): void {
    this._inFlight.set(id, delta);
  }

  /** gg's `ack` for a bias command: its cumulative value replaces the base, and that command stops counting. */
  ack(id: string | undefined, cumulative: number): void {
    this._acked = cumulative;
    if (id !== undefined) {
      this._inFlight.delete(id);
    }
  }

  /** A `heartbeat.bias`: replaces the base; commands still awaiting a reply keep counting. */
  heartbeat(cumulative: number): void {
    this._acked = cumulative;
  }

  /** The command was rejected by gg, or never written: it never took effect, so it stops counting. */
  dropped(id: string | undefined): void {
    if (id !== undefined) {
      this._inFlight.delete(id);
    }
  }

  /** The run is over; nothing is in flight any more. */
  clear(): void {
    this._inFlight.clear();
  }
}
