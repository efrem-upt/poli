import { formatDate, formatTimeSlot } from "@/lib/time";
import type { Locale } from "@/i18n/config";

/** Past any term: the teaching functions stop at the term's end themselves. */
export const REST_OF_TERM = "9999-12-31";

/** A real calendar day written as YYYY-MM-DD. */
export function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().startsWith(value);
}

export const termEnd = (s: { endDate: string; examEnd: string | null }) =>
  s.examEnd && s.examEnd > s.endDate ? s.examEnd : s.endDate;

/** Not capitalised: Romanian writes day names small in the middle of a sentence. */
export const shortDate = (date: string, locale: Locale) =>
  formatDate(date, { weekday: "short", day: "numeric", month: "short" }, locale);

/** "Thu, 26 Nov · 14:00–16:00 · A101" */
export const describeSlot = (s: { date: string; startMin: number; endMin: number; room?: string | null }, locale: Locale) =>
  [shortDate(s.date, locale), formatTimeSlot(s.startMin, s.endMin), s.room].filter(Boolean).join(" · ");
