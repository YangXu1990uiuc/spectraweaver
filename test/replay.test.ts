// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

import { expect, test } from "bun:test";
import { Replay } from "../src/server/replay.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array | null) => (data === null ? null : new TextDecoder().decode(data));

test("a replay gives the output from an offset on, and nothing it no longer has", () => {
  const replay = new Replay(100, 10);
  expect(text(replay.since(100))).toBe("");
  expect(replay.since(99)).toBeNull();
  expect(replay.since(101)).toBeNull();

  replay.push(100, bytes("abcd"));
  replay.push(104, bytes("efgh"));
  expect([replay.start, replay.end]).toEqual([100, 108]);
  expect(text(replay.since(100))).toBe("abcdefgh");
  expect(text(replay.since(102))).toBe("cdefgh");
  expect(text(replay.since(104))).toBe("efgh");
  expect(text(replay.since(108))).toBe("");
  expect(replay.since(109)).toBeNull();
  expect(replay.since(102.5)).toBeNull();

  // The oldest output goes once what follows it is as much as is kept: whole frames at a time.
  replay.push(108, bytes("ijklmnop"));
  expect([replay.start, replay.end]).toEqual([104, 116]);
  replay.push(116, bytes("qr"));
  expect([replay.start, replay.end]).toEqual([108, 118]);
  expect(replay.since(104)).toBeNull();
  expect(text(replay.since(110))).toBe("klmnopqr");

  // One frame larger than what is kept stays whole, until the next.
  replay.push(118, bytes("0123456789ABCDEF"));
  expect(text(replay.since(118))).toBe("0123456789ABCDEF");
  expect(replay.since(117)).toBeNull();
});

test("a replay keeps its own copy, and starts over at output that does not continue it", () => {
  const replay = new Replay(0);
  const frame = bytes("first");
  replay.push(0, frame);
  frame.fill(0x78); // the reader reuses its buffer
  expect(text(replay.since(0))).toBe("first");

  replay.push(50, bytes("later"));
  expect([replay.start, replay.end]).toEqual([50, 55]);
  expect(replay.since(0)).toBeNull();
  expect(replay.since(5)).toBeNull();
  expect(text(replay.since(52))).toBe("ter");
});
