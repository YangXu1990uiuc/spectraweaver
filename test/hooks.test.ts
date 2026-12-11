// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

import { expect, test } from "bun:test";
import { hookEvent, parseHookEvent } from "../src/common/hook-event.ts";
import { AGENT_HOOKS, hookCommand, hooksIn, withHooks, withoutHooks } from "../src/hook-cli.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionInfo } from "../src/common/protocol.ts";
import { Conversations } from "../src/server/conversations.ts";
import { applyHook, type HookState, runningTool } from "../src/server/hooks.ts";
import { observe } from "../src/server/revival.ts";

const NOW = 1_800_000_000_000;

test("what is passed on of an agent's event: which it is, of which conversation and tool, and nothing it said", () => {
  // As Claude Code 2.1.332 hands them over.
  const pre = hookEvent("claude", {
    session_id: "83ff0f10",
    transcript_path: "/home/me/.claude/projects/p/83ff0f10.jsonl",
    cwd: "/work",
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "bun   test\n --watch", description: "Run the tests" },
    tool_use_id: "toolu_01",
  });
  expect(pre).toEqual({ agent: "claude", name: "PreToolUse", conversation: "83ff0f10", tool: { name: "Bash", id: "toolu_01", what: "Run the tests · bun test --watch" } });
  // A prompt and a reply are the person's and the agent's own: the event says a turn began or ended, not with what.
  const prompt = hookEvent("claude", { session_id: "s", hook_event_name: "UserPromptSubmit", prompt: "the secret plan" });
  expect(JSON.stringify(prompt)).not.toContain("secret");
  const stop = hookEvent("claude", {
    session_id: "s",
    hook_event_name: "Stop",
    last_assistant_message: "All done, here is the key",
    background_tasks: [{ type: "shell", status: "running" }, { type: "agent", status: "running" }],
  });
  expect(stop).toEqual({ agent: "claude", name: "Stop", conversation: "s", shells: 1 });
  // An error's words are the agent's account of why it stopped, and are kept.
  expect(hookEvent("claude", { hook_event_name: "StopFailure", error: "rate_limit", error_details: "429", last_assistant_message: "API Error: Rate limit reached" })).toEqual({
    agent: "claude",
    name: "StopFailure",
    error: "rate_limit",
    message: "API Error: Rate limit reached",
  });
  // A switch names the model it went to; Codex names its model on every event.
  expect(hookEvent("claude", { hook_event_name: "PostModelSwitch", from_model: "claude-sonnet-5", to_model: "claude-opus-5" })?.model).toBe("claude-opus-5");
  expect(hookEvent("codex", { hook_event_name: "Stop", model: "gpt-5.3-codex", last_assistant_message: "ok" })).toEqual({ agent: "codex", name: "Stop", model: "gpt-5.3-codex" });
  expect(hookEvent("claude", { hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "/a/b.ts" }, agent_id: "sub1" })).toMatchObject({ subagent: true, tool: { what: "/a/b.ts" } });
  // Events the server has no use for, and anything that is no event.
  expect(hookEvent("claude", { hook_event_name: "PreCompact" })).toBeNull();
  expect(hookEvent("claude", "nonsense")).toBeNull();
  // What the server is sent is checked again there.
  expect(parseHookEvent(pre)).toEqual(pre);
  expect(parseHookEvent({ agent: "gemini", name: "Stop" })).toBeNull();
  expect(parseHookEvent({ agent: "claude", name: "Nope" })).toBeNull();
  expect(parseHookEvent({ agent: "claude", name: "Stop", shells: -1, tool: "x" })).toEqual({ agent: "claude", name: "Stop" });
});

