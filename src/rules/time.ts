import type { Evidence } from "./schema.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The earliest and latest moment a stated date can mean. */
export interface Span {
  lo: number;
  hi: number;
}

export function toSpan(value: string): Span {
  if (value.includes("T")) {
    const moment = Date.parse(value);
    return { lo: moment, hi: moment };
  }
  const day = value.slice(0, 10);
  const zone = value.slice(10);
  if (zone) {
    const lo = Date.parse(`${day}T00:00:00${zone}`);
    return { lo, hi: lo + DAY };
  }
  // Zone unknown: the day starts first at UTC+14 and ends last at UTC-12.
  const midnight = Date.parse(`${day}T00:00:00Z`);
  return { lo: midnight - 14 * HOUR, hi: midnight + 36 * HOUR };
}

export interface Period {
  start: Span;
  end: Span;
}

export type Position = "inside" | "before" | "after" | "gap" | "unclear";

/** Joins renewals, so a date on a renewal day is not treated as an edge. */
export function mergePeriods(items: Pick<Evidence, "period_start" | "period_end">[]): Period[] {
  const periods = items
    .flatMap(({ period_start, period_end }) =>
      period_start && period_end
        ? [{ start: toSpan(period_start), end: toSpan(period_end), days: !period_start.includes("T") && !period_end.includes("T") }]
        : [],
    )
    .sort((a, b) => a.start.lo - b.start.lo || a.end.lo - b.end.lo);
  const merged: typeof periods = [];
  for (const period of periods) {
    const last = merged.at(-1);
    // Receipts write renewals as "Oct 5 / Oct 5" or "Oct 4 / Oct 5".
    const slack = last?.days && period.days ? DAY : 0;
    if (last && period.start.lo <= last.end.lo + slack) {
      if (period.end.lo > last.end.lo) {
        last.end = period.end;
        last.days = period.days;
      }
    } else {
      merged.push({ ...period });
    }
  }
  return merged.map(({ start, end }) => ({ start, end }));
}

export function position(date: Span, periods: Period[]): Position {
  if (periods.some((p) => date.lo >= p.start.hi && date.hi <= p.end.lo)) return "inside";
  const outside = periods.every((p) => date.hi <= p.start.lo || date.lo >= p.end.hi);
  if (!outside || periods.length === 0) return "unclear";
  if (periods.every((p) => date.hi <= p.start.lo)) return "before";
  if (periods.every((p) => date.lo >= p.end.hi)) return "after";
  return "gap";
}

/** True when two statements cannot describe the same moment. */
export const disagree = (a: Span, b: Span): boolean => a.hi < b.lo || b.hi < a.lo;

export const overlap = (a: Period, b: Period): boolean => a.start.hi < b.end.lo && b.start.hi < a.end.lo;
