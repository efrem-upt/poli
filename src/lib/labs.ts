import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { entries, entryGroups, groups, specializations, userExtraCourses, type EntryKind } from "@/db/schema";
import type { Locale } from "@/i18n/config";
import { courseMatcher } from "./assistant/course-match";
import type { User } from "./auth";
import { changesBySession, groupsOfEntries, outranks, teachingRows } from "./class-changes";
import { googleHiddenClasses } from "./google-schedule";
import { holidaysBetween, isPublicHoliday, type PublicHoliday } from "./holidays";
import { meetingsOf } from "./meetings";
import {
  courseChoices,
  currentSemester,
  eventsBetween,
  groupWeek,
  occurrenceMoves,
  overlaps,
  professorChanges,
  replacedKey,
  studentWeek,
  teachingWeek,
  type CalEvent,
  type Semester,
  type WeekEntry, needsSlot } from "./schedule";
import { addDays, isDatedMeeting, mondayOf, nowLocal, occursInWeek, termEnd, weekday, weekEnd } from "./time";

/**
 * Answers the two questions first-year students get wrong from the grid:
 * "do I have lab this week?" (labs often run every other week, per semigroup) and
 * "I missed my lab, when do the other groups have it?".
 */

/** Activities held in small groups, which are the ones that alternate by week. */
export const PRACTICAL_KINDS: EntryKind[] = ["lab", "seminar", "project"];

export interface WeekInfo {
  monday: string;
  sunday: string;
  /** 1-based teaching week, or null in a holiday, before the semester or in the exam session. */
  week: number | null;
  parity: "odd" | "even" | null;
  /** Why there is no teaching: null when there is. */
  pause: "before-semester" | "holiday" | "session" | "after-semester" | "no-semester" | null;
  /** The next Monday on which teaching resumes, when this week has none. */
  resumes: string | null;
}

/** Where a date's week stands in the semester: its teaching-week number and parity. */
export function weekInfo(date: string, semester: Semester | null = currentSemester()): WeekInfo {
  const monday = mondayOf(date);
  const sunday = addDays(monday, 6);
  if (!semester) return { monday, sunday, week: null, parity: null, pause: "no-semester", resumes: null };
  const week = teachingWeek(semester, date);
  if (week !== null) return { monday, sunday, week, parity: week % 2 === 1 ? "odd" : "even", pause: null, resumes: null };
  const resumes = semester.weeks.find((w) => w > monday) ?? null;
  const pause =
    monday < semester.weeks[0]
      ? "before-semester"
      : resumes
        ? "holiday"
        : semester.examStart && semester.examEnd && sunday >= semester.examStart && monday <= semester.examEnd
          ? "session"
          : "after-semester";
  return { monday, sunday, week: null, parity: null, pause, resumes };
}

export interface SkippedActivity {
  entryId: number;
  title: string;
  abbr: string | null;
  kind: EntryKind;
  /** 1 = Monday … 7 = Sunday */
  day: number;
  startMin: number;
  endMin: number;
  room: string | null;
  /** The week rule as stored: "odd", "even", "1-7", "odd&1-7", … */
  weeks: string;
  /** The next date it does take place on, or null if it has finished for the semester. */
  next: string | null;
  /** A professor cancelled this week's session, or moved it to another week. */
  changedByProfessor: boolean;
}

export interface PracticalWeek extends WeekInfo {
  holidays: PublicHoliday[];
  /** Labs, seminars and projects that take place in this week, in calendar order. */
  running: CalEvent[];
  /** Ones in the student's timetable that do not take place this week. */
  skipped: SkippedActivity[];
  /** Courses whose lab runs in several slots and the student has not chosen one, so it is missing above. */
  unchosen: Array<{ courseId: number; name: string; abbr: string | null }>;
}

/**
 * The next date on or after `from` on which a weekly entry takes place, within the semester.
 * `professor` holds the weeks (by Monday) a professor moved, or cancelled (null).
 */
export function nextOccurrence(
  e: Pick<WeekEntry, "day" | "weeks">, semester: Semester, from: string,
  moves: Array<{ date: string; newDate: string }> = [],
  professor: ReadonlyMap<string, string | null> = new Map(),
): string | null {
  const dated = isDatedMeeting(e.weeks);
  const mondays = dated ? [mondayOf(e.weeks)] : semester.weeks;
  let next: string | null = null;
  for (const [i, monday] of mondays.entries()) {
    const original = addDays(monday, e.day - 1);
    if (!dated && (original < semester.startDate || original > weekEnd(semester.endDate) || !occursInWeek(e.weeks, i + 1, monday))) continue;
    const set = professor.get(monday);
    // A one-week move belongs to its week, whatever day the weekly class is on now.
    const date = set !== undefined ? set : moves.find((move) => mondayOf(move.date) === monday)?.newDate ?? original;
    if (date && date >= from && (!next || date < next) && !isPublicHoliday(date)) next = date;
  }
  return next;
}

