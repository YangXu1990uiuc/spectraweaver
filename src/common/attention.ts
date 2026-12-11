// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// Which tasks of a board are not moving, and why (DESIGN.md §8.7): one rule, for the board in the
// browser and for `ls`, `board status` and `wait` on the command line. It was written twice, with
// an agent idle on its task counting after a minute on the page and at once on the command line,
// and a task whose terminal was closed marked on the page and missing from `ls`: the person and
// the coordinator looked at two different lists.
//
// A card's colour is what its task is: to do, in progress, done, dropped. "In progress" used to
// be only what its agent said: a task whose worker had sat idle for hours was as blue as one at
// work. So there is one more colour, for a task that is not moving, whatever the reason: its
// agent stopped or sits idle, a dialog is open, its terminal is gone, it is blocked, a question
// is open on it. One colour and not three: who it waits for and how badly were three more colours,
// rings, marks and counts, each asking to be looked at, and nothing was. The reason is said in
// words, on the card and in a list above the graph.

import { over } from "./board-terminals.ts";
import type { Board, BoardTask, SessionView } from "./protocol.ts";
import { shortAge, stopWords } from "./words.ts";

export interface Attention {
  /** Why, in a few words: "asks you", "idle 3h", "stopped: usage limit", "terminal closed". */
  label: string;
  /** More, for the list and the tooltip: the question, the note, the agent's own words. */
  text?: string;
  /** It is what was written on the task (a question, "blocked"), not what its terminal does. */
  said?: boolean;
  /** Since when, where known (ms since the epoch): the list puts the longest first. */
  since?: number;
}

/** A worker idle on a task in progress for this long has stopped: between two steps it is briefer. */
export const STALL_AFTER_MS = 60_000;

/**
 * Why a task is not moving; null for one that is, or that is over, or of which nothing says. In
 * order: a question for the person; then what SpectraWeaver sees of its terminal (closed or
 * exited under a task in progress, its agent stopped by an error, a dialog open, nothing running
 * in it); then what was said on the task (a worker's question for its lead, "blocked"); then an
 * agent idle for a minute while its task is in progress. A task in progress that names no
 * terminal, or whose agent's state is unknown, is not known to have stopped: it stays as it is.
 */
export function attention(task: BoardTask, board: Board, session: SessionView | undefined, now: number): Attention | null {
  const fromWorker = task.askBy !== undefined && task.askBy !== board.lead;
  if (task.ask && !fromWorker) return { label: "asks you", text: task.ask, said: true, since: task.updatedAt };
  if (over(task)) return null;
  const wip = task.status === "wip";
  const agent = session?.exited ? undefined : session?.agent;
  if (task.session) {
    if (!session) {
      if (wip) return { label: "terminal closed", text: "In progress, but its terminal is closed: nothing works on it." };
    } else if (session.exited) {
      if (wip) return { label: "terminal exited", text: "In progress, but its program ended: nothing works on it.", since: session.exited.at };
    } else if (agent) {
      if (agent.activity === "stopped") return { label: stopWords(agent, now), text: agent.detail, since: agent.since };
      if (agent.warning) return { label: agent.warning, text: agent.detail, since: agent.since };
      // One read off its screen says so: the agent's own record does not tell, and a screen shows anything it printed.
      if (agent.activity === "waiting") return { label: `${agent.reason ?? "needs you"}${agent.fromScreen ? " (screen)" : ""}`, text: agent.detail, since: agent.since };
    } else if (wip && session.atPrompt) {
      return { label: "not running", text: "In progress, but its shell waits at a prompt: nothing runs in it." };
    }
  }
  if (task.ask) return { label: "asks the lead", text: task.ask, said: true, since: task.updatedAt };
  if (task.status === "blocked") return { label: "blocked", text: task.note, said: true, since: task.updatedAt };
  if (wip && agent?.activity === "idle" && (agent.since === undefined || now - agent.since >= STALL_AFTER_MS)) {
    return {
      label: agent.since === undefined ? "idle" : `idle ${shortAge(now - agent.since)}${agent.sinceSeen ? "+" : ""}`,
      text: "In progress, but its agent sits idle: nothing goes on until someone tells it to.",
      since: agent.since,
    };
  }
  return null;
}

export interface Needing {
  task: BoardTask;
  why: Attention;
}

/** The tasks that are not moving, the longest first; those whose time is not known last, in the board's order. */
export function needing(board: Board | undefined, sessions: ReadonlyMap<string, SessionView>, now: number): Needing[] {
  if (!board) return [];
  const found: Needing[] = [];
  for (const task of board.tasks) {
    const why = attention(task, board, task.session ? sessions.get(task.session) : undefined, now);
    if (why) found.push({ task, why });
  }
  // Stable for what is equal, so the list does not shuffle as times move on.
  return found.sort((a, b) => (a.why.since ?? Infinity) - (b.why.since ?? Infinity));
}

/**
 * Whether a task in progress is not going on because of its terminal: closed, exited, stopped by
 * an error, a dialog open, nothing running in it, or its agent idle for a minute. What `ls` marks
 * on the terminal and `board status` lists first; a question or "blocked" is said on the task
 * itself, and is no stall.
 */
export function stalled(task: BoardTask, why: Attention | null): boolean {
  return task.status === "wip" && why !== null && !why.said;
}
