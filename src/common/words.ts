// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// Times and states in a few words, the same on the page and on the command line.

import type { AgentStatus } from "./protocol.ts";

/** A time to come, briefly in the viewer's own way: "22:30" today, "Sat 09:00" another day. */
export function clockTime(at: number, now: number): string {
  const when = new Date(at);
  const time = when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return when.toDateString() === new Date(now).toDateString()
    ? time
    : `${when.toLocaleDateString([], { weekday: "short" })} ${time}`;
}

/** How long ago, briefly: "now", "12m", "3h", "2d". */
export function shortAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** A tool call this long is worth a word on a card: the agent has been in one command, not thinking. */
const LONG_TOOL_MS = 60_000;
/** A turn at work with no tool call ended for this long may be stuck, or thinking: said, not judged. */
const QUIET_TURN_MS = 5 * 60_000;

/**
 * What a working agent's hooks say of the tool call it is in, where that is worth a word: "in
 * Bash 2h" for one that has run a minute or more, "no tool call for 40m" for a turn that has
 * ended none in a while. Empty without hooks, or with nothing to remark.
 */
export function toolWords(agent: AgentStatus, now: number): string {
  if (agent.activity !== "working") return "";
  if (agent.tool) return now - agent.tool.since >= LONG_TOOL_MS ? `in ${agent.tool.name} ${shortAge(now - agent.tool.since)}` : "";
  const last = Math.max(agent.toolAt ?? 0, agent.sinceSeen ? 0 : (agent.since ?? 0));
  return agent.toolAt !== undefined && now - last >= QUIET_TURN_MS ? `no tool call for ${shortAge(now - last)}` : "";
}

/**
 * Why an agent stopped, in the words every surface uses: "stopped: usage limit, until 23:00",
 * and once the time it gave has passed, "stopped: usage limit, lifted".
 */
export function stopWords(agent: AgentStatus, now: number): string {
  const lifts = agent.resetsAt === undefined ? "" : now >= agent.resetsAt ? ", lifted" : `, until ${clockTime(agent.resetsAt, now)}`;
  return `stopped: ${agent.reason ?? "an error"}${lifts}`;
}
