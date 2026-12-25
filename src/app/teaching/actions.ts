"use server";

import { revalidatePath } from "next/cache";
import type { CourseEventType } from "@/db/schema";
import type { Messages } from "@/i18n/messages";
import { getT } from "@/i18n/server";
import { requireProfessor, type User } from "@/lib/auth";
import { isPublicHoliday } from "@/lib/holidays";
import {
  addCourseEvent, changeSession, classBusy, classRoster, classSessions, publishedSessions, requireClass, revokeChange,
  revokeCourseEvent, TeachingError, type SessionChange, type TeachingClass,
} from "@/lib/teaching";
import { addDays, daysBetween, weekday } from "@/lib/time";
import { isDate, REST_OF_TERM, termEnd } from "./dates";

export interface TeachingState {
  error?: string;
  /** What happened, one sentence per line. */
  done?: string[];
}

interface Slot {
  date: string;
  startMin: number;
  endMin: number;
}

/* ───────────────────────────── Reading the forms ───────────────────────────── */

const text = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
};

function id(value: FormDataEntryValue | null) {
  if (typeof value !== "string" || !/^\d{1,15}$/.test(value)) throw new TeachingError("notFound");
  return Number(value);
}

function date(form: FormData, name: string) {
  const value = text(form, name);
  if (!isDate(value)) throw new TeachingError("time");
  return value;
}

/** "HH:MM" as minutes after midnight. */
function time(form: FormData, name: string) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text(form, name));
  if (!match) throw new TeachingError("time");
  return Number(match[1]) * 60 + Number(match[2]);
}

/** Null for the whole class. */
function who(form: FormData) {
  const value = text(form, "who");
  if (value === "all") return null;
  if (value !== "some") throw new TeachingError("students");
  return form.getAll("student").filter((v) => typeof v === "string");
}

function session(form: FormData): Omit<SessionChange, "to"> {
  const scope = text(form, "scope");
  if (scope !== "one" && scope !== "following") throw new TeachingError("noSession");
  return {
    date: date(form, "date"),
    startMin: id(form.get("startMin")),
    studentIds: who(form),
    note: text(form, "note"),
    following: scope === "following",
  };
}

async function run(work: (professor: User, t: Messages["teaching"]) => string[]): Promise<TeachingState> {
  const professor = await requireProfessor();
  const t = (await getT()).teaching;
  try {
    const done = work(professor, t);
    revalidatePath("/teaching", "layout");
    return { done };
  } catch (error) {
    if (!(error instanceof TeachingError)) throw error;
    return { error: t.errors[error.code] };
  }
}

/* ───────────────────────────── Who is already busy ───────────────────────────── */

const sameSlot = (a: Slot, b: Slot) => a.date === b.date && a.startMin === b.startMin && a.endMin === b.endMin;

/** A meeting without a published end still takes its first minute. */
const overlaps = (a: Slot, b: Slot) =>
  a.date === b.date && a.startMin < Math.max(b.endMin, b.startMin + 1) && b.startMin < a.endMin;

/**
 * For each student, whether anything besides `own` falls in the new times. Each of `own`
 * (the new event itself, the class it replaces or sits in) is set aside once.
 */
function clashLine(
  t: Messages["teaching"], cls: TeachingClass, studentIds: string[],
  timesFor: (studentId: string) => { slots: Slot[]; own: Slot[] },
  several = false,
): string[] {
  const wanted = studentIds.map((studentId) => ({ studentId, ...timesFor(studentId) })).filter((w) => w.slots.length);
  const total = wanted.length;
  if (!total) return [];
  const dates = wanted.flatMap((w) => w.slots.map((s) => s.date)).sort();
  const calendars = classBusy(cls, wanted.map((w) => w.studentId), dates[0], dates[dates.length - 1]);
  let busyOnes = 0;
  for (const { studentId, slots, own } of wanted) {
    const busy = [...(calendars.get(studentId) ?? [])];
    for (const mine of own) {
      const at = busy.findIndex((b) => sameSlot(b, mine));
      if (at >= 0) busy.splice(at, 1);
    }
    if (slots.some((slot) => busy.some((b) => overlaps(slot, b)))) busyOnes++;
  }
  return [busyOnes ? t.result.clash(busyOnes, total, several) : t.result.noClash];
}

