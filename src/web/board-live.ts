// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// What a window's badge and a board's card say of a terminal (DESIGN.md §8.7): its agent's state
// in a few words. Whether a task needs someone, and why, is decided in common/attention.ts.

import type { AgentStatus, BoardTask, SessionView } from "../common/protocol.ts";
import { shortAge, stopWords, toolWords } from "../common/words.ts";

export type LiveKind = "working" | "idle" | "waiting" | "stopped" | "unknown";

export interface TaskLive {
  /** The terminal, by its id: on a board it is named by its tasks, so a banner says nothing more. */
  terminal: string;
  /** What it is doing, in a few words ("working", "idle 12m", "stopped: at capacity"); empty for nothing to say. */
  text: string;
  kind: LiveKind;
  /** More, for the tooltip: the agent's own words. */
  detail?: string;
}

/**
 * The live state of a task's terminal, in a few words; null when the task names none. Whether
 * that leaves the task not moving is for common/attention.ts to say.
 */
export function taskLive(task: BoardTask, session: SessionView | undefined, now: number): TaskLive | null {
  if (!task.session) return null;
  const working = task.status === "wip";
  if (!session) {
    return working
      ? { terminal: task.session, text: "terminal closed", kind: "stopped" }
      : { terminal: task.session, text: "closed", kind: "idle" };
  }
  const terminal = session.id;
  if (session.exited) {
    return working
      ? { terminal, text: "terminal exited", kind: "stopped" }
      : { terminal, text: "exited", kind: "idle" };
  }
  if (session.agent) return agentLive(terminal, session.agent, now);
  if (session.atPrompt) {
    return working
      ? { terminal, text: "not running", kind: "stopped", detail: "Its shell waits at a prompt: nothing runs in it." }
      : { terminal, text: "shell", kind: "idle" };
  }
  return { terminal, text: session.atPrompt === false ? "running" : "", kind: "idle" };
}

/**
 * An agent's state in a few words, as every badge shows it (windows, the board), with how
 * long it has been idle, and what its tool call is, unless `age` is false. What was only read off
 * its screen says so, and a time the server only watched ("idle 3h+") is at least that long.
 */
export function agentLive(terminal: string, agent: AgentStatus, now: number, age = true): TaskLive {
  const detail = agent.detail;
  if (agent.activity === "stopped" || agent.warning) {
    // In the words a card uses, and without a mark.
    return { terminal, text: agent.activity === "stopped" ? stopWords(agent, now) : (agent.warning ?? ""), kind: "stopped", detail };
  }
  if (agent.activity === "waiting") {
    return { terminal, text: `${agent.reason ?? "needs you"}${agent.fromScreen ? " (screen)" : ""}`, kind: "waiting", detail };
  }
  if (agent.activity === "working") {
    const tool = age ? toolWords(agent, now) : "";
    return { terminal, text: tool ? `working · ${tool}` : "working", kind: "working", detail: detail ?? agent.tool?.what };
  }
  if (agent.activity === "idle") {
    const idle = age && agent.since !== undefined && now - agent.since >= 60_000 ? ` ${shortAge(now - agent.since)}${agent.sinceSeen ? "+" : ""}` : "";
    return { terminal, text: `idle${idle}`, kind: "idle", detail };
  }
  // Its own record does not say, and nothing is made up: unknown, and shown unlike any state that is known.
  return { terminal, text: "state unknown", kind: "unknown", detail };
}
