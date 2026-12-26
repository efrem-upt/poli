import "server-only";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { googleEventLinks, googleExceptions, occurrenceOverrides } from "@/db/schema";
import type { CalendarFields, CalendarTime, GoogleEvent } from "./calendar-types";
import { isProfessorUid } from "./class-changes";
import { calendarSlices, campusDate, hasOccurrence, occurrenceKey, timingOf } from "./calendar-timing";
import type { CalEvent } from "./schedule";
import { addDays, formatMinutes, mondayOf } from "./time";

function sourceUid(e: CalEvent) {
  // What a professor set has an identity of its own, apart from the weekly series.
  if (e.changeId) return "change-" + e.changeId;
  if (e.sessionId) return "session-" + e.sessionId;
  if (e.assessmentId) return "assessment-" + e.assessmentId;
  if (e.entryId) return "entry-" + e.entryId + (e.originalDate ? "-" + e.originalDate : "");
  if (e.examId) return "exam-" + e.examId;
  if (e.personalId) return "personal-" + e.personalId;
  if (e.sponsoredEventId) return "sponsored-" + e.sponsoredEventId;
  return "group-" + e.groupEventId;
}

/** The occurrence a class or event is, as Google's original start times name it. */
const startKey = (e: CalEvent) => e.occurrence ?? occurrenceKey({ dateTime: e.date + "T" + formatMinutes(e.startMin) });

function applyText(event: CalEvent, fields: Partial<CalendarFields>): CalEvent {
  return { ...event, privateCalendarEdit: event.privateCalendarEdit || fields.summary !== undefined || fields.location !== undefined || fields.description !== undefined, ...(fields.summary !== undefined ? { title: fields.summary, abbr: null } : {}),
    ...(fields.location !== undefined ? { room: fields.location || null, place: null, campusRoom: undefined } : {}),
    ...(fields.description !== undefined ? { note: fields.description || null } : {}) };
}

/**
 * The text a single date was given of its own. Google copies the rest from the series, so what is
 * still as Poli published it stays as Poli shows it.
 */
export function instanceText(event: GoogleEvent, published: CalendarFields) {
  const own: Partial<CalendarFields> = {};
  for (const key of ["summary", "location", "description"] as const) {
    if (event[key] !== undefined && event[key] !== published[key]) own[key] = event[key];
  }
  return own;
}

function groupBy<T>(items: T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    const group = groups.get(id);
    if (group) group.push(item);
    else groups.set(id, [item]);
  }
  return groups;
}

export function googleHiddenClasses(userId: string) {
  return getDb().select().from(googleEventLinks).where(eq(googleEventLinks.userId, userId)).all()
    .filter(link => link.remote?.status === "cancelled" && /^entry-\d+$/.test(link.uid)).map(link => Number(link.uid.slice(6)));
}

/** Classes the student deleted or changed in Google Calendar. A reminder of their own changes nothing in the timetable. */
export function googleChangedClasses(userId: string) {
  return getDb().select().from(googleEventLinks).where(eq(googleEventLinks.userId, userId)).all()
    .filter(link => /^entry-\d+$/.test(link.uid)
      && (link.remote?.status === "cancelled" || Object.keys(link.overrides ?? {}).some(key => key !== "reminders")))
    .map(link => Number(link.uid.slice(6)));
}

/**
 * Make a restored class visible immediately and send its original fields on the next sync.
 * With `week`, the same for the single week filed under that date, and only for it.
 */
export function resetGoogleClass(userId: string, entryId?: number, onlyHidden = false, week?: string) {
  const db = getDb();
  const links = db.select().from(googleEventLinks).where(eq(googleEventLinks.userId, userId)).all();
  let changed = false;
  db.transaction(tx => {
    for (const link of links) {
      if (week ? link.uid !== "entry-" + entryId + "-" + week
        : !/^entry-\d+$/.test(link.uid) || (entryId !== undefined && link.uid !== "entry-" + entryId)) continue;
      const where = and(eq(googleEventLinks.userId, userId), eq(googleEventLinks.uid, link.uid));
      if (link.remote?.status === "cancelled") {
        tx.delete(googleExceptions).where(and(eq(googleExceptions.userId, userId), eq(googleExceptions.parentId, link.googleId))).run();
        tx.delete(googleEventLinks).where(where).run();
        changed = true;
      } else if (!onlyHidden && link.overrides && Object.keys(link.overrides).length) {
        // As in supersedeGoogleMove, a write awaiting its answer is not forgotten.
        tx.update(googleEventLinks).set({ base: { ...link.base, ...link.overrides }, overrides: null }).where(where).run();
        changed = true;
      }
    }
  });
  return changed;
}

/**
 * A weekly move saved in Poli replaces the time or room the student gave that class in Google.
 * What Google holds becomes the baseline, so the next sync writes Poli's over it.
 */
