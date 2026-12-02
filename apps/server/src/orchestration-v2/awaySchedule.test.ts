import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "@effect/vitest";
import {
  isInOvernightCore,
  localDateAndMinutes,
  resolveAwayTimezone,
  shouldAutoOffOnOwnerMessage,
  shouldTriggerScheduledAway,
} from "./awaySchedule.ts";

const state = DEFAULT_SERVER_SETTINGS.awayState;
const schedule = {
  enabled: true,
  startTime: "23:00",
  autoOffAfterTime: "05:00",
  timezone: "Europe/London",
};
const at = DateTime.makeUnsafe;

it("uses the local date the overnight window began on, including across DST", () => {
  const now = at("2026-03-29T01:30:00Z");
  expect(localDateAndMinutes(now, schedule.timezone)).toEqual({ date: "2026-03-29", minutes: 150 });
  expect(shouldTriggerScheduledAway(schedule, state, false, now)).toEqual({
    trigger: true,
    cycleDate: "2026-03-28",
  });
  expect(
    shouldTriggerScheduledAway(
      schedule,
      { ...state, lastScheduledOnDate: "2026-03-28" },
      false,
      now,
    ),
  ).toEqual({ trigger: false });
  expect(shouldTriggerScheduledAway(schedule, state, true, now)).toEqual({ trigger: false });
  expect(isInOvernightCore(schedule, at("2026-03-29T04:00:00Z"))).toBe(false);
  expect(resolveAwayTimezone("not/a-timezone")).toBe(resolveAwayTimezone(""));
});

it("includes the start and excludes the end of a same-day core", () => {
  const sameDay = { ...schedule, startTime: "00:00", timezone: "UTC" };
  expect(shouldTriggerScheduledAway(sameDay, state, false, at("2026-12-02T00:00:00Z"))).toEqual({
    trigger: true,
    cycleDate: "2026-12-02",
  });
  expect(isInOvernightCore(sameDay, at("2026-12-02T05:00:00Z"))).toBe(false);
  expect(
    isInOvernightCore({ ...sameDay, autoOffAfterTime: "00:00" }, at("2026-12-02T00:00:00Z")),
  ).toBe(false);
});

it("protects late-night replies and auto-offs overnight Away on the first morning send", () => {
  const overnight = { ...state, turnedOnAt: "2026-12-02T04:55:00Z" };
  expect(shouldAutoOffOnOwnerMessage(schedule, overnight, true, at("2026-12-02T04:59:00Z"))).toBe(
    false,
  );
  expect(shouldAutoOffOnOwnerMessage(schedule, overnight, true, at("2026-12-02T05:00:00Z"))).toBe(
    true,
  );
  expect(shouldAutoOffOnOwnerMessage(schedule, state, true, at("2026-12-02T05:00:00Z"))).toBe(true);
  expect(shouldAutoOffOnOwnerMessage(schedule, overnight, false, at("2026-12-02T05:00:00Z"))).toBe(
    false,
  );
});

it("gives daytime Away one hour, even after switching off the last scheduled cycle", () => {
  const manual = {
    ...state,
    turnedOnAt: "2026-12-02T14:00:00Z",
    lastOffAt: "2026-12-02T09:00:00Z",
    lastScheduledOnDate: "2026-12-01",
  };
  for (const enabled of [true, false]) {
    expect(
      shouldAutoOffOnOwnerMessage(
        { ...schedule, enabled },
        manual,
        true,
        at("2026-12-02T14:59:59Z"),
      ),
    ).toBe(false);
    expect(
      shouldAutoOffOnOwnerMessage(
        { ...schedule, enabled },
        manual,
        true,
        at("2026-12-02T15:00:00Z"),
      ),
    ).toBe(true);
  }
});
