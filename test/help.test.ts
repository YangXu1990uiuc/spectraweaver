// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BOARD_HELP } from "../src/board-cli.ts";
import { USAGE } from "../src/cli-args.ts";

/** The commands a text names at the start of its lines or of its table's rows: "board update", "ls". */
function commands(text: string, start: RegExp): Set<string> {
  const found = new Set<string>();
  for (const line of text.split("\n")) {
    const match = start.exec(line);
    if (!match) continue;
    const [first, second] = match[1]!.split(/\s+/);
    // A second word that is a subcommand, not an argument: lower case, and not one of a choice.
    const sub = (first === "board" || first === "hooks") && second && /^[a-z]+$/.test(second) ? ` ${second}` : "";
    found.add(`${first}${sub}`);
  }
  return found;
}

test("every command the help names is in the README's table: there is one reference, said twice", () => {
  const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");
  const inHelp = commands(USAGE, /^ {2}spectraweaver ([a-z].*)$/);
  const inReadme = commands(readme, /^\| `spectraweaver ([a-z][^`]*)`/);
  expect(inHelp.size).toBeGreaterThan(20);
  expect([...inHelp].filter((command) => !inReadme.has(command))).toEqual([]);
  // The board's own help and the main one name the same board commands.
  const boardHelp = commands(BOARD_HELP, /^ {2}spectraweaver (board [a-z].*)$/);
  const boardMain = new Set([...inHelp].filter((command) => command.startsWith("board ")));
  expect([...boardHelp].sort()).toEqual([...boardMain].sort());
});
