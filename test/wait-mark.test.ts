// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { readMark, type WaitMark, writeMark } from "../src/wait-mark.ts";
import { tempPaths } from "./helpers.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

test("a terminal's mark of its board is kept for its next wait, and goes with the terminal", async () => {
  const { paths, cleanup } = tempPaths();
  cleanups.push(cleanup);
  mkdirSync(paths.stateDir, { recursive: true });
  const mark: WaitMark = { tab: "t1", at: 1000, tasks: [{ id: "T1", title: "one", status: "wip", session: "w1" }], busy: { w1: null, w2: 900 } };
  expect(await readMark(paths, "lead0001", "t1")).toBeUndefined();
  await writeMark(paths, "lead0001", mark, new Set(["lead0001", "w1"]));
  expect(await readMark(paths, "lead0001", "t1")).toEqual(mark);
  // A mark is of one tab's board: a terminal moved to another tab starts from the beginning there.
  expect(await readMark(paths, "lead0001", "t2")).toBeUndefined();
  // Outside any terminal there is nothing to remember by; an id that is no id names no file.
  expect(await readMark(paths, undefined, "t1")).toBeUndefined();
  await writeMark(paths, "../escape", mark, new Set());
  expect(existsSync(join(paths.stateDir, "escape.json"))).toBe(false);
  // Another terminal's mark is its own, and a mark outlives its terminal only until the next is written.
  await writeMark(paths, "lead0002", { ...mark, at: 2000 }, new Set(["lead0001", "lead0002"]));
  expect((await readMark(paths, "lead0001", "t1"))?.at).toBe(1000);
  await writeMark(paths, "lead0002", { ...mark, at: 3000 }, new Set(["lead0002"]));
  expect(await readMark(paths, "lead0001", "t1")).toBeUndefined();
  expect((await readMark(paths, "lead0002", "t1"))?.at).toBe(3000);
});
