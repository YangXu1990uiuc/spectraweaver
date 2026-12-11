// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

import { expect, test } from "bun:test";
import { DONE_KEPT_MS, putBy, questions } from "../src/common/board-terminals.ts";
import type { AgentStatus, Board, BoardTask, SessionView } from "../src/common/protocol.ts";
import { attention, needing, stalled } from "../src/common/attention.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;

function terminal(id: string, more: Partial<SessionView> = {}): SessionView {
  return { id, cmd: null, cwd: "/w", cols: 80, rows: 24, pid: 1, createdAt: 0, title: "", exited: null, banner: "", tab: "t", color: "#fff", ...more };
}
const agent = (activity: AgentStatus["activity"], more: Partial<AgentStatus> = {}): AgentStatus => ({ name: "claude", activity, ...more });
const task = (more: Partial<BoardTask> & { id: string }): BoardTask => ({ title: more.id, status: "wip", ...more });
const board = (tasks: BoardTask[]): Board => ({ title: "B", tasks, updatedAt: NOW, lead: "lead" });
const why = (t: BoardTask, session?: SessionView) => attention(t, board([t]), session, NOW);

test("a task in progress whose worker sits idle needs someone; one at work, to do, or done does not", () => {
  expect(why(task({ id: "T1", session: "a" }), terminal("a", { agent: agent("working") }))).toBeNull();
  expect(why(task({ id: "T1", session: "a" }), terminal("a", { agent: agent("working", { reason: "a shell in background" }) }))).toBeNull();
  // Idle for hours on a task the board calls in progress: the case nobody saw.
  expect(why(task({ id: "T1", session: "a" }), terminal("a", { agent: agent("idle", { since: NOW - 3 * HOUR }) }))).toMatchObject({ label: "idle 3h", since: NOW - 3 * HOUR });
  // Between two steps it is idle for a moment: not yet.
  expect(why(task({ id: "T1", session: "a" }), terminal("a", { agent: agent("idle", { since: NOW - 20_000 }) }))).toBeNull();
  expect(why(task({ id: "T1", session: "a" }), terminal("a", { agent: agent("idle") }))).toMatchObject({ label: "idle" });
  // Idle is how a worker with nothing in progress should be.
  expect(why(task({ id: "T1", status: "todo", session: "a" }), terminal("a", { agent: agent("idle", { since: NOW - 3 * HOUR }) }))).toBeNull();
  expect(why(task({ id: "T1", status: "done", session: "a" }), terminal("a", { agent: agent("stopped", { reason: "usage limit" }) }))).toBeNull();
  expect(why(task({ id: "T1", status: "todo" }))).toBeNull();
});

test("what is not the agent's own word says so, and what is not known is not made a state", () => {
  // A time the server only watched: at least that long.
  expect(why(task({ id: "T1", session: "a" }), terminal("a", { agent: agent("idle", { since: NOW - 3 * HOUR, sinceSeen: true }) }))?.label).toBe("idle 3h+");
  // A dialog read off its screen, where its record says nothing.
  expect(why(task({ id: "T1", session: "a" }), terminal("a", { agent: agent("waiting", { reason: "needs approval", fromScreen: true }) }))).toMatchObject({ label: "needs approval (screen)" });
  // Unknown is neither at work nor stopped: no alarm is raised on a guess; the card says "state unknown".
  expect(why(task({ id: "T1", session: "a" }), terminal("a", { agent: agent("unknown") }))).toBeNull();
});

test("a stall is a task in progress held up by its terminal, which ls marks and board status lists first", () => {
  const held = (t: BoardTask, session?: SessionView) => stalled(t, why(t, session));
  expect(held(task({ id: "T1", session: "a" }), terminal("a", { agent: agent("idle", { since: NOW - HOUR }) }))).toBe(true);
  expect(held(task({ id: "T1", session: "gone" }))).toBe(true);
  expect(held(task({ id: "T1", session: "a" }), terminal("a", { agent: agent("waiting", { reason: "needs approval" }) }))).toBe(true);
  // Idle for a moment, at work, or its state unknown: not held up, as far as anyone can tell.
  expect(held(task({ id: "T1", session: "a" }), terminal("a", { agent: agent("idle", { since: NOW - 5000 }) }))).toBe(false);
  expect(held(task({ id: "T1", session: "a" }), terminal("a", { agent: agent("working") }))).toBe(false);
  expect(held(task({ id: "T1", session: "a" }), terminal("a", { agent: agent("unknown") }))).toBe(false);
  // What was said on the task (a question, blocked) and housekeeping are not the terminal's doing.
  expect(held(task({ id: "T1", session: "a", ask: "which?", askBy: "a" }), terminal("a", { agent: agent("working") }))).toBe(false);
  expect(held(task({ id: "T1", status: "blocked", session: "a" }), terminal("a", { agent: agent("working") }))).toBe(false);
  expect(held(task({ id: "T1" }))).toBe(false);
});

