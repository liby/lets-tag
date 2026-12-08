import calendarData from "./periods.json" with { type: "json" };

/**
 * Esports periods that labels are computed in, as `periods.json` lists them: each period's start date and the end of
 * the last one. Dates are approximate: LPL splits, MSI and Worlds shift from year to year, so the boundaries are rounded
 * to the nearest week, in Beijing time. Extend the file before the last period ends; dates outside it fall into a
 * per-year catch-all.
 */
export interface Calendar {
  periods: { name: string; start: string }[];
  end: string;
}

const BEIJING_SEC = 8 * 3600;

function beijingMidnight(date: string): number {
  const sec = Date.parse(`${date}T00:00:00+08:00`) / 1000;
  // Date.parse rolls 2026-02-30 over into March instead of rejecting it.
  if (Number.isNaN(sec) || new Date((sec + BEIJING_SEC) * 1000).toISOString().slice(0, 10) !== date) throw new Error(`periods: invalid date ${date}`);
  return sec;
}

/**
 * The period lookup for `calendar`, which must be in order: starts strictly increasing, the end after the last start.
 * A period is returned as its key, unix seconds that later periods exceed.
 */
export function periodLookup(calendar: Calendar): (unixSec: number) => number {
  const starts = calendar.periods.map((p) => beijingMidnight(p.start));
  const end = beijingMidnight(calendar.end);
  if (starts.length === 0 || [...starts, end].some((t, i, all) => i > 0 && t <= all[i - 1]!)) throw new Error("periods: dates out of order");
  return (unixSec) => {
    if (unixSec >= starts[0]! && unixSec < end) {
      let i = starts.length - 1;
      while (starts[i]! > unixSec) i--;
      return starts[i]!;
    }
    const year = new Date((unixSec + BEIJING_SEC) * 1000).getUTCFullYear();
    // Past the end, the catch-all of the end's own year still has to sort after the periods that year.
    const yearStart = Date.UTC(year, 0, 1) / 1000;
    return unixSec >= end ? Math.max(yearStart, end) : yearStart;
  };
}

export const periodOf = periodLookup(calendarData);