test("a terminal's hook state follows its agent's events", () => {
  let at = NOW;
  let state: HookState | undefined;
  const tell = (payload: object, agent: "claude" | "codex" = "claude") => {
    state = applyHook(state, hookEvent(agent, { session_id: "c1", ...payload })!, (at += 1000));
    return state;
  };
  tell({ hook_event_name: "SessionStart", source: "startup", model: "claude-sonnet-5" });
  expect(state).toMatchObject({ agent: "claude", conversation: "c1", model: "claude-sonnet-5" });
  expect(state!.turn).toBeUndefined();
  tell({ hook_event_name: "UserPromptSubmit" });
  expect(state!.turn).toEqual({ activity: "working", since: NOW + 2000 });
  // Two tool calls at once, and one of a subagent: the main conversation's oldest is the one it is in.
  tell({ hook_event_name: "PreToolUse", tool_name: "Task", tool_use_id: "t0", agent_id: "sub" });
  tell({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "sleep 600" } });
  tell({ hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "t2", tool_input: { file_path: "a.ts" } });
  expect(runningTool(state!)).toEqual({ name: "Bash", since: NOW + 4000, what: "sleep 600" });
  tell({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "sleep 600" } });
  expect(state!.asked).toEqual({ at: NOW + 6000, tool: "Bash", what: "sleep 600" });
  // A tool call that ended: the approval, if one was asked for, was answered.
  tell({ hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "t2" });
  expect(state!.asked).toBeUndefined();
  expect(state!.toolAt).toBe(NOW + 7000);
  expect(runningTool(state!)?.name).toBe("Bash");
  tell({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: "t1", error: "Exit code 1" });
  expect(runningTool(state!)).toEqual({ name: "Task", since: NOW + 3000, subagent: true });
  tell({ hook_event_name: "PostModelSwitch", from_model: "claude-sonnet-5", to_model: "claude-opus-5" });
  expect(state!.model).toBe("claude-opus-5");
  tell({ hook_event_name: "Stop", background_tasks: [] });
  expect(state).toMatchObject({ turn: { activity: "idle", since: NOW + 10_000 }, shells: 0 });
  expect(state!.tools.size).toBe(0);
  tell({ hook_event_name: "UserPromptSubmit" });
  tell({ hook_event_name: "StopFailure", error: "billing_error", last_assistant_message: "Credit balance is too low" });
  expect(state!.turn).toEqual({ activity: "stopped", since: NOW + 12_000, error: "billing_error", message: "Credit balance is too low" });
  // A tool call seen with no turn known (the server started in the middle of one) is a turn at work.
  state = applyHook(undefined, hookEvent("claude", { session_id: "c1", hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t9" })!, NOW);
  expect(state!.turn).toEqual({ activity: "working", since: NOW });
  // Another conversation in the same terminal (/clear, another agent): nothing of the one before holds.
  const other = applyHook(state, hookEvent("claude", { session_id: "c2", hook_event_name: "PostToolUse", tool_name: "Bash" })!, NOW + 1);
  expect(other).toMatchObject({ conversation: "c2" });
  expect(other!.turn).toBeUndefined();
  // The session ended: nothing is known of it any more.
  expect(applyHook(state, hookEvent("claude", { session_id: "c1", hook_event_name: "SessionEnd", reason: "other" })!, NOW + 2)).toBeUndefined();
});

test("the entries are added to an agent's configuration beside what is there, and taken out again without a trace", () => {
  const command = hookCommand("claude", ["/usr/bin/bun", "/opt/sw/src/cli.ts"]);
  // Outside a SpectraWeaver terminal the shell's own test ends the command before any program starts.
  expect(command).toBe('[ -z "$SPECTRAWEAVER_SESSION_ID" ] || /usr/bin/bun /opt/sw/src/cli.ts hook claude');
  expect(hookCommand("codex", ["/home/me/my tools/spectraweaver"])).toBe(`[ -z "$SPECTRAWEAVER_SESSION_ID" ] || '/home/me/my tools/spectraweaver' hook codex`);
  const theirs = {
    model: "opus",
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./check.sh" }] }],
    },
  };
  const installed = withHooks(theirs, "claude", command) as { model: string; hooks: Record<string, Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>> };
  expect(installed.model).toBe("opus");
  expect(Object.keys(installed.hooks).sort()).toEqual([...AGENT_HOOKS.claude].sort());
  // Theirs stay first; ours run in the background, except at a session's end, which nothing in the background outlives.
  expect(installed.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: "say done" }] }, { hooks: [{ type: "command", command, async: true, timeout: 10 }] }]);
  expect(installed.hooks.PreToolUse![0]).toEqual({ matcher: "Bash", hooks: [{ type: "command", command: "./check.sh" }] });
  expect(installed.hooks.SessionEnd).toEqual([{ hooks: [{ type: "command", command, timeout: 2 }] }]);
  expect(hooksIn(installed)).toEqual({ events: expect.arrayContaining(AGENT_HOOKS.claude), command });
  expect(hooksIn(theirs).events).toEqual([]);
  // Installed twice, or from another copy of the program: one entry an event, the latest.
  const moved = hookCommand("claude", ["/usr/local/bin/spectraweaver"]);
  const again = withHooks(withHooks(installed, "claude", command), "claude", moved) as typeof installed;
  expect(again.hooks.Stop).toHaveLength(2);
  expect(hooksIn(again).command).toBe(moved);
  expect(withoutHooks(again)).toEqual(theirs);
  // A configuration that had no hooks has none afterwards, not an empty list of them.
  expect(withoutHooks(withHooks({ theme: "dark" }, "codex", command))).toEqual({ theme: "dark" });
  expect(Object.keys((withHooks({}, "codex", command) as { hooks: object }).hooks).sort()).toEqual([...AGENT_HOOKS.codex].sort());
});