const targeted = (cls: TeachingClass, studentIds: string[] | null) =>
  studentIds ? [...new Set(studentIds)] : classRoster(cls).map((s) => s.id);

/* ───────────────────────────── Actions ───────────────────────────── */

export async function moveSessionAction(_prev: TeachingState, form: FormData): Promise<TeachingState> {
  return run((professor, t) => {
    const assignmentId = id(form.get("assignmentId"));
    const base = session(form);
    const to = { date: date(form, "newDate"), startMin: time(form, "start"), endMin: time(form, "end"), room: text(form, "room") };
    const count = changeSession(professor, assignmentId, { ...base, to });

    const cls = requireClass(professor, assignmentId);
    const shift = daysBetween(base.date, to.date);
    const affected = new Set(publishedSessions(cls, base.date, base.following ? REST_OF_TERM : base.date)
      .filter((s) => s.startMin === base.startMin && weekday(s.date) === weekday(base.date))
      .map((s) => s.date));
    const skipped = [...affected].filter((d) => {
      const moved = addDays(d, shift);
      return isPublicHoliday(moved) || moved > termEnd(cls.semester);
    }).length;

    // Students with an arrangement of their own keep it, so only those the move reaches count.
    const clash = clashLine(t, cls, targeted(cls, base.studentIds), (studentId) => {
      const slots = classSessions(cls, base.date, REST_OF_TERM, studentId).flatMap(({ date, startMin, change }) =>
        affected.has(date) && startMin === base.startMin && change && !change.cancelled
          && change.newDate === addDays(date, shift) && change.newStartMin === to.startMin && change.newEndMin === to.endMin
          ? [{ date: change.newDate, startMin: to.startMin, endMin: to.endMin }] : []);
      return { slots, own: slots };
    }, affected.size > 1);
    return [t.result.moved(count), ...(skipped ? [t.result.skipped(skipped)] : []), ...clash];
  });
}

export async function cancelSessionAction(_prev: TeachingState, form: FormData): Promise<TeachingState> {
  return run((professor, t) =>
    [t.result.cancelled(changeSession(professor, id(form.get("assignmentId")), { ...session(form), to: null }))]);
}

export async function addEventAction(_prev: TeachingState, form: FormData): Promise<TeachingState> {
  return run((professor, t) => {
    const assignmentId = id(form.get("assignmentId"));
    const event = {
      type: text(form, "type") as CourseEventType, // checked by addCourseEvent
      title: text(form, "title"),
      date: date(form, "date"),
      startMin: time(form, "start"),
      endMin: time(form, "end"),
      room: text(form, "room"),
      note: text(form, "note"),
      studentIds: who(form),
    };
    addCourseEvent(professor, assignmentId, event);

    const cls = requireClass(professor, assignmentId);
    const slot = { date: event.date, startMin: event.startMin, endMin: event.endMin };
    const clash = clashLine(t, cls, targeted(cls, event.studentIds), (studentId) => {
      // A test or exam held in the class's own hour is not a clash with that hour.
      const classTimes = event.type === "session" ? [] : classSessions(cls, event.date, REST_OF_TERM, studentId)
        .flatMap((s) => !s.change ? [s]
          : s.change.cancelled ? [] : [{ date: s.change.newDate, startMin: s.change.newStartMin, endMin: s.change.newEndMin }])
        .filter((s) => overlaps(slot, s));
      return { slots: [slot], own: [slot, ...classTimes] };
    });
    return [t.result.added, ...clash];
  });
}

/** One entry on the page can stand for a row per student, so both take several ids. */
export async function undoChangeAction(form: FormData): Promise<TeachingState> {
  return run((professor) => {
    const assignmentId = id(form.get("assignmentId"));
    for (const changeId of form.getAll("id").map(id)) revokeChange(professor, assignmentId, changeId);
    return [];
  });
}

export async function withdrawEventAction(form: FormData): Promise<TeachingState> {
  return run((professor) => {
    const assignmentId = id(form.get("assignmentId"));
    for (const eventId of form.getAll("id").map(id)) revokeCourseEvent(professor, assignmentId, eventId);
    return [];
  });
}
