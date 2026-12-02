// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

import { expect, test } from "bun:test";
import { describeTrips, ms, slowLabel, slowness, type Trip } from "../src/web/round-trip.ts";

const NOW = 1_800_000_000_000;
const trip = (ago: number, total: number, rest: Partial<Trip> = {}): Trip => ({ at: NOW - ago, total, daemon: 1, network: Math.max(0, total - 1), server: 0, page: 0, ...rest });

test("times read as a person says them; a trip is as slow as the slowest thing around it", () => {
  expect([ms(3.6), ms(340), ms(1234), ms(12_400)]).toEqual(["4 ms", "340 ms", "1.2 s", "12 s"]);
  expect(slowness(trip(0, 40))).toBe(40);
  // The page was held between two pings: no ping met it, a key typed then did.
  expect(slowness(trip(0, 4, { page: 2600 }))).toBe(2600);
  expect(slowness(trip(0, 4, { server: 300 }))).toBe(300);
});

test("the tooltip says where the time of the last trip went, and of the slowest recent one", () => {
  expect(describeTrips([], NOW)).toEqual([]);
  expect(describeTrips([trip(0, 4.2, { daemon: 1.4, network: 2.8, server: 3, page: 12 })], NOW)).toEqual([
    "A key's way to the daemon and back: 4 ms (daemon 1 ms, network about 3 ms)",
    "The program in the terminal takes its own time to answer on top.",
  ]);
  const trips = [
    trip(400_000, 2000),
    trip(125_000, 310, { daemon: 300, network: 10 }),
    trip(30_000, 5, { page: 120, server: 25 }),
    trip(0, 4),
  ];
  expect(describeTrips(trips, NOW)).toEqual([
    "A key's way to the daemon and back: 4 ms (daemon 1 ms, network about 3 ms)",
    // The one of 2 s is more than five minutes old.
    "Slowest of the last 5 minutes, 2 min ago: 310 ms (daemon 300 ms, network about 10 ms)",
    "The program in the terminal takes its own time to answer on top.",
  ]);
  expect(describeTrips(trips.slice(2), NOW)[1]).toBe(
    "Slowest of the last 5 minutes, 30 s ago: 5 ms (daemon 1 ms, network about 4 ms); the server was held 25 ms, this page was held 120 ms",
  );
});

test("beside the dot: nothing while the way is quick, the slowest recent trip, or an answer outstanding", () => {
  expect(slowLabel([], NOW, 0)).toBeNull();
  expect(slowLabel([trip(3000, 20), trip(1000, 149)], NOW, 0)).toBeNull();
  expect(slowLabel([trip(3000, 340), trip(1000, 20)], NOW, 0)).toBe("340 ms");
  expect(slowLabel([trip(3000, 4, { page: 2600 })], NOW, 0)).toBe("2.6 s");
  // Ten seconds on it is no longer news.
  expect(slowLabel([trip(11_000, 340), trip(1000, 20)], NOW, 0)).toBeNull();
  // An answer still out counts as it grows.
  expect(slowLabel([trip(1000, 20)], NOW, 900)).toBe("900 ms");
  expect(slowLabel([trip(1000, 20)], NOW, 6200)).toBe("no answer for 6.2 s");
});