/**
 * The student's labs, seminars and projects for the week containing `date`: which take
 * place, which do not (and when they next do), and which are missing because no slot
 * was chosen. Personal changes (hidden, moved, moved for one week) are respected.
 */
export function practicalsInWeek(
  user: Pick<User, "id" | "facultyId" | "specializationId" | "year" | "groupId">,
  date: string,
  kinds: EntryKind[] = PRACTICAL_KINDS,
  locale: Locale = "en",
): PracticalWeek {
  const semester = currentSemester();
  const info = weekInfo(date, semester);
  const wanted = new Set<string>(kinds);
  const holidays = holidaysBetween(info.monday, info.sunday, locale);
  if (!semester || !user.groupId) return { ...info, holidays, running: [], skipped: [], unchosen: [] };

  const running = eventsBetween(user, info.monday, info.sunday, locale).filter((e) => e.type === "class" && wanted.has(e.kind));
  const runningIds = new Set(running.map((e) => e.entryId));
  const after = addDays(info.sunday, 1);
  const moves = [...occurrenceMoves(user.id).values()];
  const changed = professorChanges(user, semester);
  // The weeks a professor changed, each with the date the class moved to (null when cancelled).
  const professorWeeks = (entryId: number) => new Map<string, string | null>([
    ...[...changed.replaced].map((key) => key.split("|")).filter(([id]) => +id === entryId).map(([, monday]) => [monday, null] as const),
    ...changed.moved.filter((m) => m.entry.id === entryId).map((m) => [mondayOf(m.change.date), m.change.newDate] as const),
  ]);
  // A class the student deleted in Google is not one that skips this week: it has no next date either.
  const deleted = new Set(googleHiddenClasses(user.id));
  const skipped = studentWeek(user, semester)
    .filter((e) => wanted.has(e.kind) && !runningIds.has(e.entryId) && !deleted.has(e.entryId))
    .map((e) => ({
      entryId: e.entryId,
      title: e.title,
      abbr: e.abbr,
      kind: e.kind,
      day: e.day,
      startMin: e.startMin,
      endMin: e.endMin,
      room: e.room,
      weeks: e.weeks,
      next: nextOccurrence(e, semester, after, moves.filter((move) => move.entryId === e.entryId), professorWeeks(e.entryId)),
      changedByProfessor: changed.replaced.has(replacedKey(e.entryId, info.monday)),
    }));
  const unchosen = courseChoices(user, semester)
    .filter((c) => needsSlot(c) && c.slots.some((s) => wanted.has(s.kind)))
    .map((c) => ({ courseId: c.courseId, name: c.name, abbr: c.abbr }));
  return { ...info, holidays, running, skipped, unchosen };
}

/* ───────────────────────────── Make-up sessions ───────────────────────────── */

export interface MakeupSession {
  entryId: number;
  date: string;
  startMin: number;
  endMin: number;
  room: string | null;
  teacher: string | null;
  /** Who normally attends, e.g. ["CTI · Seria 1 (C) · 1.2"]. */
  groups: string[];
  /** True when one of those groups is in the student's own specialization and year. */
  sameYear: boolean;
  /** The student's own events that overlap it; empty when it fits their timetable. */
  clashes: Array<{ title: string; kind: string; startMin: number; endMin: number }>;
}

export interface MakeupResult {
  /** The student's own activity that was matched. */
  course: string;
  abbr: string | null;
  kind: EntryKind;
  /** When the student's own group has it in the period, for reference. */
  own: Array<{ date: string; startMin: number; endMin: number; room: string | null }>;
  /** Other groups' sessions of the same activity, ones that fit the timetable first, then by date. */
  sessions: MakeupSession[];
}

export type MakeupOutcome =
  | { ok: true; result: MakeupResult }
  | { ok: false; reason: "no-semester" | "no-group" | "not-found" }
  | { ok: false; reason: "not-scheduled"; course: string; kind: EntryKind; missedOn: string; previous: string | null; next: string | null }
  | { ok: false; reason: "ambiguous"; candidates: Array<{ title: string; abbr: string | null; kind: EntryKind }> };

/**
 * Sessions of the same lab (or seminar, project) that OTHER groups have between two
 * dates, for a student who missed their own. Only sessions that have not started yet
 * are returned. Whether the student may attend one is up to the teaching staff.
 */