test("a task in progress whose terminal is gone, runs nothing, or whose agent stopped or waits is not moving", () => {
  expect(why(task({ id: "T1", session: "gone" }))).toMatchObject({ label: "terminal closed" });
  expect(why(task({ id: "T1", session: "a" }), terminal("a", { exited: { code: 0, signal: null, at: NOW - HOUR } }))).toMatchObject({ label: "terminal exited" });
  expect(why(task({ id: "T1", session: "a" }), terminal("a", { atPrompt: true }))).toMatchObject({ label: "not running" });
  expect(why(task({ id: "T1", session: "a" }), terminal("a", { atPrompt: false }))).toBeNull();
  // A terminal closed under a task not in progress is nothing.
  expect(why(task({ id: "T1", status: "todo", session: "gone" }))).toBeNull();
  const limit = agent("stopped", { reason: "usage limit", detail: "resets 11pm", resetsAt: NOW - MIN, since: NOW - HOUR });
  expect(why(task({ id: "T1", session: "a" }), terminal("a", { agent: limit }))).toEqual({ label: "stopped: usage limit, lifted", text: "resets 11pm", since: NOW - HOUR });
  expect(why(task({ id: "T1", status: "todo", session: "a" }), terminal("a", { agent: agent("waiting", { reason: "needs approval", detail: "rm -rf build?" }) }))).toEqual({
    label: "needs approval",
    text: "rm -rf build?",
  });
});

test("what was said on the task: a question for the person before all, a worker's for its lead, blocked", () => {
  const stopped = terminal("a", { agent: agent("stopped", { reason: "at capacity" }) });
  // The lead's question (or one from no terminal) is the person's, whatever else is the matter.
  expect(why(task({ id: "T1", session: "a", ask: "Ship?", askBy: "lead", updatedAt: 5 }), stopped)).toEqual({ label: "asks you", text: "Ship?", said: true, since: 5 });
  expect(why(task({ id: "T1", status: "done", ask: "Ship?" }))).toMatchObject({ label: "asks you" });
  // A worker's is its lead's: said rather than "idle", as that is why it sits idle.
  const waits = terminal("w", { agent: agent("idle", { since: NOW - 2 * HOUR }) });
  expect(why(task({ id: "T1", status: "blocked", session: "w", ask: "A or B?", askBy: "w" }), waits)).toMatchObject({ label: "asks the lead", text: "A or B?" });
  expect(why(task({ id: "T1", status: "blocked", session: "w", note: "waits for the GPU" }), waits)).toMatchObject({ label: "blocked", text: "waits for the GPU" });
  // But what SpectraWeaver sees for itself comes first: its agent stopped on an error.
  expect(why(task({ id: "T1", status: "blocked", session: "a", ask: "A or B?", askBy: "a" }), stopped)).toMatchObject({ label: "stopped: at capacity" });
  expect(questions(board([task({ id: "T1", ask: "p" }), task({ id: "T2", ask: "p2", askBy: "lead" }), task({ id: "T3", ask: "w", askBy: "w" }), task({ id: "T4" })]))).toMatchObject({
    person: [{ id: "T1" }, { id: "T2" }],
    lead: [{ id: "T3" }],
  });
});

test("a task is not called stopped on what is not known: one naming no terminal, one over", () => {
  // In progress with no terminal named: nothing says it has stopped, and nothing says it has not.
  expect(why(task({ id: "T1" }))).toBeNull();
  // Done, or given up: nothing more is to happen with it, whatever its terminal does.
  const stopped = terminal("a", { agent: agent("stopped", { reason: "at capacity" }) });
  expect(why(task({ id: "T1", status: "done", session: "a" }), stopped)).toBeNull();
  expect(why(task({ id: "T1", status: "dropped", session: "a" }), stopped)).toBeNull();
  expect(why(task({ id: "T1", status: "dropped", session: "gone" }))).toBeNull();
});

test("the list has the tasks that are not moving, the longest first", () => {
  const sessions = new Map(
    [
      terminal("idle3", { agent: agent("idle", { since: NOW - 3 * HOUR }) }),
      terminal("idle1", { agent: agent("idle", { since: NOW - HOUR }) }),
      terminal("stop", { agent: agent("stopped", { reason: "at capacity", since: NOW - 10 * MIN }) }),
      terminal("busy", { agent: agent("working") }),
    ].map((session) => [session.id, session]),
  );
  const b = board([
    task({ id: "T1", session: "idle1" }),
    task({ id: "T2" }),
    task({ id: "T3", session: "busy" }),
    task({ id: "T4", session: "idle3" }),
    task({ id: "T5", session: "gone" }),
    task({ id: "T6", session: "stop" }),
    task({ id: "T7", status: "todo", ask: "Which?", updatedAt: NOW - 2 * HOUR }),
    task({ id: "T8", status: "done" }),
    task({ id: "T9", status: "dropped", session: "gone" }),
  ]);
  // One list, by how long: whom each waits for is in its words, not in a rank or a colour.
  expect(needing(b, sessions, NOW).map(({ task: t, why: w }) => `${t.id} ${w.label}`)).toEqual([
    "T4 idle 3h",
    "T7 asks you",
    "T1 idle 1h",
    "T6 stopped: at capacity",
    "T5 terminal closed",
  ]);
  expect(needing(undefined, sessions, NOW)).toEqual([]);
});

test("a task done or dropped more than a day ago is put by; one whose time is not known stays", () => {
  expect(putBy(task({ id: "T1", status: "dropped", updatedAt: NOW - DONE_KEPT_MS - 1 }), NOW)).toBe(true);
  expect(putBy(task({ id: "T1", status: "done", updatedAt: NOW - DONE_KEPT_MS - 1 }), NOW)).toBe(true);
  expect(putBy(task({ id: "T1", status: "done", updatedAt: NOW - HOUR }), NOW)).toBe(false);
  expect(putBy(task({ id: "T1", status: "done" }), NOW)).toBe(false);
  expect(putBy(task({ id: "T1", status: "wip", updatedAt: 0 }), NOW)).toBe(false);
});
