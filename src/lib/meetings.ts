import { and, eq } from "drizzle-orm";
import type { DB } from "@/db";
import { courses, entries, entryGroups, semesters, type EntryKind } from "@/db/schema";
import { mondayOf, occursInWeek, weekday } from "./time";

/**
 * Which published meeting a professor's row is about. A row names it as the timetable
 * shows it (class, date, hour, room, and whether it is one of several alternative slots),
 * not by `entries.id`, so a change survives an import. Parallel groups can hold the same
 * class at the same hour, so the hour alone does not name a meeting.
 */

type Entry = typeof entries.$inferSelect;

interface ClassOnDate {
  courseKey: string;
  groupId: number;
  kind: EntryKind;
  date: string;
}

export interface MeetingRef extends ClassOnDate {
  id: number;
  startMin: number;
  publishedRoom: string | null;
  slotOption: boolean;
}

/** Finds the entries of a class on a date, reading the timetable once per class and weekday. */
export function entryFinder(db: DB) {
  const cache = new Map<string, Array<{ entry: Entry; start: string; end: string; last: string; weeks: string[] }>>();
  return ({ courseKey, groupId, kind, date }: ClassOnDate): Entry[] => {
    const day = weekday(date);
    const key = `${groupId}|${courseKey}|${kind}|${day}`;
    let rows = cache.get(key);
    if (!rows) {
      cache.set(key, rows = db.select({ entry: entries, semester: semesters }).from(entryGroups)
        .innerJoin(entries, eq(entries.id, entryGroups.entryId))
        .innerJoin(courses, eq(courses.id, entries.courseId))
        .innerJoin(semesters, eq(semesters.id, entries.semesterId))
        .where(and(eq(entryGroups.groupId, groupId), eq(courses.key, courseKey), eq(entries.kind, kind), eq(entries.day, day)))
        .all()
        .map(({ entry, semester: s }) => ({
          entry, start: s.startDate, end: s.endDate, weeks: JSON.parse(s.teachingWeeks) as string[],
          last: s.examEnd && s.examEnd > s.endDate ? s.examEnd : s.endDate,
        })));
    }
    const monday = mondayOf(date);
    return rows.flatMap(({ entry, start, end, last, weeks }) => {
      if (date < start || date > last) return [];
      const index = date <= end ? weeks.indexOf(monday) : -1;
      return occursInWeek(entry.weeks, index < 0 ? null : index + 1, monday) ? [entry] : [];
    });
  };
}

/**
 * The entries each row is about, by row id. When an import has corrected the room, the row
 * still means the only meeting at its hour. With none, the change no longer applies.
 */
export function meetingsOf(db: DB, rows: MeetingRef[]): Map<number, number[]> {
  const on = entryFinder(db);
  return new Map(rows.map((row) => {
    const at = on(row).filter((e) => e.startMin === row.startMin && e.isSlotOption === row.slotOption);
    const exact = at.filter((e) => e.room === row.publishedRoom);
    const found = exact.length ? exact : at.length === 1 ? at : [];
    return [row.id, found.map((e) => e.id)];
  }));
}
