// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// Which tasks of a board need someone, and why (DESIGN.md §8.7): one rule, for the board in the
// browser and for `ls`, `board status` and `wait` on the command line. It was written twice, with
// an agent idle on its task counting after a minute on the page and at once on the command line,
// and a task whose terminal was closed red on the page and missing from `ls`: the person and the
// coordinator looked at two different lists. A card's colour used to be the
// status its agent declared, with what SpectraWeaver saw for itself as a ring or a mark on top:
// a task "in progress" whose worker had sat idle for hours was as blue as one at work. Now a
// task that needs someone looks unlike every task that does not, says why in words, and is
// listed above the graph; the declared status only colours the quiet ones.

import type { Board, BoardTask, SessionView, TabView } from "./protocol.ts";
import { clockTime, shortAge } from "./words.ts";

/** Whom it waits for: the person; someone at once (nothing will go on); someone, less urgently. */
export type Tone = "you" | "red" | "amber";

export interface Attention {
  tone: Tone;
  /** Why, in a few words: "asks you", "idle 3h", "stopped: usage limit", "terminal closed". */
  label: string;
  /** More, for the list and the tooltip: the question, the note, the agent's own words. */
  text?: string;
  /** `text` is what was written on the task (its question, its note): the list shows it beside the title. */
  said?: boolean;
  /** Since when, where known (ms since the epoch): the list puts the longest first. */
  since?: number;
  /** The terminal's own window shows it too (an agent stopped or waiting): the tab's mark counts it there. */
  own?: boolean;
  /** Housekeeping, not an alarm: left out of what the tab and the page's title count. */
  minor?: boolean;
}

/** A worker idle on a task in progress for this long has stopped: between two steps it is briefer. */
export const STALL_AFTER_MS = 60_000;

/**
 * Why a task needs someone; null for one that does not. In order: a question for the person;
 * then what SpectraWeaver sees for itself of the task's terminal (closed, stopped by an error,
 * a dialog open, nothing running); then what was declared (a worker's question for its lead,
 * "blocked"); then a worker that sits idle while its task is in progress; then a task in
 * progress that names no terminal. A task done needs no one.
 */
export function attention(task: BoardTask, board: Board, session: SessionView | undefined, now: number): Attention | null {
  const fromWorker = task.askBy !== undefined && task.askBy !== board.lead;
  if (task.ask && !fromWorker) return { tone: "you", label: "asks you", text: task.ask, said: true, since: task.updatedAt };
  if (task.status === "done") return null;
  const wip = task.status === "wip";
  const agent = session?.exited ? undefined : session?.agent;
  if (task.session) {
    if (!session) {
      if (wip) return { tone: "red", label: "terminal closed", text: "In progress, but its terminal is closed: nothing works on it." };
    } else if (session.exited) {
      if (wip) return { tone: "red", label: "terminal exited", text: "In progress, but its program ended: nothing works on it.", since: session.exited.at };
    } else if (agent) {
      if (agent.activity === "stopped") {
        const lifts = agent.resetsAt === undefined ? "" : now >= agent.resetsAt ? ", lifted" : `, until ${clockTime(agent.resetsAt, now)}`;
        return { tone: "red", label: `stopped: ${agent.reason ?? "an error"}${lifts}`, text: agent.detail, since: agent.since, own: true };
      }
      if (agent.warning) return { tone: "red", label: agent.warning, text: agent.detail, since: agent.since, own: true };
      // One read off its screen says so: the agent's own record does not tell, and a screen shows anything it printed.
      if (agent.activity === "waiting") return { tone: "amber", label: `${agent.reason ?? "needs you"}${agent.fromScreen ? " (screen)" : ""}`, text: agent.detail, since: agent.since, own: true };
    } else if (wip && session.atPrompt) {
      return { tone: "red", label: "not running", text: "In progress, but its shell waits at a prompt: nothing runs in it." };
    }
  }
  if (task.ask) return { tone: "amber", label: "asks the lead", text: task.ask, said: true, since: task.updatedAt };
  if (task.status === "blocked") return { tone: "amber", label: "blocked", text: task.note, said: true, since: task.updatedAt };
  if (wip && agent?.activity === "idle" && (agent.since === undefined || now - agent.since >= STALL_AFTER_MS)) {
    return {
      tone: "amber",
      label: agent.since === undefined ? "idle" : `idle ${shortAge(now - agent.since)}${agent.sinceSeen ? "+" : ""}`,
      text: "In progress, but its agent sits idle: nothing goes on until someone tells it to.",
      since: agent.since,
    };
  }
  if (wip && !task.session) {
    return { tone: "amber", label: "no terminal named", text: "In progress, but the board does not say which terminal works on it: right-click to say.", minor: true };
  }
  return null;
}

export interface Needing {
  task: BoardTask;
  why: Attention;
}

const ORDER: Record<Tone, number> = { you: 0, red: 1, amber: 2 };

/** The tasks that need someone: the person's first, then what will not go on at all, the longest first. */
export function needing(board: Board | undefined, sessions: ReadonlyMap<string, SessionView>, now: number): Needing[] {
  if (!board) return [];
  const found: Needing[] = [];
  for (const task of board.tasks) {
    const why = attention(task, board, task.session ? sessions.get(task.session) : undefined, now);
    if (why) found.push({ task, why });
  }
  // Stable for what is equal, so the list does not shuffle as times move on.
  return found.sort((a, b) => ORDER[a.why.tone] - ORDER[b.why.tone] || Number(a.why.minor ?? false) - Number(b.why.minor ?? false) || (a.why.since ?? Infinity) - (b.why.since ?? Infinity));
}

/**
 * A board's alarms: the tasks that will not go on (red), those that wait for someone (amber),
 * those that ask the person, and of the first two those no terminal's own window shows, which
 * the tab's mark counts on top of its terminals'. Housekeeping (a task that names no terminal)
 * is not counted.
 */
export function boardAlarms(
  tab: TabView,
  sessions: ReadonlyMap<string, SessionView>,
  now: number,
): { red: number; amber: number; unshown: number; asks: number } {
  const counts = { red: 0, amber: 0, unshown: 0, asks: 0 };
  for (const { why } of needing(tab.board, sessions, now)) {
    if (why.minor) continue;
    if (why.tone === "you") counts.asks++;
    else {
      counts[why.tone]++;
      if (!why.own) counts.unshown++;
    }
  }
  return counts;
}

/**
 * Whether a task in progress is not going on because of its terminal: closed, exited, stopped by
 * an error, a dialog open, nothing running in it, or its agent idle for a minute. What `ls` marks
 * on the terminal and `board status` lists first; a question or "blocked" is said on the task
 * itself, and is no stall.
 */
export function stalled(task: BoardTask, why: Attention | null): boolean {
  return task.status === "wip" && why !== null && why.tone !== "you" && !why.said && !why.minor;
}
