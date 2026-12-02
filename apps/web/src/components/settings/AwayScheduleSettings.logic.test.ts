import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_AWAY_SCHEDULE,
  awayScheduleChange,
  awayScheduleIsDefault,
  isClockTime,
  isValidAwayTimezone,
} from "./AwayScheduleSettings.logic";

describe("AwayScheduleSettings.logic", () => {
  it("accepts only 24-hour HH:MM", () => {
    expect(isClockTime("00:00")).toBe(true);
    expect(isClockTime("23:59")).toBe(true);
    expect(isClockTime("24:00")).toBe(false);
    expect(isClockTime("5:00")).toBe(false);
    expect(isClockTime("")).toBe(false);
  });

  it("validates timezones, treating blank as the server's", () => {
    expect(isValidAwayTimezone("")).toBe(true);
    expect(isValidAwayTimezone(" Europe/London ")).toBe(true);
    expect(isValidAwayTimezone("Mars/Olympus")).toBe(false);
  });

  it("patches only the changed field and rejects invalid or unchanged drafts", () => {
    expect(awayScheduleChange(DEFAULT_AWAY_SCHEDULE, { startTime: "22:30" })).toEqual({
      startTime: "22:30",
    });
    expect(awayScheduleChange(DEFAULT_AWAY_SCHEDULE, { timezone: " Europe/London " })).toEqual({
      timezone: "Europe/London",
    });
    expect(awayScheduleChange(DEFAULT_AWAY_SCHEDULE, { startTime: "" })).toBeNull();
    expect(awayScheduleChange(DEFAULT_AWAY_SCHEDULE, { timezone: "Nope" })).toBeNull();
    expect(awayScheduleChange(DEFAULT_AWAY_SCHEDULE, { startTime: "00:00" })).toBeNull();
    expect(awayScheduleChange(DEFAULT_AWAY_SCHEDULE, { startTime: "00:00" }, true)).toEqual({
      startTime: "00:00",
    });
  });

  it("detects the default schedule", () => {
    expect(awayScheduleIsDefault(DEFAULT_AWAY_SCHEDULE)).toBe(true);
    expect(awayScheduleIsDefault({ ...DEFAULT_AWAY_SCHEDULE, enabled: true })).toBe(false);
  });
});
