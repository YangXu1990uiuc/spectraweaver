// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// What a tab's board says of a terminal (DESIGN.md §8.7): the tasks that name it, and so what it
// is called. A terminal a task names is called by that task on its window and in `ls`, from the
// board, so it cannot drift from the board as a hand-written banner did.

import type { Board, BoardTask } from "./protocol.ts";

/** The tasks of a board that name a terminal, in the board's order. */
export function tasksOf(board: Board | undefined, sessionId: string): BoardTask[] {
  return board ? board.tasks.filter((task) => task.session === sessionId) : [];
}

export interface BoardName {
  text: string;
  /** The task a click on the name selects; none for the lead. */
  task?: string;
}

/**
 * What a terminal on a board is called: "lead · <board title>" for the terminal that keeps it;
 * for one tasks name, the id and title of those not done ("T13 Gate 1 run · T15 Dataset"), or,
 * all done, the one changed last, ticked ("✓ T09 Kernel suite"). Undefined for a terminal the
 * board does not name, which keeps its banner.
 */
export function boardName(board: Board | undefined, sessionId: string, tabName: string): BoardName | undefined {
  if (!board) return undefined;
  if (board.lead === sessionId) return { text: `lead · ${board.title || `${tabName} board`}` };
  const tasks = tasksOf(board, sessionId);
  if (tasks.length === 0) return undefined;
  const open = tasks.filter((task) => !over(task));
  if (open.length > 0) return { text: open.map((task) => `${task.id} ${task.title}`).join(" · "), task: open[0]!.id };
  // Changed last; without stamps (a board from before them), the last on the board.
  const last = tasks.reduce((latest, task) => ((task.updatedAt ?? 0) >= (latest.updatedAt ?? 0) ? task : latest));
  return { text: `✓ ${last.id} ${last.title}`, task: last.id };
}

/**
 * The open questions on a board: those for the person (put by the board's lead, or from no
 * terminal), and those workers put to the lead. A worker that needs an answer says so on its
 * task, where its lead and the person see it, and not at the end of a reply nobody reads.
 */
export function questions(board: Board | undefined): { person: BoardTask[]; lead: BoardTask[] } {
  const asking = (board?.tasks ?? []).filter((task) => task.ask);
  const fromWorker = (task: BoardTask) => task.askBy !== undefined && task.askBy !== board?.lead;
  return { person: asking.filter((task) => !fromWorker(task)), lead: asking.filter(fromWorker) };
}

/** Done, or given up ("dropped"): nothing more is to happen with it. */
export function over(task: BoardTask): boolean {
  return task.status === "done" || task.status === "dropped";
}

/** How long a task done stays in view; after that it is put by, on the board and in `board status`. */
export const DONE_KEPT_MS = 24 * 3600_000;

/** A task over (done, or dropped) long enough ago to be put by. One whose time is not known stays. */
export function putBy(task: BoardTask, now: number): boolean {
  return over(task) && task.updatedAt !== undefined && now - task.updatedAt > DONE_KEPT_MS;
}

/** The tasks in progress a terminal is named for. */
export function tasksInProgress(board: Board | undefined, sessionId: string): BoardTask[] {
  return tasksOf(board, sessionId).filter((task) => task.status === "wip");
}
