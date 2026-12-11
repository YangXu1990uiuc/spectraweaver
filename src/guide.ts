// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// `spectraweaver guide`: how agents run a board well (DESIGN.md §8.7). It is advice for their
// prompts' sake, from what went wrong in practice; nothing here is enforced. The commands
// themselves are in `spectraweaver board --help`, which stays a reference.

import { fail } from "./cli-args.ts";

export const GUIDE_INDEX = `spectraweaver guide: how to run a task board well

  spectraweaver guide lead     for the agent that coordinates the others
  spectraweaver guide worker   for an agent given a task of a board

The commands and the board's format are in \`spectraweaver board --help\`.
`;

export const GUIDE_LEAD = `spectraweaver guide lead: running a board well

Every time (the rest of this page says why; the commands are in \`spectraweaver board --help\`)
  1. When you start, and after your context is cut: spectraweaver whoami, then
     spectraweaver board status. Read them before you act.
  2. Once: spectraweaver alarm --every 30m.
  3. A worker for a task: spectraweaver new --task ID --cwd DIR -- claude "its first prompt".
  4. Before you end a turn with work still out: spectraweaver wait --board, started with
     your own background run. Nothing else wakes you in time.
  5. A question only the person can answer: board update ID --ask "...", not in your reply.
  6. Work and results go through files. send is only for getting a stopped agent going.

What goes wrong in practice, and what prevents it:

Your tab
  A tab is one team: its board, you, your workers. Other tabs are other teams.
      spectraweaver whoami says which terminal and tab you are. ls lists your tab only, and
      new puts a terminal in it; --all shows the other tabs' terminals, which are not yours:
      do not send to them, close them, or put them on your board. A command that is given
      another tab's terminal says so ("note: ... is in tab ..."), and close refuses it: stop
      and check the id.

Tasks
  One task, one folder, one brief, one report.
      The brief says why the task exists, what is already ruled out, what must not be
      touched, what "done" is as a check someone can run, and how to report. If you cannot
      write that, the task is not ready to hand out. Start the worker on it with its first
      prompt, for its task, so that the task names its terminal from the start:
        spectraweaver new --task T2 --cwd DIR -- claude "run \`spectraweaver guide worker\`, then read tasks/T2/BRIEF.md"
      A task that names no terminal opens none when the person double-clicks it and shows
      no state, though one works on it: board status lists such tasks. Name the terminal of
      one already running with board update T2 --session ID.
  Work and results go through files, not send.
      Text sent to a terminal is typed into its input box, in the middle of whatever a
      person is typing there, and goes off with the person's half-written message. So a
      worker gets its task once, with its first prompt, and you read its REPORT.md. Send
      only to get an agent going again that stopped (at capacity, rate limited, an error)
      and will not look at its files until told to go on.
  A worker's report is a claim, not a fact.
      Before you build on it, open the raw output it rests on and check one number yourself.

The board
  The board lives on the server; a file of it is a copy that goes stale.
      Change single tasks with board update and board rm. To change the plan as a whole:
      board show, edit what it prints, board set that. set refuses a file older than the
      board when it would undo a task changed since (a worker's update, say); --force is for
      when you mean to.
  Have workers mark their own tasks.
      board update ID --status done --note "one line", from the worker's terminal. Then
      wait --board wakes you when one does and says which. It remembers what you last saw:
      what changed, and who stopped, while you were busy with the last wake-up is told at
      the start of your next wait, so nothing is lost between two waits.
  Keep the person's decisions on the board.
      A question only the person can answer goes on its task:
        spectraweaver board update T7 --ask "Download the 27B checkpoint (54 GB)?"
      The board lists it for the person above everything else. Do not carry it in the
      conversation only, and do not start the work it decides while it is open. Once the
      person has answered, close it (--ask "") and put the answer in the note. A new
      direction is such a question; more of an agreed direction is not.
  Workers' questions are on the board too, apart from the person's.
      A worker that needs an answer puts it on its task (--ask). You are woken by it (wait
      --board says "asks the lead"), and ls and board status list those still open under
      "Workers ask the lead". Answer the worker, then
      close the question (--ask ""). One only the person can answer: ask it again yourself,
      and it moves to the person's list. A worker that stopped without asking may have
      asked in its reply all the same: board status shows how the last reply of each
      stopped worker ends.
  A task is done when its "done" check passes, not when a phase of it is over.
      Close what is over: board update ID --status done --close-terminal closes the
      worker's terminal with it. A direction you give up is dropped, with why in its note
      (--status dropped --note "why"): not removed, which loses its record, and not done,
      which it is not. Tasks over for more than a day are put by on the board by themselves.
  A note is one line on where the task stands now. Conclusions go in the report.

Waking up
  Set an alarm, once.
        spectraweaver alarm --every 30m
      Whenever you have sat idle that long, a reminder to patrol is typed into your
      terminal, for ever, whatever you forget: it does not depend on your starting anything
      before you end a turn. It is the backstop; the wait below is what wakes you in time.
      It rests while every task on your board is done, and comes again once one is not.
  Something must wake you.
      An agent that has gone idle wakes only when told to, and so do you. Before you end a
      turn with work still out, start \`spectraweaver wait --board\` with your own background
      run (Claude Code's run_in_background): when it ends you are woken, and it ends when a
      task changes, when a worker stops working on a task in progress, or after 30 minutes
      anyway, whatever the server does meanwhile (it goes on through a restart of the
      server). End a turn without it and nothing will wake you.
  The 30 minutes are your patrol clock.
      When wait returns with status 124 it lists how long each worker has been doing what
      it does. Look at the jobs, not only at the agents: is the pid alive, does the log
      move, is there disk and memory left. A job that hangs keeps its worker working and
      would never wake you; one that died an hour ago costs an hour only if nobody looked.
      Look at the workers' files and replies too (read ID --reply), to catch one going off
      track or one that needs news from another. Then wait again. Wait longer between looks
      with --timeout 2h, never with none.
  Long jobs must close the loop.
      Have workers start long jobs with their own background run: the agent counts as
      working meanwhile ("a shell in background") and is woken when the job ends. A job
      that has to outlive the agent (setsid, nohup) is invisible to it: then the worker also
      starts a watcher with its background run (while kill -0 PID; do sleep 60; done), which
      ends with the job and wakes it, and puts the pid and the log's path in the task's
      note. A worker idle for a minute while its task is in progress, with nothing to wake
      it, is marked in ls ("T26 in progress ⚠") and listed first by board status: find out
      why and set it going again.
  What ls and board status say of a worker is what the worker's own program records.
      Nothing is guessed from its screen. "unknown" means its record does not say: look
      for yourself (read ID --reply, read ID). "idle 3h+" is at least three hours; "(read
      off its screen)" is a dialog seen on its screen that its record does not report:
      likely, not certain. "working 3h, in Bash 2h50m: …" is one tool call that has run
      that long (only where the person installed the agents' hooks): a job, or a hang;
      you know how long it should take. A model shown as "its last reply's; a /model
      since" is not known until the next reply.
  A worker stopped by a usage limit may not go on by itself once the limit lifts.
      When ls says "lifted" (or wait --until lifted returns), send it "continue".
  After your context is cut, look before you act.
      spectraweaver board status prints what waits for the person, the tasks whose terminal
      stopped, and every task with its note and its terminal's state. Read that and your
      own log before anything else. If it says the board's lead is closed (you were started
      again in a new terminal), take the board over: spectraweaver board lead --take.

Jobs
  Stop a job by its pid, never by a pattern.
      pkill -f matches the shell that runs it. Take a job's pid from the note it was written
      in. The "pid" in ls --json is a terminal's shell: to end a terminal, spectraweaver
      close ID.
  Which terminal started a process?
      Every process started in a terminal, setsid and nohup ones too, has
      SPECTRAWEAVER_SESSION_ID=<its id> in its environment (/proc/PID/environ); those still
      attached to it descend from its shell, whose pid ls --json gives.
  One holder at a time for a shared resource, such as a GPU.
      Wrap every use in one lock (flock FILE command), and chain tasks that must run in a
      set order with "after".

Memory
  Log decisions as you make them, with the time from \`date\`, not from memory.
      One append-only file: what you decided and why, what you stopped or started, your own
      mistakes included. Commit it. After your context is cut, it is the only memory that
      is not a summary.
`;

