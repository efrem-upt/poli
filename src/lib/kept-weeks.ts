import type { Locale } from "@/i18n/config";
import { formatDate, mondayOf, nowLocal } from "./time";

/**
 * A weekly move applies from one week on. Each earlier week of the class is kept as it was
 * shown, in a row of `occurrence_overrides` like a one-week move, so the calendar, the
 * subscription feed, Google Calendar and attendance marks all read it the same way.
 *
 * Such a row records what it keeps in `kept`. A one-week move the student then makes on that
 * week leaves the record there, so undoing the move goes back to it.
 */
export interface KeptSlot {
  /** Empty when the week showed no session (one the student deleted in Google). */
  newDate: string;
  startMin: number;
  endMin: number;
  /** Null for the published room. */
  room: string | null;
}

export function keptMark({ newDate, startMin, endMin, room }: KeptSlot): string {
  return JSON.stringify([newDate, startMin, endMin, room]);
}

export function keptSlot(row: { kept: string | null }): KeptSlot | null {
  if (!row.kept) return null;
  const [newDate, startMin, endMin, room] = JSON.parse(row.kept) as [string, number, number, string | null];
  return { newDate, startMin, endMin, room };
}

/** How a weekly move names the week it starts in: its Monday, or null when that is this week. */
export function startingWeek(date: string, locale: Locale): string | null {
  const monday = mondayOf(date);
  return monday === mondayOf(nowLocal().date) ? null : formatDate(monday, { day: "numeric", month: "long" }, locale);
}

/** A week still as the weekly move left it, as opposed to one the student then moved on its own. */
export function isKeptWeek(row: KeptSlot & { kept: string | null }): boolean {
  const kept = keptSlot(row);
  return !!kept && row.newDate === kept.newDate && row.startMin === kept.startMin && row.endMin === kept.endMin && row.room === kept.room;
}
