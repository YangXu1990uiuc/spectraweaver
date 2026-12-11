// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

import { describe, expect, test } from "bun:test";
import { hookEvent } from "../src/common/hook-event.ts";
import type { ScreenText } from "../src/common/protocol.ts";
import { applyHook, type HookState } from "../src/server/hooks.ts";
import {
  backgroundShells,
  claudeModel,
  claudeModelChanged,
  claudeReply,
  claudeStatus,
  claudeStop,
  codexModel,
  codexReply,
  codexStatus,
  codexTurn,
  dialogShown,
  dialogText,
  limitResets,
} from "../src/server/status.ts";

const NOW = 1_800_000_000_000;

function screen(lines: string[], quietMs = 10_000): ScreenText {
  return { session: "s", cols: 100, rows: 30, lines, altScreen: true, bracketedPaste: true, lastOutputAt: NOW - quietMs };
}

const user = (content: unknown) => ({ type: "user", message: { role: "user", content } });
const reply = (text: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const apiError = (error: string, text: string) => ({ ...reply(text), isApiErrorMessage: true, error });

describe("Claude Code", () => {
  test("since when it has idled, waited or run a shell in the background is as it recorded", () => {
    const at = NOW - 97 * 3_600_000;
    expect(claudeStatus({ status: "idle", statusUpdatedAt: at }, [user("hi"), reply("hello")], null, NOW)).toEqual({ activity: "idle", since: at });
    expect(claudeStatus({ status: "shell", statusUpdatedAt: at }, [], null, NOW)).toEqual({
      activity: "working",
      reason: "a shell in background",
      since: at,
    });
    expect(claudeStatus({ status: "waiting", statusUpdatedAt: at }, [], null, NOW)?.since).toBe(at);
    // A turn at work has no such time: it is written again while the turn goes on.
    expect(claudeStatus({ status: "busy", statusUpdatedAt: at }, [], null, NOW)).toEqual({ activity: "working" });
    // A time to come is no time.
    expect(claudeStatus({ status: "idle", statusUpdatedAt: NOW + 1000 }, [], null, NOW)).toEqual({ activity: "idle" });
  });

  test("its registry says whether it works, idles or waits", () => {
    expect(claudeStatus({ status: "busy" }, [], null, NOW)).toEqual({ activity: "working" });
    expect(claudeStatus({ status: "idle" }, [user("hi"), reply("hello")], null, NOW)).toEqual({ activity: "idle" });
    expect(claudeStatus({ status: "waiting", waitingFor: "dialog open" }, [], null, NOW)).toEqual({
      activity: "waiting",
      reason: "needs you",
    });
    expect(claudeStatus({ status: "waiting", waitingFor: "input needed" }, [], null, NOW)?.reason).toBe("needs input");
    // As Claude Code 2.1.330 reports a permission prompt.
    expect(claudeStatus({ status: "waiting", waitingFor: "permission prompt" }, [], null, NOW)?.reason).toBe("needs approval");
  });

  test("a turn an API error ended is a stop, with the kind of error", () => {
    const cases: Array<[string, string, string]> = [
      ["overloaded", "API Error: Repeated 529 Overloaded errors. The API is at capacity", "at capacity"],
      ["rate_limit", "API Error: Rate limited", "rate limited"],
      ["billing_error", "Claude usage limit reached", "usage limit"],
      ["server_error", "API Error: 500", "API unavailable"],
      ["authentication_failed", "Please run /login", "login needed"],
      ["invalid_request", "API Error: prompt is too long: 210000 tokens", "context full"],
      ["invalid_request", "API Error: Claude Opus's safeguards flagged this message", "safety block"],
      ["unknown", "API Error: something new", "API error"],
    ];
    for (const [error, text, reason] of cases) {
      expect(claudeStatus({ status: "idle" }, [user("go"), apiError(error, text)], null, NOW)).toEqual({
        activity: "stopped",
        reason,
        detail: text,
      });
    }
  });

  test("the error must end the turn: a prompt typed after it, or a cut-off reply, is no stop", () => {
    expect(claudeStop([apiError("overloaded", "API Error"), user("try again")])).toBeNull();
    expect(claudeStop([user("go"), apiError("max_output_tokens", "API Error: max tokens")])).toBeNull();
    // Lines that are not turns (titles, summaries) do not hide the error.
    expect(claudeStop([user("go"), apiError("rate_limit", "x"), { type: "ai-title", aiTitle: "t" }])?.reason).toBe(
      "rate limited",
    );
  });

  test("waiting and working come before an old error; idle comes after it", () => {
    const stopped = [user("go"), apiError("overloaded", "API Error: overloaded")];
    expect(claudeStatus({ status: "busy" }, stopped, null, NOW)?.activity).toBe("working");
    expect(claudeStatus({ status: "waiting" }, stopped, null, NOW)?.activity).toBe("waiting");
    expect(claudeStatus({ status: "idle" }, stopped, null, NOW)?.activity).toBe("stopped");
  });

  test("its own classification of a blocked turn counts as a stop", () => {
    expect(claudeStatus({ status: "idle", tempo: "blocked", needs: "rate limited — wait and retry" }, [], null, NOW)).toEqual({
      activity: "stopped",
      reason: "rate limited — wait and retry",
      detail: undefined,
    });
  });

  test("where its own record says nothing, nothing is made up from the screen", () => {
    // It was: printing in the last three seconds is working, quiet with an error on the screen is stopped, else idle.
    expect(claudeStatus({}, [], screen(["> fix it", "API Error: 529 overloaded"]), NOW)).toBeNull();
    expect(claudeStatus(null, [], screen(["working…"], 100), NOW)).toBeNull();
    expect(claudeStatus(null, null, null, NOW)).toBeNull();
    // An error the transcript records is a stop whatever the registry lacks.
    expect(claudeStatus({}, [user("hi"), apiError("overloaded", "API Error: Overloaded")], null, NOW)?.reason).toBe("at capacity");
  });

  test("the screen does not overrule the registry: an idle agent whose reply ends on a question is idle", () => {
    // Read as "waiting: needs you" before: the question in the reply, and "❯ " of the prompt echoed above it.
    const ended = screen([
      "❯ tidy up the build scripts",
      "● I found three scripts that are unused. Removing them changes the release job.",
      "  Do you want to proceed?",
      "─".repeat(100),
      "❯",
      "─".repeat(100),
      "  ⏸ manual mode on · ? for shortcuts",
    ]);
    expect(claudeStatus({ status: "idle", statusUpdatedAt: NOW - 3_600_000 }, [user("tidy up"), reply("Do you want to proceed?")], ended, NOW)).toEqual({
      activity: "idle",
      since: NOW - 3_600_000,
    });
    // Nor does a status line that counts shells turn idle into working: the registry says "shell" when one runs.
    const footer = screen(["● started", "─".repeat(100), "❯", "─".repeat(100), "  ⏸ manual mode on · 2 shells · ↓ to manage"]);
    expect(claudeStatus({ status: "idle" }, [], footer, NOW)).toEqual({ activity: "idle" });
  });

  test("a dialog before its first prompt, which its registry does not report, is read off the screen and marked so", () => {
    const trust = screen([" Quick safety check: Is this a project you created or one you trust?", " ❯ No, exit", "   Yes, I trust this folder", " Enter to confirm · Esc to cancel"]);
    // Only while the conversation has no file yet: then nothing it said can be on the screen.
    expect(claudeStatus({ status: "idle" }, null, trust, NOW)).toEqual({
      activity: "waiting",
      reason: "needs you",
      detail: "Quick safety check: Is this a project you created or one you trust?",
      fromScreen: true,
    });
    expect(claudeStatus(null, null, trust, NOW)?.fromScreen).toBe(true);
    expect(claudeStatus({ status: "idle" }, [user("hi"), reply("hello")], trust, NOW)).toEqual({ activity: "idle" });
  });

  test("its hooks say what its files lack: since when a turn runs, how many shells, the error's kind", () => {
    const told = (...events: object[]) => {
      let state: HookState | undefined;
      let at = NOW - 60 * 60_000;
      for (const payload of events) state = applyHook(state, hookEvent("claude", payload)!, (at += 60_000));
      return state;
    };
    const begun = told({ hook_event_name: "UserPromptSubmit", session_id: "c1", prompt: "go" });
    expect(claudeStatus({ status: "busy" }, [], null, NOW, begun)).toEqual({ activity: "working", since: NOW - 59 * 60_000 });
    expect(claudeStatus({ status: "busy" }, [], null, NOW)).toEqual({ activity: "working" });
    const shells = told(
      { hook_event_name: "UserPromptSubmit", session_id: "c1" },
      { hook_event_name: "Stop", session_id: "c1", background_tasks: [{ type: "shell", status: "running" }, { type: "shell", status: "running" }, { type: "shell", status: "completed" }] },
    );
    expect(claudeStatus({ status: "shell" }, [], null, NOW, shells)?.reason).toBe("2 shells in background");
    // A turn an error ended: the hook names its kind, with the agent's words and when the limit lifts.
    const failed = told(
      { hook_event_name: "UserPromptSubmit", session_id: "c1" },
      { hook_event_name: "StopFailure", session_id: "c1", error: "rate_limit", last_assistant_message: "You've hit your 5-hour limit · resets in 2 hours" },
    );
    expect(claudeStatus({ status: "idle", statusUpdatedAt: NOW - 58 * 60_000 }, [], null, NOW, failed)).toEqual({
      activity: "stopped",
      reason: "usage limit",
      detail: "You've hit your 5-hour limit · resets in 2 hours",
      resetsAt: NOW - 58 * 60_000 + 2 * 3_600_000,
      since: NOW - 58 * 60_000,
    });
    // One that went on since (a prompt after the error) is no stop: the registry's idle is later.
    expect(claudeStatus({ status: "idle", statusUpdatedAt: NOW - 60_000 }, [], null, NOW, failed)).toEqual({ activity: "idle", since: NOW - 60_000 });
    // What it asks approval for, from the hook, where the registry says it waits.
    const asked = told(
      { hook_event_name: "UserPromptSubmit", session_id: "c1" },
      { hook_event_name: "PermissionRequest", session_id: "c1", tool_name: "Bash", tool_input: { command: "rm -rf build", description: "Clean the build" } },
    );
    expect(claudeStatus({ status: "waiting", waitingFor: "permission prompt" }, [], null, NOW, asked)).toEqual({
      activity: "waiting",
      reason: "needs approval",
      detail: "Bash · Clean the build · rm -rf build",
    });
    // A version that writes no status, with hooks: its turns are known all the same.
    expect(claudeStatus({}, [], null, NOW, begun)).toEqual({ activity: "working", since: NOW - 59 * 60_000 });
  });
});

describe("Codex", () => {
  const started = { type: "event_msg", payload: { type: "task_started", turn_id: "1" } };
  const complete = (extra: object = {}) => ({
    type: "event_msg",
    payload: { type: "task_complete", turn_id: "1", last_agent_message: "done", ...extra },
  });

  test("its rollout says whether a turn runs, ended, or ended in an error", () => {
    expect(codexTurn([started])).toEqual({ activity: "working" });
    expect(codexTurn([started, complete()])).toEqual({ activity: "idle" });
    expect(codexTurn([started, complete({ last_agent_message: null, error: { message: "Selected model is at capacity.", codex_error_info: "server_overloaded" } })])).toEqual({
      activity: "stopped",
      reason: "at capacity",
      detail: "Selected model is at capacity.",
    });
    const kinds: Array<[unknown, string]> = [
      ["usage_limit_exceeded", "usage limit"],
      ["cyber_policy", "safety block"],
      ["context_window_exceeded", "context full"],
      [{ response_too_many_failed_attempts: { http_status_code: 502 } }, "connection failed"],
      ["something_new", "error"],
    ];
    for (const [info, reason] of kinds) {
      expect(codexTurn([complete({ error: { message: "m", codex_error_info: info } })])?.reason).toBe(reason);
    }
    expect(codexTurn([{ type: "event_msg", payload: { type: "turn_aborted", reason: "interrupted" } }])).toEqual({
      activity: "idle",
      reason: "interrupted",
    });
    expect(codexTurn([{ type: "session_meta", payload: {} }])).toBeNull();
  });

  test("since when a turn has run or been over is as the rollout recorded", () => {
    const at = NOW - 3 * 3_600_000;
    const timestamp = new Date(at).toISOString();
    expect(codexStatus([{ timestamp, type: "event_msg", payload: { type: "task_started" } }], null, NOW)).toEqual({ activity: "working", since: at });
    expect(
      codexStatus([{ timestamp, type: "event_msg", payload: { type: "task_complete", last_agent_message: "done" } }], null, NOW),
    ).toEqual({ activity: "idle", since: at });
  });

  test("an approval prompt, which it does not record, is read off the screen in the middle of a turn, and marked so", () => {
    const approval = screen([
      "Would you like to run the following command?",
      "  $ rm -rf build",
      "› 1. Yes, proceed (y)",
      "  3. No, and tell Codex what to do differently (esc)",
    ]);
    expect(codexStatus([started], approval, NOW)).toEqual({
      activity: "waiting",
      reason: "needs approval",
      detail: "Would you like to run the following command? · $ rm -rf build",
      fromScreen: true,
    });
    // With its hooks, the agent itself said it asked: the screen only shows the prompt is still up.
    let hook: HookState | undefined;
    for (const payload of [
      { hook_event_name: "UserPromptSubmit", session_id: "x", model: "gpt-5.3-codex" },
      { hook_event_name: "PermissionRequest", session_id: "x", tool_name: "Bash", tool_input: { command: "rm -rf build" } },
    ]) {
      hook = applyHook(hook, hookEvent("codex", payload)!, NOW - 5000);
    }
    expect(codexStatus([started], approval, NOW, hook)).toEqual({ activity: "waiting", reason: "needs approval", detail: "Bash · rm -rf build" });
    // Answered, and the command runs on: no prompt on the screen, so it works, whatever was asked before.
    expect(codexStatus([started], screen(["• Running rm -rf build"]), NOW, hook)).toEqual({ activity: "working" });
  });

  test("the words of a prompt elsewhere on the screen are no prompt", () => {
    // A working Codex showing a diff of this very file read as "needs approval" before.
    const diff = screen(["+    question: /Would you like to run the following command/,", "+    choices: /Yes, proceed|Yes, just this once/,", "• Working (12s)"]);
    expect(codexStatus([started], diff, NOW)).toEqual({ activity: "working" });
    // The question quoted in a reply, and a turn that is over: idle, whatever the screen shows.
    expect(codexStatus([started, complete()], screen(["He asked: Would you like to run the following command?"]), NOW)).toEqual({ activity: "idle" });
    const stale = screen(["Would you like to run the following command?", "› 1. Yes, proceed (y)"]);
    expect(codexStatus([started, complete()], stale, NOW)).toEqual({ activity: "idle" });
    // A prompt scrolled up, with more printed under it since, is over.
    const scrolled = screen(["Would you like to run the following command?", "› 1. Yes, proceed (y)", ...Array.from({ length: 6 }, (_, i) => `output ${i}`)]);
    expect(codexStatus([started], scrolled, NOW)).toEqual({ activity: "working" });
  });

  test("its warnings, which it does not record: a line of its own at the bottom, not the words in a reply", () => {
    const warned = screen(["⚠ Warning: Your account was flagged for potentially high-risk cyber activity"], 100);
    expect(codexStatus([started], warned, NOW)).toEqual({ activity: "working", warning: "cyber flag" });
    const quoted = screen(["• The docs say an account can be flagged for potentially high-risk cyber activity."], 100);
    expect(codexStatus([started], quoted, NOW)).toEqual({ activity: "working" });
  });

  test("without a rollout, or with a turn that ended and said nothing, nothing is guessed from the screen", () => {
    const silent = [started, { type: "event_msg", payload: { type: "task_complete", last_agent_message: null } }];
    // Read as "stopped: usage limit" before, from words on the screen.
    expect(codexStatus(silent, screen(["■ You've hit your usage limit. Upgrade to Pro"]), NOW)).toEqual({ activity: "idle" });
    expect(codexStatus(null, screen(["• Working (3s)"], 100), NOW)).toBeNull();
    // A session in which no turn has begun sits at its prompt: its rollout, read from its first line, says so.
    expect(codexStatus([{ type: "session_meta", payload: { id: "x" } }], null, NOW)).toEqual({ activity: "idle" });
    expect(codexStatus([{ type: "response_item", payload: {} }], null, NOW)).toBeNull();
  });
});

describe("a dialog on the screen", () => {
  test("is a run of options at the bottom, one of them the agent's own choice, under its question", () => {
    expect(dialogShown("claude", ["Do you want to proceed?", "❯ 1. Yes", "  2. No"])).toEqual({ reason: "needs you", detail: "Do you want to proceed?" });
    expect(dialogShown("claude", ["● All done. Do you want to proceed?", "─".repeat(100), "❯ and then run the tests", "─".repeat(100)])).toBeUndefined();
    expect(dialogShown("codex", ["Would you like to run the following command?", "  $ ls", "› 1. Yes, proceed (y)", "  2. No, and tell Codex what to do differently (esc)", "Press enter to confirm"])?.reason).toBe(
      "needs approval",
    );
    expect(dialogShown("codex", ["nothing here", "›"])).toBeUndefined();
  });
});

describe("a shell in the background", () => {
  // As Claude Code 2.1.330 shows it: its registry says "shell", its status line counts them.
  const footer = (part: string) => screen(["● started", "─".repeat(100), "❯", "─".repeat(100), `  ⏸ manual mode on · ${part} · ↓ to manage`]);

  test("an agent idle with a shell still running counts as working: it carries on by itself", () => {
    expect(claudeStatus({ status: "shell" }, [], footer("1 shell"), NOW)).toEqual({ activity: "working", reason: "a shell in background" });
    expect(claudeStatus({ status: "shell" }, [], footer("5 shells"), NOW)).toEqual({ activity: "working", reason: "5 shells in background" });
    expect(claudeStatus({ status: "shell" }, [], null, NOW)).toEqual({ activity: "working", reason: "a shell in background" });
    expect(claudeStatus({ status: "idle" }, [], footer("? for shortcuts"), NOW)).toEqual({ activity: "idle" });
  });

  test("only the status line counts, not words in the conversation", () => {
    expect(backgroundShells(["● I started 3 shells for the tests", "─".repeat(100), "❯", "  ⏸ manual mode on · ? for shortcuts"])).toBe(0);
    expect(backgroundShells(["  ⏵⏵ auto mode on · 1 shell · esc to interrupt · ↓ to manage", "", ""])).toBe(1);
  });
});

describe("what a waiting agent asks", () => {
  // As Claude Code 2.1.330 draws them, below the conversation.
  const rule = "─".repeat(110);
  const dashes = "╌".repeat(110);
  const permission = [
    "❯ Use the Bash tool to run exactly this command: touch /tmp/x . Do nothing else.",
    "● Creating empty test file at /tmp/x",
    "  ⎿  $ touch /tmp/x",
    rule,
    " Bash command",
    ' Tip: auto mode handles these prompts for you — choose "switch to auto mode" below',
    " Create empty test file at /tmp/x",
    dashes,
    " touch /tmp/x",
    dashes,
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. Yes, and always allow access to /tmp from this project",
    "   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
    "   4. No",
    " Esc to cancel · Tab to amend",
  ];

  test("a permission prompt: the tool, what it is for, the command, the question", () => {
    expect(dialogText("claude", permission)).toBe("Bash command · Create empty test file at /tmp/x · touch /tmp/x · Do you want to proceed?");
    // The registry says it waits; the screen says for what.
    expect(claudeStatus({ status: "waiting", waitingFor: "permission prompt" }, [], screen(permission), NOW)).toEqual({
      activity: "waiting",
      reason: "needs approval",
      detail: "Bash command · Create empty test file at /tmp/x · touch /tmp/x · Do you want to proceed?",
    });
  });

  test("the folder trust dialog, joined again where it wrapped its own lines", () => {
    const trust = [
      "bash-5.2$ claude",
      rule,
      " Accessing workspace:",
      " /tmp/work",
      " Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open",
      " source project, or work from your team).",
      " Security guide",
      " ❯ No, exit",
      "   Yes, I trust this folder",
      " Enter to confirm · Esc to cancel",
    ];
    expect(dialogText("claude", trust)).toBe(
      "Accessing workspace: /tmp/work · Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team).",
    );
  });

  test("Codex's approval: its question and the command", () => {
    const lines = ["you: clean up", "Reason: stale files", "Would you like to run the following command?", "  $ rm -rf build", "› 1. Yes, proceed (y)", "  3. No (esc)"];
    expect(dialogText("codex", lines)).toBe("Would you like to run the following command? · $ rm -rf build");
  });

  test("a tall screen's blank lines below the dialog do not hide it", () => {
    expect(dialogText("claude", [...permission, ...Array.from({ length: 40 }, () => "")])).toContain("touch /tmp/x");
  });

  test("without options there is no dialog to read", () => {
    expect(dialogText("claude", ["● Done.", rule, "❯", rule])).toBeUndefined();
  });
});

describe("when a limit lifts", () => {
  // 20:05 in Los Angeles on Sunday 22 November 2026.
  const at = Date.parse("2026-11-22T20:05:00-08:00");

  test("Claude Code's clock time, in the zone it names, the next time that comes", () => {
    expect(limitResets("You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)", at)).toBe(Date.parse("2026-11-22T22:30:00-08:00"));
    expect(limitResets("resets 7pm (America/Los_Angeles)", at)).toBe(Date.parse("2026-11-23T19:00:00-08:00"));
    expect(limitResets("resets 3am (Asia/Tokyo)", at)).toBe(Date.parse("2026-11-24T03:00:00+09:00"));
    // A date: this year, or the next once it has passed.
    expect(limitResets("You've hit your weekly limit · resets Nov 28, 9am (America/Los_Angeles)", at)).toBe(Date.parse("2026-11-28T09:00:00-08:00"));
    expect(limitResets("resets Jan 3, 9am (America/Los_Angeles)", at)).toBe(Date.parse("2027-01-03T09:00:00-08:00"));
    // Across the change to summer time.
    expect(limitResets("resets 10am (America/Los_Angeles)", Date.parse("2026-03-07T20:00:00-08:00"))).toBe(Date.parse("2026-03-08T10:00:00-07:00"));
  });

  test("Codex's: a while from when it was written, or a time on this machine's clock", () => {
    expect(limitResets("You've hit your usage limit. Try again in 2 hours 13 minutes.", at)).toBe(at + (2 * 60 + 13) * 60_000);
    expect(limitResets("try again in 3 days", at)).toBe(at + 3 * 86_400_000);
    const local = new Date(at);
    local.setHours(21, 15, 0, 0);
    if (local.getTime() < at - 60_000) local.setDate(local.getDate() + 1);
    expect(limitResets("You've hit your usage limit. Upgrade to Pro or try again at 9:15 PM.", at)).toBe(local.getTime());
  });

  test("words without a time say nothing", () => {
    expect(limitResets("resets 5 things", at)).toBeUndefined();
    expect(limitResets("You've hit your usage limit.", at)).toBeUndefined();
  });

  test("a plan's limit, which Claude Code reports as rate_limit, is a usage limit, and says when it lifts", () => {
    const line = {
      ...apiError("rate_limit", "You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)"),
      timestamp: "2026-11-23T04:05:00.000Z",
    };
    expect(claudeStop([user("go"), line])).toEqual({
      reason: "usage limit",
      detail: "You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)",
      resetsAt: Date.parse("2026-11-22T22:30:00-08:00"),
    });
  });
});

describe("the model, and the latest reply", () => {
  const part = (id: string, content: object, extra: object = {}) => ({
    type: "assistant",
    message: { id, role: "assistant", model: "claude-opus-5-5", content: [content] },
    ...extra,
  });
  const toolResult = { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } };

  test("Claude Code's model is its latest real reply's: its error messages name none", () => {
    const synthetic = { ...apiError("overloaded", "API Error"), message: { role: "assistant", model: "<synthetic>", content: [] } };
    expect(claudeModel([part("m1", { type: "text", text: "hi" }), synthetic])).toBe("claude-opus-5-5");
    expect(claudeModel([part("m1", { type: "text", text: "hi" }, { isSidechain: true })])).toBeUndefined();
    expect(codexModel([{ type: "turn_context", payload: { model: "gpt-5.5-codex" } }, { type: "event_msg", payload: {} }])).toBe("gpt-5.5-codex");
  });

  test("a /model command after its latest reply: the model that reply names is no longer known to be the one in use", () => {
    const from = (model: string) => ({ type: "assistant", message: { role: "assistant", model, content: [{ type: "text", text: "ok" }] } });
    const switched = user("<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>");
    const said = user("<local-command-stdout>Set model to `opus`</local-command-stdout>");
    expect(claudeModelChanged([user("hi"), from("claude-sonnet-5-5")])).toBe(false);
    expect(claudeModelChanged([user("hi"), from("claude-sonnet-5-5"), switched, said])).toBe(true);
    // Once it has answered again, its reply says which model it is.
    expect(claudeModelChanged([from("claude-sonnet-5-5"), switched, said, user("go on"), from("claude-opus-5-5")])).toBe(false);
    expect(claudeModel([from("claude-sonnet-5-5"), switched, said, user("go on"), from("claude-opus-5-5")])).toBe("claude-opus-5-5");
  });

  test("Claude Code's reply: the text of its latest message, which is several lines sharing an id", () => {
    const finished = [
      part("m0", { type: "text", text: "Looking." }),
      toolResult,
      part("m1", { type: "thinking", thinking: "…" }),
      part("m1", { type: "text", text: "All 54 kernels pass." }, { timestamp: "2026-11-23T04:00:00.000Z" }),
      part("m1", { type: "text", text: "See REPORT.md." }),
    ];
    expect(claudeReply(finished)).toEqual({ text: "All 54 kernels pass.\n\nSee REPORT.md.", at: Date.parse("2026-11-23T04:00:00.000Z") });
    // A turn still running: what it said last before its tool call.
    const running = [...finished, user("next"), part("m2", { type: "text", text: "Checking the runner." }), part("m2", { type: "tool_use", name: "Bash" }), toolResult];
    expect(claudeReply(running)?.text).toBe("Checking the runner.");
    expect(claudeReply([user("hi")])).toBeNull();
  });

  test("Codex's reply: its latest message, however it was recorded", () => {
    const message = (text: string) => ({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } });
    expect(codexReply([message("first"), { type: "event_msg", payload: { type: "agent_message", message: "second" } }])?.text).toBe("second");
    expect(codexReply([{ type: "event_msg", payload: { type: "agent_message", message: "second" } }, message("third")])?.text).toBe("third");
    expect(codexReply([{ type: "event_msg", payload: { type: "task_complete", last_agent_message: "done" } }])?.text).toBe("done");
    expect(codexReply([{ type: "session_meta", payload: {} }])).toBeNull();
  });
});
