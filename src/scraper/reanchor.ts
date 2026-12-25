import { and, eq, gte, isNull, or } from "drizzle-orm";
import type { DB } from "@/db";
import { classChanges } from "@/db/schema";
import { entryFinder, meetingsOf } from "@/lib/meetings";
import { nowLocal } from "@/lib/time";

/**
 * Keeps professors' changes on their meetings when an import corrects the timetable. A
 * corrected room becomes the one a change names. A meeting moved to another hour of the
 * same day is followed when one hour is left that the change can mean: same room, same
 * kind of slot. The others are listed on the professor's class page.
 */
export function reanchorChanges(db: DB) {
  const today = nowLocal().date;
  // Still to come: the published day, or the day the class was moved to.
  const pending = db.select().from(classChanges).where(and(isNull(classChanges.revokedAt),
    or(gte(classChanges.date, today), and(eq(classChanges.cancelled, false), gte(classChanges.newDate, today))))).all();
  const on = entryFinder(db);
  const meetings = meetingsOf(db, pending);
  for (const change of pending) {
    const at = on(change);
    const [named] = meetings.get(change.id)!;
    if (named !== undefined) {
      const { room } = at.find((e) => e.id === named)!;
      if (room !== change.publishedRoom) {
        db.update(classChanges).set({ publishedRoom: room }).where(eq(classChanges.id, change.id)).run();
      }
      continue;
    }
    const starts = new Set(at.filter((e) => e.room === change.publishedRoom && e.isSlotOption === change.slotOption).map((e) => e.startMin));
    if (starts.size !== 1) continue;
    const [startMin] = starts;
    // A change already made for the meeting at its new hour stands.
    const taken = pending.some((c) => c.id !== change.id && c.courseKey === change.courseKey && c.groupId === change.groupId
      && c.kind === change.kind && c.studentId === change.studentId && c.date === change.date && c.startMin === startMin
      && c.publishedRoom === change.publishedRoom && c.slotOption === change.slotOption);
    if (taken) continue;
    // A cancellation that names the old hour names the new one; a move keeps the hour chosen for it.
    const asPublished = change.cancelled && change.newDate === change.date && change.newStartMin === change.startMin;
    db.update(classChanges)
      .set({ startMin, ...(asPublished ? { newStartMin: startMin, newEndMin: change.newEndMin + startMin - change.startMin } : {}) })
      .where(eq(classChanges.id, change.id)).run();
  }
}
