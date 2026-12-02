import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";

export type AwaySchedule = ServerSettings["awaySchedule"];

export const DEFAULT_AWAY_SCHEDULE: AwaySchedule = DEFAULT_SERVER_SETTINGS.awaySchedule;

const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export const isClockTime = (value: string): boolean => CLOCK_TIME.test(value);

/** An empty timezone means the server's own; anything else must be an IANA zone the runtime knows. */
export function isValidAwayTimezone(value: string): boolean {
  const zone = value.trim();
  if (zone === "") return true;
  try {
    Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions();
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns a patch holding only the changed fields, or null when a value is invalid or, outside a
 * mixed scope, unchanged. Sending only the edit keeps other environments' fields intact.
 */
export function awayScheduleChange(
  current: AwaySchedule,
  change: Partial<AwaySchedule>,
  mixed = false,
): Partial<AwaySchedule> | null {
  const patch: Partial<AwaySchedule> = {
    ...change,
    ...(change.timezone === undefined ? {} : { timezone: change.timezone.trim() }),
  };
  if (patch.startTime !== undefined && !isClockTime(patch.startTime)) return null;
  if (patch.autoOffAfterTime !== undefined && !isClockTime(patch.autoOffAfterTime)) return null;
  if (patch.timezone !== undefined && !isValidAwayTimezone(patch.timezone)) return null;
  if (
    !mixed &&
    Object.entries(patch).every(([key, value]) => current[key as keyof AwaySchedule] === value)
  ) {
    return null;
  }
  return patch;
}

export const awayScheduleIsDefault = (schedule: AwaySchedule): boolean =>
  schedule.enabled === DEFAULT_AWAY_SCHEDULE.enabled &&
  schedule.startTime === DEFAULT_AWAY_SCHEDULE.startTime &&
  schedule.autoOffAfterTime === DEFAULT_AWAY_SCHEDULE.autoOffAfterTime &&
  schedule.timezone === DEFAULT_AWAY_SCHEDULE.timezone;

export function browserTimezone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}
