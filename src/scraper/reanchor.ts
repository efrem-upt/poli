import { and, eq, gte, isNull } from "drizzle-orm";
import type { DB } from "@/db";
import { classChanges, courses, entries, entryGroups, semesters } from "@/db/schema";
import { mondayOf, nowLocal, occursInWeek, weekday } from "@/lib/time";

/**
 * Keeps professors' changes on their sessions when an import moves a class to another
 * hour of the same day. A change is re-pointed only when one hour is left that it can
 * mean; the others are listed on the professor's class page.
 */
export function reanchorChanges(db: DB) {
  const pending = db.select().from(classChanges)
    .where(and(isNull(classChanges.revokedAt), gte(classChanges.date, nowLocal().date))).all();
  for (const change of pending) {
    const rows = db.select({ entry: entries, weeks: semesters.teachingWeeks, start: semesters.startDate, end: semesters.endDate })
      .from(entryGroups)
      .innerJoin(entries, eq(entries.id, entryGroups.entryId))
      .innerJoin(courses, eq(courses.id, entries.courseId))
      .innerJoin(semesters, eq(semesters.id, entries.semesterId))
      .where(and(eq(entryGroups.groupId, change.groupId), eq(courses.key, change.courseKey), eq(entries.kind, change.kind),
        eq(entries.day, weekday(change.date))))
      .all();
    const starts = new Set(rows.flatMap(({ entry, weeks, start, end }) => {
      const index = (JSON.parse(weeks) as string[]).indexOf(mondayOf(change.date));
      const teachingWeek = change.date >= start && change.date <= end && index >= 0 ? index + 1 : null;
      return occursInWeek(entry.weeks, teachingWeek, mondayOf(change.date)) ? [entry.startMin] : [];
    }));
    if (starts.has(change.startMin) || starts.size !== 1) continue;
    const [startMin] = starts;
    // A change already made for the session at its new hour stands.
    const taken = pending.some((c) => c.id !== change.id && c.courseKey === change.courseKey && c.groupId === change.groupId
      && c.kind === change.kind && c.studentId === change.studentId && c.date === change.date && c.startMin === startMin);
    if (taken) continue;
    // A cancellation that names the old hour names the new one; a move keeps the hour chosen for it.
    const asPublished = change.cancelled && change.newDate === change.date && change.newStartMin === change.startMin;
    db.update(classChanges)
      .set({ startMin, ...(asPublished ? { newStartMin: startMin, newEndMin: change.newEndMin + startMin - change.startMin } : {}) })
      .where(eq(classChanges.id, change.id)).run();
  }
}
