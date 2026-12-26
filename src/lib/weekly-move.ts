import "server-only";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { attendance, entries, occurrenceOverrides, semesters, userOverrides } from "@/db/schema";
import type { User } from "./auth";
import { campusDate } from "./calendar-timing";
import { resetGoogleClass, supersedeGoogleMove } from "./google-schedule";
import { isPublicHoliday } from "./holidays";
import { isKeptWeek, keptMark, keptSlot, type KeptSlot } from "./kept-weeks";
import { attendanceOccurrenceKey, eventsBetween, professorChanges, replacedKey, type CalEvent, type Semester } from "./schedule";
import { addDays, isDatedMeeting, mondayOf, nowLocal, occursInWeek, termEnd, weekEnd } from "./time";

/**
 * The one way a weekly day, time or room is saved, for the calendar and for the assistant.
 * The change applies from one week on; the weeks before it stay as they were shown, and so
 * does a later session the student marked attendance for, if its day would change or the
 * mark could not otherwise stay with it.
 *
 * `from`, wherever it is taken, is a date in the first week that changes: the occurrence the
 * student opened. Without it, that is the first week in which the class has not yet begun,
 * neither where it is now nor where it goes.
 */
export interface WeeklyMove {
  day: number;
  startMin: number;
  endMin: number;
  /** Left out: the room stays as it is. Null: the published one. */
  room?: string | null;
}

/** The date a session belongs to, whichever date it is shown on. */
function ownDate(e: CalEvent): string {
  // A single week moved again in Google, even into another week, is still its own week's.
  if (e.rowDate ?? e.originalDate) return (e.rowDate ?? e.originalDate)!;
  const at = e.attendanceOccurrence;
  return at ? campusDate(at.length === 10 ? { date: at } : { dateTime: at }) : e.date;
}

/** The sessions of one class on screen. */
function sessionsOf(user: User, entryId: number, semester: Semester): CalEvent[] {
  return eventsBetween(user, semester.startDate, termEnd(semester)).filter((e) => e.type === "class" && e.entryId === entryId);
}

/** The class as it is shown now, and the first week a weekly move of it would change. */
function lookAt(user: User, entryId: number, move: WeeklyMove, from?: string) {
  const db = getDb();
  const entry = db.select().from(entries).where(eq(entries.id, entryId)).get()!;
  const term = db.select().from(semesters).where(eq(semesters.id, entry.semesterId)).get()!;
  const semester: Semester = { ...term, weeks: JSON.parse(term.teachingWeeks) as string[] };
  const override = db.select().from(userOverrides)
    .where(and(eq(userOverrides.userId, user.id), eq(userOverrides.entryId, entryId))).get();
  const old = {
    day: override?.day ?? entry.day, startMin: override?.startMin ?? entry.startMin,
    endMin: override?.endMin ?? entry.endMin, room: override?.room ?? entry.room,
  };
  const dated = isDatedMeeting(entry.weeks);
  /** The Mondays of the weeks the class is held in. */
  const weeks = dated ? [mondayOf(entry.weeks)] : semester.weeks.filter((monday, i) => occursInWeek(entry.weeks, i + 1, monday));
  const held = (date: string) => !isPublicHoliday(date) && (dated || (date >= semester.startDate && date <= weekEnd(semester.endDate)));
  /** What is on screen, by the week each session belongs to. A professor's sessions are apart. */
  const shown = new Map<string, CalEvent>();
  const sessions = sessionsOf(user, entryId, semester);
  for (const e of sessions) {
    const week = mondayOf(ownDate(e));
    if (!e.changeId && !shown.has(week)) shown.set(week, e);
  }
  const now = nowLocal();
  const ahead = (date: string, startMin: number) => date > now.date || (date === now.date && startMin > now.minutes);
  const first = from ? mondayOf(from) : weeks.find((monday) => {
    const e = shown.get(monday);
    const date = addDays(monday, old.day - 1);
    const next = addDays(monday, move.day - 1);
    // A week with no session now (a holiday on the old day) still counts when the new day is held.
    const notBegun = e || held(date) ? ahead(e?.date ?? date, e?.startMin ?? old.startMin) : held(next);
    return notBegun && ahead(next, move.startMin);
  });
  /** The weeks the student moved on their own: those sessions stay whatever the weekly time is. */
  const once = new Set(rowsOf(user.id, entryId).filter((row) => !isKeptWeek(row)).map((row) => mondayOf(row.date)));
  /** Weeks with a marked session that a move would leave without its mark, or count twice. */
  const marked = new Set<string>();
  for (const e of sessions) {
    if (!e.attendance) continue;
    const monday = mondayOf(ownDate(e));
    const next = addDays(monday, move.day - 1);
    if (e.changeId) {
      // Should the professor withdraw a change that kept the date, the mark needs that date underneath.
      if (e.date === e.originalDate && e.date === addDays(monday, old.day - 1) && e.date !== next) marked.add(monday);
    } else if (shown.get(monday) === e && (e.date !== next
      // On the same day the weekly time takes the session over. It cannot when it has none that week,
      // or when the session was carried here from another date, whose name the mark has.
      || (!once.has(monday) && (!weeks.includes(monday) || !held(next) || ownDate(e) !== next)))) {
      marked.add(monday);
    }
  }
  return { entry, semester, old, weeks, held, shown, first, once, marked };
}

