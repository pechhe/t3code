import type { AwaySchedule, AwayState } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const MANUAL_AWAY_AUTO_OFF_GRACE_MS = 60 * 60 * 1000;

export function resolveAwayTimezone(timezone: string): string {
  for (const candidate of [timezone, Intl.DateTimeFormat().resolvedOptions().timeZone]) {
    if (!candidate) continue;
    try {
      return new Intl.DateTimeFormat("en", { timeZone: candidate }).resolvedOptions().timeZone;
    } catch {
      // An invalid configured zone does not stop Away from checking the server's local clock.
    }
  }
  return "UTC";
}

export function localDateAndMinutes(now: DateTime.Utc, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: resolveAwayTimezone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(DateTime.toDateUtc(now));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value;
  return {
    date: `${part("year")}-${part("month")}-${part("day")}`,
    minutes: Number(part("hour")) * 60 + Number(part("minute")),
  };
}

const clockMinutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

function scheduleClock(schedule: AwaySchedule, now: DateTime.Utc) {
  const { date, minutes } = localDateAndMinutes(now, schedule.timezone);
  const start = clockMinutes(schedule.startTime);
  const end = clockMinutes(schedule.autoOffAfterTime);
  const inCore =
    start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
  // The previous civil date is calendar arithmetic, not 24 hours before the zoned instant.
  const cycleDate =
    minutes >= start
      ? date
      : DateTime.formatIsoDate(
          DateTime.subtract(DateTime.makeUnsafe(`${date}T00:00:00Z`), { days: 1 }),
        );
  return { inCore, cycleDate };
}

export function isInOvernightCore(schedule: AwaySchedule, now: DateTime.Utc): boolean {
  return scheduleClock(schedule, now).inCore;
}

export function shouldTriggerScheduledAway(
  schedule: AwaySchedule,
  state: AwayState,
  away: boolean,
  now: DateTime.Utc,
): { readonly trigger: true; readonly cycleDate: string } | { readonly trigger: false } {
  if (!schedule.enabled || away) return { trigger: false };
  const { inCore, cycleDate } = scheduleClock(schedule, now);
  return inCore && state.lastScheduledOnDate !== cycleDate
    ? { trigger: true, cycleDate }
    : { trigger: false };
}

export function shouldAutoOffOnOwnerMessage(
  schedule: AwaySchedule,
  state: AwayState,
  away: boolean,
  now: DateTime.Utc,
): boolean {
  if (!away) return false;
  if (schedule.enabled) {
    const { inCore, cycleDate } = scheduleClock(schedule, now);
    if (inCore) return false;
    if (
      state.turnedOnAt === null ||
      isInOvernightCore(schedule, DateTime.makeUnsafe(state.turnedOnAt))
    ) {
      return true;
    }
    if (
      state.lastScheduledOnDate === cycleDate &&
      (state.lastOffAt === null ||
        scheduleClock(schedule, DateTime.makeUnsafe(state.lastOffAt)).cycleDate < cycleDate)
    )
      return true;
  }
  return (
    state.turnedOnAt === null ||
    DateTime.toEpochMillis(now) - DateTime.toEpochMillis(DateTime.makeUnsafe(state.turnedOnAt)) >=
      MANUAL_AWAY_AUTO_OFF_GRACE_MS
  );
}
