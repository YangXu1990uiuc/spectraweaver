// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

import { expect, test } from "bun:test";
import { everyText } from "../src/common/every.ts";
import type { AgentStatus, Alarm, Board } from "../src/common/protocol.ts";
import { ALARM_DEFAULT_TEXT, AlarmError, alarmDue, alarmLine, boardAtRest, parseAlarm } from "../src/server/alarm.ts";

const MIN = 60_000;

test("an alarm is asked for with how often, and what to type; the reminder to patrol if nothing is said", () => {
  expect(parseAlarm({ every: 30 * MIN, text: "  look\nat   the jobs " }, 1000)).toEqual({ everyMs: 30 * MIN, text: "look at the jobs", setAt: 1000 });
  expect(parseAlarm({ every: 30 * MIN }, 1000).text).toBe(ALARM_DEFAULT_TEXT);
  for (const wrong of [{}, { every: "30m" }, { every: 30_000 }, { every: 25 * 60 * MIN }, { every: Number.NaN }, null]) {
    expect(() => parseAlarm(wrong, 0)).toThrow(AlarmError);
  }
  expect(() => parseAlarm({ every: MIN, text: "x".repeat(501) }, 0)).toThrow("at most 500 characters");
  expect([everyText(30 * MIN), everyText(120 * MIN), everyText(90 * MIN)]).toEqual(["30m", "2h", "1h30m"]);
  expect(alarmLine({ everyMs: 30 * MIN, text: "look around", setAt: 0 })).toBe("(alarm set on this terminal: every 30m idle) look around");
});

test("an alarm is due once the agent has sat idle for its time, counted from the latest of three", () => {
  const alarm: Alarm = { everyMs: 30 * MIN, text: "x", setAt: 100 * MIN };
  const idle = (since?: number): AgentStatus => ({ name: "claude", activity: "idle", ...(since === undefined ? {} : { since }) });
  // Idle since before it was set: from when it was set.
  expect(alarmDue(alarm, idle(10 * MIN))).toBe(130 * MIN);
  // Idle since later: from then. An agent that worked in between is not woken early.
  expect(alarmDue(alarm, idle(140 * MIN))).toBe(170 * MIN);
  // It came and the agent did nothing: again a whole time later, not at once.
  expect(alarmDue({ ...alarm, firedAt: 170 * MIN }, idle(140 * MIN))).toBe(200 * MIN);
  expect(alarmDue(alarm, idle())).toBe(130 * MIN);
  // Not while it works, has a dialog open, or stopped on an error; nor in a terminal without an agent.
  for (const activity of ["working", "waiting", "stopped", "unknown"] as const) expect(alarmDue(alarm, { name: "claude", activity })).toBeUndefined();
  expect(alarmDue(alarm, undefined)).toBeUndefined();
});

test("a lead's alarm rests while its board has nothing left to look after", () => {
  const board = (...tasks: Array<Partial<Board["tasks"][number]>>): Board => ({
    updatedAt: 1,
    tasks: tasks.map((task, index) => ({ id: `T${index + 1}`, title: "t", status: "done", ...task })),
  });
  expect(boardAtRest(board({}, {}))).toBe(true);
  // Anything not done, to do too (the lead is to start it), or a question still open: there is work.
  expect(boardAtRest(board({}, { status: "wip" }))).toBe(false);
  expect(boardAtRest(board({}, { status: "todo" }))).toBe(false);
  expect(boardAtRest(board({}, { status: "blocked" }))).toBe(false);
  expect(boardAtRest(board({}, { ask: "ship it?" }))).toBe(false);
  // No board, or one without tasks yet: the alarm was set for something else.
  expect(boardAtRest(undefined)).toBe(false);
  expect(boardAtRest(board())).toBe(false);
});