export function supersedeGoogleMove(userId: string, entryId: number,
  /** `room` is left out when the move did not set one. */
  move: { time: boolean; room?: string | null }) {
  const where = and(eq(googleEventLinks.userId, userId), eq(googleEventLinks.uid, "entry-" + entryId));
  const link = getDb().select().from(googleEventLinks).where(where).get();
  if (!link?.overrides) return;
  const overrides = { ...link.overrides };
  const base = { ...link.base };
  if (move.time && overrides.timing) {
    base.timing = overrides.timing;
    delete overrides.timing;
  }
  // The editor sends back the room it showed, so only another room replaces the one from Google.
  if (move.room !== undefined && overrides.location !== undefined && (move.room ?? "") !== overrides.location) {
    base.location = overrides.location;
    delete overrides.location;
  }
  if (Object.keys(overrides).length === Object.keys(link.overrides).length) return;
  // A write still awaiting its answer stays on record: forgotten, what Google accepted of it
  // would read as the student's own edit in Google and undo this move.
  getDb().update(googleEventLinks).set({ base, overrides }).where(where).run();
}

/** Academic data and RSVPs are shared. Google edits are applied to this student's view only. */
export function applyGoogleSchedule(userId: string, from: string, to: string, raw: CalEvent[],
  readOriginal: (from: string, to: string) => CalEvent[],
  /** Whether a professor's change replaces the class of this entry in that week. */
  replaced: (entryId: number, date: string) => boolean = () => false) {
  const db = getDb();
  const links = db.select().from(googleEventLinks).where(eq(googleEventLinks.userId, userId)).all();
  if (!links.length) return raw;
  const exceptions = db.select().from(googleExceptions).where(eq(googleExceptions.userId, userId)).all();
  const byParent = groupBy(exceptions, e => e.parentId);
  const groups = groupBy(raw, sourceUid);
  // Weeks the student moved in Poli are shown on their own, not again by a series moved in Google.
  const movedOnce = new Set(db.select().from(occurrenceOverrides).where(eq(occurrenceOverrides.userId, userId)).all()
    .map(o => "entry-" + o.entryId + "|" + mondayOf(o.date)));
  for (const link of links) {
    // A student's Google edits never move or remove what a professor set.
    if (isProfessorUid(link.uid)) continue;
    const edits = link.overrides ?? {};
    const changes = byParent.get(link.googleId) ?? [];
    if (!Object.keys(edits).length && !changes.length && link.remote?.status !== "cancelled") continue;
    const native = groups.get(link.uid) ?? [];
    if (link.remote?.status === "cancelled") { groups.delete(link.uid); continue; }
    const template = (date: string) => native[0] ?? readOriginal(date, date).find(e => sourceUid(e) === link.uid)
      ?? readOriginal(campusDate(link.base.timing.start), addDays(campusDate(link.base.timing.start), 34)).find(e => sourceUid(e) === link.uid);
    const excluded = new Set(changes.map(x => occurrenceKey(x.event.originalStartTime!)));
    // A date edited in Google is shown only while the series still meets then: after a move the
    // class would otherwise appear twice. The row is kept, so moving back brings the edit back.
    const stillMeets = (original: CalendarTime) => {
      if (edits.timing) return hasOccurrence(edits.timing, original);
      const date = campusDate(original);
      return readOriginal(date, date).some(e => sourceUid(e) === link.uid && startKey(e) === occurrenceKey(original));
    };
    const result: CalEvent[] = [];
    if (edits.timing) {
      const original = template(campusDate(link.base.timing.start));
      if (original) for (const slice of calendarSlices(edits.timing, from, to)) {
        if (excluded.has(slice.occurrence)) continue;
        // The student's own change to a series does not bring back a week a professor changed.
        if (original.entryId && replaced(original.entryId, slice.date)) continue;
        if (movedOnce.has(link.uid + "|" + mondayOf(slice.date))) continue;
        result.push(applyText({ ...original, ...slice, originalDate: undefined, moved: true, privateCalendarEdit: true,
          attendanceOccurrence: edits.timing.recurrence?.length ? slice.occurrence : undefined,
          id: original.seriesKey + ":" + slice.occurrence + ":" + slice.date }, edits));
      }
    } else {
      for (const event of native) {
        if (!excluded.has(startKey(event))) result.push(applyText({ ...event, moved: event.moved || !!edits.summary || !!edits.location || !!edits.description }, edits));
      }
    }
    for (const { event } of changes) {
      if (event.status === "cancelled") continue;
      const slices = calendarSlices(timingOf(event), from, to);
      if (!slices.length) continue;
      const originalDate = campusDate(event.originalStartTime!);
      const original = template(originalDate);
      if (!original || (original.entryId && replaced(original.entryId, originalDate))) continue;
      if (movedOnce.has(link.uid + "|" + mondayOf(originalDate))) continue;
      if (!stillMeets(event.originalStartTime!)) continue;
      const text = { ...edits, ...instanceText(event, link.base) };
      for (const slice of slices) {
        result.push(applyText({ ...original, ...slice, originalDate: undefined, privateCalendarEdit: true,
          attendanceOccurrence: original.personalEditor?.pattern || edits.timing?.recurrence?.length ? occurrenceKey(event.originalStartTime!) : originalDate,
          moved: original.moved, id: "google:" + event.id + ":" + slice.date }, text));
      }
    }
    groups.set(link.uid, result);
  }
  return [...groups.values()].flat();
}
