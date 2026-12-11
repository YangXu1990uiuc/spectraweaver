// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// What a window's badge and a board's card say of a terminal (DESIGN.md §8.7): its agent's state
// in a few words. Whether a task needs someone, and why, is decided in common/attention.ts.

import type { AgentStatus, BoardTask, SessionView } from "../common/protocol.ts";
import { clockTime, shortAge, toolWords } from "../common/words.ts";

export type LiveKind = "working" | "idle" | "waiting" | "stopped" | "unknown";

export interface TaskLive {
  /** The terminal, by its id: on a board it is named by its tasks, so a banner says nothing more. */
  terminal: string;
  /** What it is doing, in a few words ("working", "idle 12m", "⚠ at capacity"); empty for nothing to say. */
  text: string;
  kind: LiveKind;
  /** "red": stopped, or a task in progress with no one working on it; "amber": waiting for an answer. */
  alarm: "red" | "amber" | null;
  /** More, for the tooltip: the agent's own words. */
  detail?: string;
}

/**
 * The live state of a task's terminal; null when the task names none. A missing or exited
 * terminal, or a shell with nothing running in it, is an alarm only while the task is in
 * progress: then no one is working on it. Agents that stopped or wait are alarms whatever the
 * task's status, as their windows are.
 */
export function taskLive(task: BoardTask, session: SessionView | undefined, now: number): TaskLive | null {
  if (!task.session) return null;
  const working = task.status === "wip";
  if (!session) {
    return working
      ? { terminal: task.session, text: "⚠ terminal closed", kind: "stopped", alarm: "red" }
      : { terminal: task.session, text: "closed", kind: "idle", alarm: null };
  }
  const terminal = session.id;
  if (session.exited) {
    return working
      ? { terminal, text: "⚠ terminal exited", kind: "stopped", alarm: "red" }
      : { terminal, text: "exited", kind: "idle", alarm: null };
  }
  if (session.agent) return agentLive(terminal, session.agent, now);
  if (session.atPrompt) {
    return working
      ? { terminal, text: "⚠ not running", kind: "stopped", alarm: "red", detail: "Its shell waits at a prompt: nothing runs in it." }
      : { terminal, text: "shell", kind: "idle", alarm: null };
  }
  return { terminal, text: session.atPrompt === false ? "running" : "", kind: "idle", alarm: null };
}

/**
 * An agent's state in a few words, as every badge shows it (windows, the board), with how
 * long it has been idle, and what its tool call is, unless `age` is false. What was only read off
 * its screen says so, and a time the server only watched ("idle 3h+") is at least that long.
 */
export function agentLive(terminal: string, agent: AgentStatus, now: number, age = true): TaskLive {
  const detail = agent.detail;
  if (agent.activity === "stopped" || agent.warning) {
    const why = agent.activity === "stopped" ? (agent.reason ?? "stopped") : agent.warning;
    // A limit that lifts: when, and once it has, that the agent can be told to go on.
    const resets = agent.activity === "stopped" && agent.resetsAt !== undefined ? agent.resetsAt : undefined;
    const when = resets === undefined ? "" : now >= resets ? " · lifted" : ` · ${clockTime(resets, now)}`;
    return { terminal, text: `⚠ ${why}${when}`, kind: "stopped", alarm: "red", detail };
  }
  if (agent.activity === "waiting") {
    return { terminal, text: `${agent.reason ?? "needs you"}${agent.fromScreen ? " (screen)" : ""}`, kind: "waiting", alarm: "amber", detail };
  }
  if (agent.activity === "working") {
    const tool = age ? toolWords(agent, now) : "";
    return { terminal, text: tool ? `working · ${tool}` : "working", kind: "working", alarm: null, detail: detail ?? agent.tool?.what };
  }
  if (agent.activity === "idle") {
    const idle = age && agent.since !== undefined && now - agent.since >= 60_000 ? ` ${shortAge(now - agent.since)}${agent.sinceSeen ? "+" : ""}` : "";
    return { terminal, text: `idle${idle}`, kind: "idle", alarm: null, detail };
  }
  // Its own record does not say, and nothing is made up: unknown, and shown unlike any state that is known.
  return { terminal, text: "state unknown", kind: "unknown", alarm: null, detail };
}
