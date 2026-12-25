import { eq, inArray } from "drizzle-orm";
import type { DB } from "@/db";
import { classChanges, entries } from "@/db/schema";
import { entryFinder, meetingsOf } from "@/lib/meetings";

/**
 * Keeps professors' changes on their meetings through an import. Call it before the
 * timetables are rewritten, and what it returns afterwards. A change whose meeting is no
 * longer published follows it only onto one the import brought in: at the same hour (a
 * corrected room, or a list of alternative slots that shrank to one or grew from it) or in
 * the same room (another hour of that day), and only when exactly one fits. A meeting that
 * its date already showed is a different one. The rest are listed on the professor's
 * class page.
 */
export function reanchorer(db: DB): () => void {
  // Withdrawn and past rows too: what students are told, and the weeks behind them, name meetings.
  const rows = db.select().from(classChanges).all();
  if (!rows.length) return () => {};
  const found = meetingsOf(db, rows);
  const held = rows.filter((row) => found.get(row.id)!.length);
  const on = entryFinder(db);
  const before = new Map(held.map((row) => [row.id, new Set(on({ ...row, groupId: null }).map(shown))]));

  return () => {
    const current = db.select().from(classChanges).where(inArray(classChanges.id, held.map((row) => row.id))).all();
    const now = entryFinder(db);
    const meetings = meetingsOf(db, current);
    for (const change of current) {
      if (meetings.get(change.id)!.length) continue;
      const fresh = now(change).filter((e) => {
        const sameSlot = e.isSlotOption === change.slotOption;
        const sameRoom = e.room === change.publishedRoom;
        return (e.startMin === change.startMin ? sameSlot || sameRoom : sameSlot && sameRoom)
          && !before.get(change.id)!.has(shown(e));
      });
      const places = new Map(fresh.map((e) => [`${e.startMin}|${e.room ?? ""}`, e]));
      if (places.size !== 1) continue;
      const [{ startMin, room, isSlotOption }] = places.values();
      // A cancellation that names the old hour names the new one; a move keeps the hour chosen for it.
      const asPublished = change.cancelled && change.newDate === change.date && change.newStartMin === change.startMin;
      db.update(classChanges)
        .set({
          startMin, publishedRoom: room, slotOption: isSlotOption,
          ...(asPublished ? { newStartMin: startMin, newEndMin: change.newEndMin + startMin - change.startMin } : {}),
        })
        .where(eq(classChanges.id, change.id)).run();
    }
  };
}

/** A meeting as one day of the timetable shows it, whichever groups attend it. */
const shown = (e: typeof entries.$inferSelect) => `${e.startMin}|${e.isSlotOption}|${e.room ?? ""}`;
