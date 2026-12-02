// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

/** How much of a terminal's latest output is kept for browsers that were away. */
export const REPLAY_BYTES = 1024 * 1024;

/**
 * The latest output of a terminal, as the daemon sent it. A browser that kept the terminal as it
 * was at some offset (its page was in the background, its connection dropped) is sent the bytes
 * from there on instead of a snapshot of the whole terminal, which costs the daemon tens of
 * milliseconds in which no terminal's keys are echoed, and the network megabytes (DESIGN.md §3.5).
 */
export class Replay {
  private chunks: Uint8Array[] = [];
  private kept = 0;
  /** The offset of the first byte kept. */
  start: number;
  /** The offset after the last byte kept: where the next output continues. */
  end: number;

  constructor(
    offset: number,
    private readonly limit = REPLAY_BYTES,
  ) {
    this.start = offset;
    this.end = offset;
  }

  /** Takes output that starts at `offset`. Output that does not continue the last starts over. */
  push(offset: number, data: Uint8Array): void {
    if (offset !== this.end) {
      this.chunks = [];
      this.kept = 0;
      this.start = offset;
      this.end = offset;
    }
    if (data.length === 0) return;
    // A copy: the frame it came in is the reader's to reuse.
    this.chunks.push(data.slice());
    this.kept += data.length;
    this.end += data.length;
    while (this.chunks.length > 1 && this.kept - this.chunks[0]!.length >= this.limit) {
      const dropped = this.chunks.shift()!;
      this.kept -= dropped.length;
      this.start += dropped.length;
    }
  }

  /** The output from `from` on; null if that is no longer, or not yet, kept. */
  since(from: number): Uint8Array | null {
    if (!Number.isSafeInteger(from) || from < this.start || from > this.end) return null;
    const out = new Uint8Array(this.end - from);
    let at = this.start;
    let written = 0;
    for (const chunk of this.chunks) {
      const next = at + chunk.length;
      if (next > from) {
        const part = at >= from ? chunk : chunk.subarray(from - at);
        out.set(part, written);
        written += part.length;
      }
      at = next;
    }
    return out;
  }
}
