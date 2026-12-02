// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// How long the way a key travels takes, measured: page → server → daemon and back (DESIGN.md
// §3.5). When typing feels slow, it says where the time went: the daemon, the network, or the
// server or this page being held by other work. What the program in the terminal takes to answer
// is not in it.

/** One ping answered. Times in ms. */
export interface Trip {
  /** When it was answered (ms since the epoch). */
  at: number;
  /** From sending the ping to handling its answer. */
  total: number;
  /** How long the daemon took to answer the server. */
  daemon: number;
  /** What is left of `total` without the daemon's time and what the server and this page held it. */
  network: number;
  /** The longest the server was held by other work in the seconds before, whether or not this ping met it. */
  server: number;
  /** The longest this page was held by other work since the trip before. */
  page: number;
}

/** How slow things were around a trip: a key typed then may have met any of the three. */
export function slowness(trip: Trip): number {
  return Math.max(trip.total, trip.server, trip.page);
}

export const PING_EVERY_MS = 2000;
/** Trips kept: five minutes of them. */
export const TRIPS_KEPT = 150;
/** A way this slow is shown beside the connection's dot, while it is recent. */
export const SLOW_MS = 150;
const RECENT_MS = 10_000;
const KEPT_MS = 5 * 60_000;

export function ms(value: number): string {
  if (value >= 10_000) return `${Math.round(value / 1000)} s`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)} s`;
  return `${Math.round(value)} ms`;
}

/** Holds shorter than this are not worth a line. */
const HELD_WORTH_MS = 20;

function parts(trip: Trip): string {
  const held = [trip.server >= HELD_WORTH_MS ? `the server was held ${ms(trip.server)}` : "", trip.page >= HELD_WORTH_MS ? `this page was held ${ms(trip.page)}` : ""].filter(Boolean);
  return `${ms(trip.total)} (daemon ${ms(trip.daemon)}, network about ${ms(trip.network)})${held.length > 0 ? `; ${held.join(", ")}` : ""}`;
}

/** The lines of the connection dot's tooltip; none before the first answer. */
export function describeTrips(trips: Trip[], now: number): string[] {
  const last = trips.at(-1);
  if (!last) return [];
  const lines = [`A key's way to the daemon and back: ${parts(last)}`];
  const kept = trips.filter((trip) => now - trip.at <= KEPT_MS);
  const worst = kept.reduce<Trip | undefined>((slowest, trip) => (!slowest || slowness(trip) > slowness(slowest) ? trip : slowest), undefined);
  if (worst && worst !== last) {
    const ago = Math.round((now - worst.at) / 1000);
    lines.push(`Slowest of the last 5 minutes, ${ago < 60 ? `${ago} s` : `${Math.round(ago / 60)} min`} ago: ${parts(worst)}`);
  }
  lines.push("The program in the terminal takes its own time to answer on top.");
  return lines;
}

/**
 * What to show beside the dot: the slowest recent way if it was slow, or how long an answer has
 * been outstanding (`waiting`, ms; 0 if none is); null when all is quick.
 */
export function slowLabel(trips: Trip[], now: number, waiting: number): string | null {
  if (waiting >= 2 * PING_EVERY_MS) return `no answer for ${ms(waiting)}`;
  const recent = trips.filter((trip) => now - trip.at <= RECENT_MS);
  const worst = Math.max(waiting, ...recent.map(slowness));
  return worst >= SLOW_MS ? ms(worst) : null;
}
