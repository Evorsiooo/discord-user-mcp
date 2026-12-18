// Time-of-day windows ("active hours") for watches, evaluated in an IANA time zone.

export interface Window {
  tz: string;
  /** Minutes after local midnight. */
  from: number;
  to: number;
  /** Bit 0 = Monday ... bit 6 = Sunday. */
  days: number;
}

export const DAY_NAMES = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type DayName = (typeof DAY_NAMES)[number];

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", weekday: "short", hour: "2-digit", minute: "2-digit" });
    formatters.set(tz, f);
  }
  return f;
}

export function validTimeZone(tz: string): boolean {
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

export function parseClock(value: string): number | undefined {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
}

export function daysMask(days: readonly DayName[] | undefined): number {
  if (!days || days.length === 0) return 127;
  return days.reduce((mask, d) => mask | (1 << DAY_NAMES.indexOf(d)), 0);
}

function local(tz: string, seconds: number): { minutes: number; day: number } {
  const parts = formatter(tz).formatToParts(new Date(seconds * 1000));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const day = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(get("weekday"));
  return { minutes: Number(get("hour")) * 60 + Number(get("minute")), day };
}

/** Is this moment inside the window? A window whose end is not after its start runs past midnight; equal times mean all day. */
export function inWindow(w: Window, seconds: number): boolean {
  const { minutes, day } = local(w.tz, seconds);
  const on = (d: number) => (w.days & (1 << ((d + 7) % 7))) !== 0;
  if (w.from === w.to) return on(day);
  if (w.from < w.to) return on(day) && minutes >= w.from && minutes < w.to;
  return (minutes >= w.from && on(day)) || (minutes < w.to && on(day - 1));
}

/** First moment (5 minute steps, up to 8 days ahead) at which the window is open; null if never. */
export function nextOpen(w: Window, seconds: number): number | null {
  const start = seconds - (seconds % 300) + 300;
  for (let t = start; t <= seconds + 8 * 86400; t += 300) {
    if (inWindow(w, t)) return t;
  }
  return null;
}

export function describeWindow(w: Window, offSeconds: number) {
  const clock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  return {
    timezone: w.tz,
    from: clock(w.from),
    to: clock(w.to),
    days: DAY_NAMES.filter((_, i) => w.days & (1 << i)),
    outside: offSeconds > 0 ? `checked every ${offSeconds / 60} minutes, notifications held until the window opens` : "not checked; messages are collected when the window opens",
  };
}