/**
 * Where a weekly move would first be seen: the date of the first session at the new time and the
 * session it takes the place of. `kept` says that it changes a week an earlier weekly move left
 * at its old time. Null when the class has no session left to move.
 */
export function weeklyMoveStart(user: User, entryId: number, move: WeeklyMove, from?: string) {
  const { semester, old, weeks, held, shown, first, once, marked } = lookAt(user, entryId, move, from);
  // A marked week stays as it is.
  const later = first ? weeks.filter((monday) => monday >= first && !marked.has(monday) && held(addDays(monday, move.day - 1))) : [];
  // A week the student moved on its own, or a professor changed, will not show the new time.
  const replaced = professorChanges(user, semester).replaced;
  const week = later.find((monday) => !once.has(monday) && !replaced.has(replacedKey(entryId, monday))) ?? later[0];
  if (!first || !week) return null;
  const e = shown.get(week);
  const was = e && (!e.originalDate || e.kept) ? e : { date: addDays(week, old.day - 1), startMin: old.startMin, endMin: old.endMin };
  const kept = rowsOf(user.id, entryId)
    .some((row) => mondayOf(row.date) >= first && !marked.has(mondayOf(row.date)) && !!keptSlot(row));
  return { date: addDays(week, move.day - 1), was: { date: was.date, startMin: was.startMin, endMin: was.endMin }, kept };
}

/** The single weeks of a class that have a row of their own: moved once, or kept. */
function rowsOf(userId: string, entryId: number) {
  return getDb().select().from(occurrenceOverrides)
    .where(and(eq(occurrenceOverrides.userId, userId), eq(occurrenceOverrides.entryId, entryId))).all();
}

/** Moves the mark on screen for `e` to the name its session has from now on. */
function rekeyMark(userId: string, e: CalEvent, to: string): void {
  const db = getDb();
  const from = attendanceOccurrenceKey(e);
  const named = (key: string) => and(eq(attendance.userId, userId), eq(attendance.seriesKey, e.seriesKey),
    eq(attendance.date, e.date), eq(attendance.occurrenceKey, key));
  const rename = (a: string, b: string) => db.update(attendance).set({ occurrenceKey: b }).where(named(a)).run();
  // No mark under the present name: one already under the new name shows again as it is.
  if (!db.select().from(attendance).where(named(from)).get()) return;
  // Marked before Google moved the series and again after: the two marks trade names.
  rename(to, "swap");
  rename(from, to);
  rename("swap", from);
}