test("a conversation is named by its file, which both agents hand their hooks", () => {
  // The file's name is what the conversation is resumed by and found by; Codex's own id for the session need not be it.
  const id = "019a0000-0000-7000-8000-00000000000a";
  expect(hookEvent("codex", { hook_event_name: "Stop", session_id: "thr_abc", transcript_path: `/home/me/.codex/sessions/2026/12/11/rollout-2026-12-11T01-02-03-${id.toUpperCase()}.jsonl` })?.conversation).toBe(id);
  expect(hookEvent("claude", { hook_event_name: "Stop", session_id: id, transcript_path: `/home/me/.claude/projects/-work/${id}.jsonl` })?.conversation).toBe(id);
  // No path, or one that names none: the session's id stands in.
  expect(hookEvent("codex", { hook_event_name: "Stop", session_id: "THR_abc" })?.conversation).toBe("thr_abc");
  expect(hookEvent("claude", { hook_event_name: "Stop", session_id: "s1", transcript_path: "/tmp/notes.jsonl" })?.conversation).toBe("s1");
});

test("the conversation an agent named through its hooks is the one a restore resumes, not the newest file in its directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hooked-"));
  try {
    // A Codex whose rollout cannot be found open (another user's, a sandbox): its files do not say which conversation it is on.
    const deps = {
      foreground: () => ({ pid: 999_999_999, argv: ["codex", "--yolo"], isShell: false }),
      processCwd: () => "/work",
      conversations: new Conversations({ claude: dir, codex: dir }),
      dirs: { claude: dir, codex: dir },
    };
    const session = { id: "s1", pid: 999_999_998, cwd: "/work", cols: 80, rows: 24 } as SessionInfo;
    const id = "019a0000-0000-7000-8000-00000000000b";
    expect(observe(session, undefined, new Set(), deps).agent).toEqual({ name: "codex", flags: ["--yolo"], pid: 999_999_999 });
    expect(observe(session, undefined, new Set(), deps, id.toUpperCase()).agent?.conversation).toBe(id);
    // What is no conversation's id is not taken for one.
    expect(observe(session, undefined, new Set(), deps, "thr_abc").agent?.conversation).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
