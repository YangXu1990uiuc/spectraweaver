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
// command's memory, and the server has no part in it. Read and written without waiting for a
// file that does not answer: a wait must end at its timeout whatever its files do.

import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { within } from "./client.ts";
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

/** How long a mark's file may take to be read or written before the command goes on without it. */
const MARK_FILE_MS = 1500;

/**
 * The mark a terminal left for a tab's board; none if it left none, or one for another tab, or
 * its file does not answer: a wait then starts from its own beginning, which is all it did before.
 */
export async function readMark(paths: Paths, terminal: string | undefined, tab: string): Promise<WaitMark | undefined> {
  if (!terminal || !ID.test(terminal)) return undefined;
  const text = await within(readFile(join(markDir(paths), `${terminal}.json`), "utf8"), MARK_FILE_MS);
  if (text === undefined) return undefined;
  try {
    const mark = JSON.parse(text) as Partial<WaitMark>;
    if (mark.tab !== tab || typeof mark.at !== "number" || !Array.isArray(mark.tasks)) return undefined;
    return { tab, at: mark.at, tasks: mark.tasks, busy: typeof mark.busy === "object" && mark.busy !== null ? mark.busy : {} };
  } catch {
    return undefined;
  }
}

/**
 * Leaves a terminal's mark, and drops those of terminals that are gone (`live`: the ids there
 * are). A mark that cannot be written, or whose directory does not answer in time, is only a
 * wait that starts from its own beginning: the command that leaves it is not held up, as a wait
 * that has said what it had to say must end, whatever its files do.
 */
export async function writeMark(paths: Paths, terminal: string | undefined, mark: WaitMark, live: ReadonlySet<string>): Promise<void> {
  if (!terminal || !ID.test(terminal)) return;
  const write = (async () => {
    const dir = markDir(paths);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // Through a temporary file and a rename, so a reader never sees half a mark.
    const file = join(dir, `${terminal}.json`);
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(mark), { mode: 0o600 });
    await rename(temp, file);
    for (const name of await readdir(dir)) {
      if (name.endsWith(".json") && !live.has(name.slice(0, -".json".length))) await rm(join(dir, name), { force: true });
    }
  })();
  await within(write, MARK_FILE_MS);
}
