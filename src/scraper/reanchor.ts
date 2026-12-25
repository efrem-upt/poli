import { eq, inArray } from "drizzle-orm";
import type { DB } from "@/db";
import { classChanges, courses, entries, type EntryKind } from "@/db/schema";
import { entryFinder, meetingsOf } from "@/lib/meetings";

/**
 * Keeps professors' changes on their meetings through an import. Call it before the
 * timetables are rewritten, and what it returns afterwards. A change whose meeting is no
 * longer published follows it only onto one the import brought in: at the same hour (a
 * corrected room) or in the same room (another hour of that day), and only when exactly
 * one fits. A meeting that was already published is a different one. The rest are listed
 * on the professor's class page.
 */
export function reanchorer(db: DB): () => void {
  // Withdrawn and past rows too: what students are told, and the weeks behind them, name meetings.
  const rows = db.select().from(classChanges).all();
  if (!rows.length) return () => {};
  const found = meetingsOf(db, rows);
  const held = rows.filter((row) => found.get(row.id)!.length).map((row) => row.id);
  const before = new Set(db.select({ courseKey: courses.key, entry: entries }).from(entries)
    .innerJoin(courses, eq(courses.id, entries.courseId))
    .where(inArray(courses.key, [...new Set(rows.map((row) => row.courseKey))])).all()
    .map(({ courseKey, entry }) => identity(courseKey, entry.kind, entry)));

  return () => {
    const current = db.select().from(classChanges).where(inArray(classChanges.id, held)).all();
    const on = entryFinder(db);
    const meetings = meetingsOf(db, current);
    for (const change of current) {
      if (meetings.get(change.id)!.length) continue;
      const fresh = on(change).filter((e) => e.isSlotOption === change.slotOption
        && (e.startMin === change.startMin || e.room === change.publishedRoom)
        && !before.has(identity(change.courseKey, change.kind, e)));
      const places = new Map(fresh.map((e) => [`${e.startMin}|${e.room ?? ""}`, e]));
      if (places.size !== 1) continue;
      const [{ startMin, room }] = places.values();
      // A cancellation that names the old hour names the new one; a move keeps the hour chosen for it.
      const asPublished = change.cancelled && change.newDate === change.date && change.newStartMin === change.startMin;
      db.update(classChanges)
        .set({
          startMin, publishedRoom: room,
          ...(asPublished ? { newStartMin: startMin, newEndMin: change.newEndMin + startMin - change.startMin } : {}),
        })
        .where(eq(classChanges.id, change.id)).run();
    }
  };
}

/** A weekly meeting as the timetable shows it, whichever groups attend and in whichever weeks. */
const identity = (courseKey: string, kind: EntryKind, e: typeof entries.$inferSelect) =>
  `${courseKey}|${kind}|${e.day}|${e.startMin}|${e.isSlotOption}|${e.room ?? ""}`;