export const GUIDE_WORKER = `spectraweaver guide worker: working on a task of a board

  spectraweaver whoami says which terminal you are, your tab, your task, and where your
      lead (the agent that keeps the board) works. Other tabs are other teams: leave their
      terminals and their files alone, and report where your own lead's brief says.
  Read your brief and the project's rules first. Work only in your task's folder.
  Report in REPORT.md: conclusions first, then the evidence (command, output, path), then
      what is left open. What the lead must decide goes at the very top. Say what
      you changed outside the brief, and what you did not verify.
  Nobody reads your terminal. What you say only in a reply is not said.
      Whenever you stop, for whatever reason, first put where you stand on your task:
        spectraweaver board update ID --note "one line: what is done, what is next"
  When you are done (the brief's "done" check passes, not a phase of it), mark your own
      task, then stop:
        spectraweaver board update ID --status done --note "one line"
      The lead is woken by that and reads your report. Never send into the lead's
      terminal.
  When you need an answer or a go-ahead, never end your turn on the question in your reply
      ("say go and I'll...", "option 1, 2 or 3?"): nobody will see it, and you will sit
      there for days. Put the question on your task, then stop:
        spectraweaver board update ID --status blocked --ask "the question, the options, what you recommend"
      It shows on the board, and the lead is woken by it. Do not guess instead.
  Start a long job with your own background run (Claude Code's run_in_background): you
      count as working meanwhile, and are woken when it ends.
  A job that must outlive you (setsid, nohup) needs a watcher, or nobody will wake you to
      finish the task: start one with your background run that ends when the job does
        while kill -0 PID; do sleep 60; done
      and put the pid and the log's path in your task's note:
        spectraweaver board update ID --note "pid 4242, log run/log, ends about 14:00"
  Stop a job by its pid, never by a pattern: pkill -f matches your own shell.
`;

/** `guide`, `guide lead`, `guide worker`. */
export function cmdGuide(args: string[]): void {
  const [who, extra] = args;
  if (extra !== undefined) fail("usage: spectraweaver guide [lead | worker]");
  if (who === undefined) console.log(GUIDE_INDEX);
  else if (who === "lead") console.log(GUIDE_LEAD);
  else if (who === "worker") console.log(GUIDE_WORKER);
  else fail(`there is a guide for lead and for worker, not for ${JSON.stringify(who)}`);
}
