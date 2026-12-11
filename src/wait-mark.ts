// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// What a terminal last saw of its tab's board (DESIGN.md §8.6): `wait --board` used to compare
// the board with what it was when that wait began, and to tell of a worker stopping only if it
// had seen it work during that same wait. Whatever happened while the coordinator was busy with
// the last wake-up was never told: a worker that finished or stopped in those minutes stayed
// unseen until someone looked by hand. So each terminal that waits on a board leaves a mark,
// the board as it last saw it and which workers it had seen at work, and the next wait starts
// from the mark, not from the moment it began.
//
// A file per terminal in the state directory, written by the command line: the mark is the
// command's memory, and the server has no part in it.

import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./common/files.ts";
import type { Paths } from "./common/paths.ts";
import type { BoardTask } from "./common/protocol.ts";

export interface WaitMark {
  /** The tab whose board it is of. */
  tab: string;
  /** When the terminal saw it (ms since the epoch). */
  at: number;
  /** The board's tasks then. */
  tasks: BoardTask[];
  /**
   * The terminals of tasks in progress it had seen working: null while still working, else
   * since when each had stopped without having been told of yet (`stoppedWorking`).
   */
  busy: Record<string, number | null>;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

function markDir(paths: Paths): string {
  return join(paths.stateDir, "waits");
}

/** The mark a terminal left for a tab's board; none if it left none, or one for another tab. */
export function readMark(paths: Paths, terminal: string | undefined, tab: string): WaitMark | undefined {
  if (!terminal || !ID.test(terminal)) return undefined;
  try {
    const mark = JSON.parse(readFileSync(join(markDir(paths), `${terminal}.json`), "utf8")) as Partial<WaitMark>;
    if (mark.tab !== tab || typeof mark.at !== "number" || !Array.isArray(mark.tasks)) return undefined;
    return { tab, at: mark.at, tasks: mark.tasks, busy: typeof mark.busy === "object" && mark.busy !== null ? mark.busy : {} };
  } catch {
    return undefined;
  }
}

/**
 * Leaves a terminal's mark, and drops those of terminals that are gone (`live`: the ids there
 * are). A mark that cannot be written is only a wait that starts from its own beginning.
 */
export function writeMark(paths: Paths, terminal: string | undefined, mark: WaitMark, live: ReadonlySet<string>): void {
  if (!terminal || !ID.test(terminal)) return;
  try {
    const dir = markDir(paths);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(join(dir, `${terminal}.json`), JSON.stringify(mark));
    for (const name of readdirSync(dir)) {
      if (name.endsWith(".json") && !live.has(name.slice(0, -".json".length))) rmSync(join(dir, name), { force: true });
    }
  } catch {
    // Its state directory is read-only or full: nothing depends on the mark.
  }
}
