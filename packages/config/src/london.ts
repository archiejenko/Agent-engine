/**
 * Core build Phase 3 (Archie's decision T3, 2026-12-13): wall-clock time in a named time zone, without
 * any library. The cron runs in UTC; Archie lives in London, where the clock moves twice a year. Every
 * "22:00", "07:00", "08:00" or "09:00" in the Telegram rules means London time, worked out here.
 *
 * Uses only Intl.DateTimeFormat, which both Node and Cloudflare Workers support with time zones.
 */

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23
  minute: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(tz, f);
  }
  return f;
}

/** The wall-clock date and time in `tz` at this instant. */
export function zonedParts(at: Date, tz: string): ZonedParts {
  const p: Record<string, number> = {};
  for (const x of formatter(tz).formatToParts(at))
    if (x.type !== "literal") p[x.type] = Number(x.value);
  return {
    year: p.year as number,
    month: p.month as number,
    day: p.day as number,
    hour: (p.hour as number) % 24,
    minute: p.minute as number,
  };
}

/** "YYYY-MM-DD" of the wall-clock date in `tz` (e.g. the London date the digest belongs to). */
export function zonedDate(at: Date, tz: string): string {
  const p = zonedParts(at, tz);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** How far `tz` is ahead of UTC at this instant, in milliseconds (London: 0 in winter, 1 h in summer). */
function offsetMs(at: Date, tz: string): number {
  const p = zonedParts(at, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return asUtc - Math.floor(at.getTime() / 60_000) * 60_000;
}

/**
 * The instant when the wall clock in `tz` shows this date and time. Day overflow is allowed (day 32
 * rolls into the next month), which is how "tomorrow at 09:00" is asked for.
 */
export function zonedTimeToUtc(
  tz: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute = 0,
): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = guess - offsetMs(new Date(guess), tz);
  // Near a clock change the offset at the guess can differ from the offset at the answer: try again.
  const second = guess - offsetMs(new Date(first), tz);
  return new Date(second);
}

export interface NightWindow {
  time_zone: string;
  /** Night starts at this hour (inclusive), e.g. 22. */
  start_hour: number;
  /** Night ends at this hour (exclusive), e.g. 7. */
  end_hour: number;
  /** A deadline that falls in the night moves to this hour the following morning, e.g. 9. */
  extend_to_hour: number;
}

/** Is this instant inside the night window (start_hour ≤ hour, or hour < end_hour, local time)? */
export function inNight(at: Date, w: Pick<NightWindow, "time_zone" | "start_hour" | "end_hour">) {
  const h = zonedParts(at, w.time_zone).hour;
  return w.start_hour > w.end_hour
    ? h >= w.start_hour || h < w.end_hour
    : h >= w.start_hour && h < w.end_hour;
}

/**
 * T3: a decision deadline that would expire between 22:00 and 07:00 London moves to 09:00 London that
 * morning, so nothing times out while Archie is asleep. Only ever moves a deadline LATER; a deadline
 * outside the night is returned unchanged.
 */
export function nightSafeDeadline(deadlineIso: string, w: NightWindow | undefined): string {
  const at = new Date(deadlineIso);
  // No window configured (an older config object built by hand): the deadline stands.
  if (!w || Number.isNaN(at.getTime()) || !inNight(at, w)) return deadlineIso;
  const p = zonedParts(at, w.time_zone);
  // Before midnight: the morning is tomorrow. After midnight: the morning is today.
  const dayShift = p.hour >= w.start_hour ? 1 : 0;
  const moved = zonedTimeToUtc(w.time_zone, p.year, p.month, p.day + dayShift, w.extend_to_hour);
  return moved.getTime() > at.getTime() ? moved.toISOString() : deadlineIso;
}
