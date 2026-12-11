// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// A terminal's alarm (DESIGN.md §8.6): a reminder typed into it whenever its agent has sat idle
// for a set time. A coordinating agent is woken only by what it started itself, and forgets to
// start it; an alarm it set once keeps coming whatever it forgets.

import { everyText } from "../common/every.ts";
import { over } from "../common/board-terminals.ts";
import type { Alarm, AgentStatus, Board } from "../common/protocol.ts";

export const ALARM_MIN_MS = 60_000;
export const ALARM_MAX_MS = 24 * 3600_000;
export const ALARM_TEXT_MAX = 500;
export const ALARM_DEFAULT_TEXT =
  "Patrol: run `spectraweaver board status`; look at what stopped, at what asks, and at the jobs (pid alive, log moving); then go on, or wait again.";
/** A person who typed into the terminal this recently may be in the middle of a line. */
export const ALARM_AFTER_TYPING_MS = 120_000;

export class AlarmError extends Error {}

/** An alarm as asked for: `every` in ms, `text` on one line (the patrol reminder if none). */
export function parseAlarm(input: unknown, now: number, minMs = ALARM_MIN_MS): Alarm {
  const fields = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const every = fields.every;
  if (typeof every !== "number" || !Number.isFinite(every) || every < minMs || every > ALARM_MAX_MS) {
    throw new AlarmError("an alarm comes every 1 minute to 24 hours of sitting idle: --every 30m");
  }
  const text = typeof fields.text === "string" ? fields.text.replace(/\s+/g, " ").trim() : "";
  if (text.length > ALARM_TEXT_MAX) throw new AlarmError(`an alarm's text has at most ${ALARM_TEXT_MAX} characters`);
  return { everyMs: Math.round(every), text: text || ALARM_DEFAULT_TEXT, setAt: now };
}

/**
 * When an alarm is due next: its time after the latest of when it was set, when it last came, and
 * since when the agent has been idle. Undefined while the agent is not idle (it works, a dialog is
 * open, an error stopped it) or no agent runs: text typed then would not reach an agent as a
 * message, and one at work needs no waking.
 */
export function alarmDue(alarm: Alarm, agent: AgentStatus | undefined): number | undefined {
  if (agent?.activity !== "idle") return undefined;
  return Math.max(alarm.setAt, alarm.firedAt ?? 0, agent.since ?? 0) + alarm.everyMs;
}

/** What is typed: the text, marked as the alarm's, so the agent does not take it for the person's word. */
export function alarmLine(alarm: Alarm): string {
  return `(alarm set on this terminal: every ${everyText(alarm.everyMs)} idle) ${alarm.text}`;
}

/**
 * A board with nothing left to look after: it has tasks, all of them done or dropped, and no question open.
 * Its lead's alarm rests meanwhile: a reminder to patrol finished work is a turn spent on nothing,
 * every half hour for as long as the terminal stays open.
 */
export function boardAtRest(board: Board | undefined): boolean {
  return board !== undefined && board.tasks.length > 0 && board.tasks.every((task) => over(task) && !task.ask);
}