export function makeupSessions(
  user: Pick<User, "id" | "facultyId" | "specializationId" | "year" | "groupId">,
  query: { course: string; courseId?: number; kind?: EntryKind; missedOn?: string; from: string; to: string },
  limit = 12,
): MakeupOutcome {
  const semester = currentSemester();
  if (!semester) return { ok: false, reason: "no-semester" };
  if (!user.groupId) return { ok: false, reason: "no-group" };

  // Match against everything the group has, so a hidden or skipped lab can still be made up,
  // and for each course added from another group, what that group has of it.
  const ownWeek = groupWeek(user.groupId, semester, { includeOptions: true });
  const ownCourses = new Set(ownWeek.map((e) => e.courseId));
  const addedWeek = getDb().select().from(userExtraCourses).where(eq(userExtraCourses.userId, user.id)).all()
    .filter((x) => !ownCourses.has(x.courseId))
    .flatMap((x) => groupWeek(x.groupId, semester, { includeOptions: true }).filter((e) => e.courseId === x.courseId));
  const followed = [...ownWeek, ...addedWeek];
  // The button also says which course it is. A typed name is matched, and a course named in full
  // wins over one whose name merely contains it ("Fizică", "Chimie fizică").
  const named = followed.some((e) => e.courseId === query.courseId)
    ? (e: WeekEntry) => e.courseId === query.courseId
    : courseMatcher(query.course, followed);
  let mine = followed.filter((e) => named(e) && (query.kind ? e.kind === query.kind : PRACTICAL_KINDS.includes(e.kind)));
  if (!query.kind && mine.some((e) => e.kind === "lab")) mine = mine.filter((e) => e.kind === "lab");
  if (!mine.length) return { ok: false, reason: "not-found" };
  // A retake can have the very name of one of this year's courses: then the group's own is meant.
  if (new Set(mine.map((e) => e.title.toLowerCase())).size === 1 && mine.some((e) => ownCourses.has(e.courseId))) {
    mine = mine.filter((e) => ownCourses.has(e.courseId));
  }
  const distinct = new Map(mine.map((e) => [`${e.courseId}|${e.kind}`, e]));
  if (distinct.size > 1) {
    return { ok: false, reason: "ambiguous", candidates: [...distinct.values()].map((e) => ({ title: e.title, abbr: e.abbr, kind: e.kind })) };
  }
  const [{ courseId, courseKey, kind, title, abbr }] = mine;
  const mineIds = new Set(mine.map((e) => e.entryId));
  const sameActivity = (e: CalEvent) => e.type === "class" && e.courseId === courseId && e.kind === kind;
  if (query.missedOn) {
    const missedOn = query.missedOn;
    if (!eventsBetween(user, missedOn, missedOn).some(sameActivity)) {
      const end = termEnd(semester);
      const dates = eventsBetween(user, semester.startDate, end).filter(sameActivity).map((e) => e.date);
      // A one-off move can put the nearest real session outside the published term.
      const outsideTerm = new Set([...occurrenceMoves(user.id).values()]
        // An empty date is a week kept empty by a weekly move.
        .filter((move) => move.newDate && mineIds.has(move.entryId) && (move.newDate < semester.startDate || move.newDate > end))
        .map((move) => move.newDate));
      for (const date of outsideTerm) if (eventsBetween(user, date, date).some(sameActivity)) dates.push(date);
      dates.sort();
      return {
        ok: false, reason: "not-scheduled", course: title, kind, missedOn,
        previous: dates.filter((d) => d < missedOn).at(-1) ?? null,
        next: dates.find((d) => d > missedOn) ?? null,
      };
    }
  }

  const db = getDb();
  const others = db
    .select()
    .from(entries)
    .where(and(eq(entries.courseId, courseId), eq(entries.kind, kind), eq(entries.semesterId, semester.id)))
    .all()
    .filter((e) => !mineIds.has(e.id));
  const attendees = others.length
    ? db
        .select({ entryId: entryGroups.entryId, group: groups, spec: specializations })
        .from(entryGroups)
        .innerJoin(groups, eq(groups.id, entryGroups.groupId))
        .innerJoin(specializations, eq(specializations.id, groups.specializationId))
        .where(inArray(entryGroups.entryId, others.map((e) => e.id)))
        .all()
    : [];
  const byEntry = new Map<number, typeof attendees>();
  for (const a of attendees) byEntry.set(a.entryId, [...(byEntry.get(a.entryId) ?? []), a]);

  const now = nowLocal();
  const from = query.from < now.date ? now.date : query.from;
  const myEvents = query.to >= from ? eventsBetween(user, from, query.to) : [];
  const occursOn = (e: { day: number; weeks: string }, date: string) =>
    e.day === weekday(date) && occursInWeek(e.weeks, date >= semester.startDate && date <= weekEnd(semester.endDate) ? teachingWeek(semester, date) : null, mondayOf(date));

  const own = myEvents.filter(sameActivity).map(({ date, startMin, endMin, room }) => ({ date, startMin, endMin, room }));
  // What professors set for whole groups: such a session is no longer where the timetable says.
  // A change made through any group that shares the meeting is a change to the meeting.
  const linked = groupsOfEntries(others.map((e) => e.id));
  const changes = [...changesBySession(teachingRows([...new Set([...linked.values()].flatMap((g) => [...g]))], null).changes
    .filter((c) => c.courseKey === courseKey && c.kind === kind)).values()];
  const meetings = meetingsOf(db, changes);
  const changeOf = (e: (typeof others)[number], date: string) =>
    changes.filter((c) => c.date === date && meetings.get(c.id)!.includes(e.id)).sort(outranks).at(-1);
  // An entry shared by the student's own group is their own session listed twice (slot options).
  const elsewhere = others.filter((e) => !byEntry.get(e.id)?.some((a) => a.group.id === user.groupId));

  const found = new Map<string, MakeupSession>();
  const offer = (e: (typeof others)[number], date: string, time: { startMin: number; endMin: number; room: string | null }, who: typeof attendees) => {
    if (date === now.date && time.startMin <= now.minutes) return;
    const names = who.map((a) => [a.spec.code ?? a.spec.name, a.group.series, a.group.name].filter(Boolean).join(" · "));
    const sameYear = who.some((a) => a.spec.id === user.specializationId && a.group.year === user.year);
    // A session moved by exactly a week lands on the other groups' regular one.
    const key = `${e.id}|${date}|${time.startMin}`;
    const listed = found.get(key);
    if (listed) {
      listed.groups = [...new Set([...listed.groups, ...names])];
      listed.sameYear ||= sameYear;
      return;
    }
    found.set(key, {
      entryId: e.id,
      date,
      startMin: time.startMin,
      endMin: time.endMin,
      room: time.room,
      teacher: e.teacher,
      groups: names,
      sameYear,
      clashes: myEvents
        .filter((m) => m.date === date && overlaps(m, time))
        .map((m) => ({ title: m.title, kind: m.kind, startMin: m.startMin, endMin: m.endMin })),
    });
  };

  for (let date = from; date <= query.to; date = addDays(date, 1)) {
    if (isPublicHoliday(date)) continue;
    for (const e of elsewhere) {
      if (!occursOn(e, date)) continue;
      if (!changeOf(e, date)) offer(e, date, e, byEntry.get(e.id) ?? []);
    }
  }
  // A moved session can be made up where it went.
  for (const e of elsewhere) {
    for (const change of changes) {
      if (change.cancelled || change.newDate < from || change.newDate > query.to) continue;
      if (!occursOn(e, change.date) || changeOf(e, change.date)?.id !== change.id) continue;
      const who = byEntry.get(e.id);
      if (who) offer(e, change.newDate, { startMin: change.newStartMin, endMin: change.newEndMin, room: change.room ?? e.room }, who);
    }
  }
  const sessions = [...found.values()].sort(
    (a, b) =>
      Number(a.clashes.length > 0) - Number(b.clashes.length > 0) ||
      a.date.localeCompare(b.date) ||
      a.startMin - b.startMin ||
      Number(b.sameYear) - Number(a.sameYear),
  );
  return { ok: true, result: { course: title, abbr, kind, own, sessions: sessions.slice(0, limit) } };
}

/**
 * The week the "labs this week" card should answer for. At the weekend, once the last lab or
 * seminar of the week is over, a student who asks "do I have lab?" means the week ahead: the
 * card then shows that one, and says so. A break or the exam session ahead is left to the
 * current week's card, which already says when teaching resumes.
 */
export function practicalsToShow(
  user: Pick<User, "id" | "facultyId" | "specializationId" | "year" | "groupId">,
  now: { date: string; minutes: number },
  locale: Locale = "en",
): { week: PracticalWeek; upcoming: boolean } {
  const week = practicalsInWeek(user, now.date, undefined, locale);
  const left = week.running.some((e) => e.date > now.date || (e.date === now.date && e.endMin > now.minutes));
  if (weekday(now.date) < 6 || left || week.pause) return { week, upcoming: false };
  const next = practicalsInWeek(user, addDays(week.monday, 7), undefined, locale);
  return next.pause ? { week, upcoming: false } : { week: next, upcoming: true };
}