export function saveWeeklyMove(user: User, entryId: number, move: WeeklyMove, from: string | undefined,
  /** What of the move replaces the student's own changes to the class in Google Calendar. */
  google: Parameters<typeof supersedeGoogleMove>[2]): void {
  const db = getDb();
  db.transaction(() => {
    const { entry, semester, old, weeks, held, shown, first, marked } = lookAt(user, entryId, move, from);
    // With no session left to move, every week is an earlier one.
    const changes = (monday: string) => !!first && monday >= first && !marked.has(monday);
    // No room of its own means the published one, so a corrected room still reaches these weeks.
    const own = (room: string | null) => (room === entry.room ? null : room);
    const oldSlot = (monday: string): KeptSlot => {
      const date = addDays(monday, old.day - 1);
      return { newDate: held(date) ? date : "", startMin: old.startMin, endMin: old.endMin, room: own(old.room) };
    };
    const rows = rowsOf(user.id, entryId);
    for (const row of rows) {
      const where = eq(occurrenceOverrides.id, row.id);
      const monday = mondayOf(row.date);
      if (!changes(monday)) {
        // The student's own one-week move of an earlier week: undoing it goes back to the old time.
        if (!keptSlot(row)) db.update(occurrenceOverrides).set({ kept: keptMark(oldSlot(monday)) }).where(where).run();
      } else if (isKeptWeek(row)) {
        // Kept by an earlier weekly move that started later than this one does.
        db.delete(occurrenceOverrides).where(where).run();
      } else if (keptSlot(row)) {
        db.update(occurrenceOverrides).set({ kept: null }).where(where).run();
      }
    }

    const taken = new Set(rows.map((row) => mondayOf(row.date)));
    const replaced = professorChanges(user, semester).replaced;
    // A series moved in Google can also show in weeks the timetable does not teach: those stay too.
    for (const monday of new Set([...weeks, ...shown.keys()])) {
      if (changes(monday) || taken.has(monday)) continue;
      const e = shown.get(monday);
      const was = addDays(monday, old.day - 1);
      if (!e && !held(was) && !held(addDays(monday, move.day - 1))) continue;
      // A professor's change, or the class being off the timetable, only covers the week: what
      // is underneath stays. Otherwise a week that shows nothing keeps showing nothing.
      const covered = !shown.size || replaced.has(replacedKey(entryId, was));
      const slot: KeptSlot = e
        ? { newDate: e.date, startMin: e.startMin, endMin: e.endMin, room: own(e.room) }
        : { ...oldSlot(monday), ...(covered ? {} : { newDate: "" }) };
      const date = e ? ownDate(e) : was;
      db.insert(occurrenceOverrides).values({ userId: user.id, entryId, date, ...slot, kept: keptMark(slot) }).run();
      // What Google still holds from an earlier row of this date is no part of what is kept now.
      resetGoogleClass(user.id, entryId, false, date);
      // A series moved in Google names its occurrences differently: the mark follows.
      if (e && attendanceOccurrenceKey(e) !== date) rekeyMark(user.id, e, date);
    }

    const patch = {
      hidden: false, day: move.day, startMin: move.startMin, endMin: move.endMin,
      ...(move.room !== undefined ? { room: move.room } : {}),
    };
    db.insert(userOverrides).values({ userId: user.id, entryId, ...patch })
      .onConflictDoUpdate({ target: [userOverrides.userId, userOverrides.entryId], set: { ...patch, updatedAt: new Date().toISOString() } })
      .run();
    supersedeGoogleMove(user.id, entryId, google);

    // Where the weekly time took over from a series moved in Google, the session is now named by
    // its date: its mark follows.
    const followed = [...shown].filter(([monday, e]) => e.attendance && changes(monday));
    const now = followed.length ? sessionsOf(user, entryId, semester) : [];
    for (const [monday, e] of followed) {
      const next = now.find((x) => !x.changeId && x.date === e.date && mondayOf(ownDate(x)) === monday);
      if (next && attendanceOccurrenceKey(next) !== attendanceOccurrenceKey(e)) rekeyMark(user.id, e, attendanceOccurrenceKey(next));
    }
  });
}

/** Undoes a one-week move. A week kept from before a weekly move goes back to what it kept. */
export function undoWeekMove(userId: string, date: string, entryId?: number): void {
  const db = getDb();
  const rows = db.select().from(occurrenceOverrides).where(and(
    eq(occurrenceOverrides.userId, userId), eq(occurrenceOverrides.date, date),
    entryId ? eq(occurrenceOverrides.entryId, entryId) : undefined,
  )).all();
  for (const row of rows) {
    const kept = keptSlot(row);
    const where = eq(occurrenceOverrides.id, row.id);
    if (kept) db.update(occurrenceOverrides).set(kept).where(where).run();
    else db.delete(occurrenceOverrides).where(where).run();
  }
}
