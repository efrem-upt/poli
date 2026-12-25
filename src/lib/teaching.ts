import "server-only";
import { and, asc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { getDb } from "@/db";
import {
  classChanges, courseEvents, courses, entries, entryGroups, semesters, teachingAssignments, userExtraCourses, users,
  type CourseEventType, type EntryKind,
} from "@/db/schema";
import type { Locale } from "@/i18n/config";
import type { User } from "./auth";
import { groupsOfEntries, outranks, type ClassChange } from "./class-changes";
import { queueGoogleSync } from "./google-worker";
import { isPublicHoliday } from "./holidays";
import { meetingsOf } from "./meetings";
import { describeGroup, eventsBetween, followedByMany, teachingWeek, type Semester } from "./schedule";
import { addDays, daysBetween, mondayOf, nowLocal, occursInWeek, weekday } from "./time";

/**
 * What professors and administrators do. Every professor function takes the signed-in
 * professor and checks the class is theirs: ids from a form are never trusted.
 */

export type TeachingErrorCode =
  | "forbidden" | "noSession" | "past" | "holiday" | "time" | "term" | "students" | "slot" | "title" | "notFound";

export class TeachingError extends Error {
  constructor(readonly code: TeachingErrorCode, readonly names: string[] = []) {
    super(code);
  }
}

/** One class a professor teaches: an activity of a course, for one group, in one term. */
export interface TeachingClass {
  id: number;
  professorId: string;
  courseKey: string;
  groupId: number;
  kind: EntryKind;
  courseName: string;
  courseAbbr: string | null;
  /** Programme, year and group, for headings. */
  groupLabel: string;
  semester: Semester;
}

export interface PublishedSession {
  entryId: number;
  date: string;
  startMin: number;
  endMin: number;
  room: string | null;
  teacher: string | null;
  isSlotOption: boolean;
}

export interface ClassSession extends PublishedSession {
  /** Every timetable entry that lists this meeting on this date. */
  entryIds: number[];
  /** The change in force for this date, if any. */
  change: ClassChange | null;
}

export interface RosterStudent {
  id: string;
  name: string;
  email: string;
  /** Gets what is set for the whole class: not only someone who shares one of its alternative slots. */
  inClass: boolean;
  /** The class's timetable entries the student attends. */
  entryIds: number[];
}

const termEnd = (s: Semester) => (s.examEnd && s.examEnd > s.endDate ? s.examEnd : s.endDate);

/** The running term and those still to come. A class of a finished one opens nothing. */
const live = (s: Semester) => s.isCurrent || termEnd(s) >= nowLocal().date;

function describeClass(row: typeof teachingAssignments.$inferSelect, locale: Locale): TeachingClass | null {
  const found = getDb().select({ course: courses, semester: semesters }).from(courses)
    .innerJoin(semesters, eq(semesters.id, courses.semesterId))
    .where(eq(courses.key, row.courseKey)).get();
  const group = describeGroup(row.groupId, locale);
  if (!found || !group) return null;
  return {
    id: row.id,
    professorId: row.professorId,
    courseKey: row.courseKey,
    groupId: row.groupId,
    kind: row.kind,
    courseName: found.course.name,
    courseAbbr: found.course.abbreviation,
    groupLabel: `${group.spec.name} · ${group.group.year} · ${group.label}`,
    semester: { ...found.semester, weeks: JSON.parse(found.semester.teachingWeeks) as string[] },
  };
}

/** The professor's classes of the running and coming terms. */
export function classesOf(professor: Pick<User, "id" | "role">, locale: Locale = "en"): TeachingClass[] {
  if (professor.role !== "professor") return [];
  return getDb().select().from(teachingAssignments).where(eq(teachingAssignments.professorId, professor.id)).all()
    .flatMap((row) => describeClass(row, locale) ?? [])
    .filter((c) => live(c.semester))
    .sort((a, b) => a.courseName.localeCompare(b.courseName) || a.groupLabel.localeCompare(b.groupLabel) || a.kind.localeCompare(b.kind));
}

export function requireClass(professor: Pick<User, "id" | "role">, assignmentId: number, locale: Locale = "en"): TeachingClass {
  const row = professor.role === "professor" && Number.isInteger(assignmentId)
    ? getDb().select().from(teachingAssignments)
      .where(and(eq(teachingAssignments.id, assignmentId), eq(teachingAssignments.professorId, professor.id))).get()
    : undefined;
  const found = row && describeClass(row, locale);
  if (!found || !live(found.semester)) throw new TeachingError("forbidden");
  return found;
}

/** The published timetable entries of a class, in its term. */
function classEntries(cls: Pick<TeachingClass, "courseKey" | "groupId" | "kind" | "semester">) {
  return getDb().select({ entry: entries }).from(entryGroups)
    .innerJoin(entries, eq(entries.id, entryGroups.entryId))
    .innerJoin(courses, eq(courses.id, entries.courseId))
    .where(and(eq(entryGroups.groupId, cls.groupId), eq(courses.key, cls.courseKey), eq(entries.kind, cls.kind), eq(entries.semesterId, cls.semester.id)))
    .all().map((row) => row.entry);
}

/** The class's own group and every group that shares one of its meetings (a lecture, a lab slot). */
function classGroups(cls: Pick<TeachingClass, "courseKey" | "groupId" | "kind" | "semester">): number[] {
  const linked = groupsOfEntries(classEntries(cls).map((e) => e.id));
  return [...new Set([cls.groupId, ...[...linked.values()].flatMap((groups) => [...groups])])];
}

/**
 * The other groups whose students share the class itself, named for the professor. A lab
 * slot open to them does not count, unless the class has no other meeting.
 */
export function sharedWith(cls: TeachingClass, locale: Locale = "en"): string[] {
  return fixedGroups(cls).filter((id) => id !== cls.groupId)
    .flatMap((id) => describeGroup(id, locale)?.label ?? [])
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function fixedGroups(cls: Pick<TeachingClass, "courseKey" | "groupId" | "kind" | "semester">): number[] {
  const all = classEntries(cls);
  const fixed = all.filter((e) => !e.isSlotOption);
  const linked = groupsOfEntries((fixed.length ? fixed : all).map((e) => e.id));
  return [...new Set([cls.groupId, ...[...linked.values()].flatMap((groups) => [...groups])])];
}

/** Students whose timetable may include one of the class's meetings, and what each follows. */
function followers(cls: Pick<TeachingClass, "courseKey" | "groupId" | "kind" | "semester">) {
  const db = getDb();
  const groups = classGroups(cls);
  const extra = db.select({ id: userExtraCourses.userId }).from(userExtraCourses)
    .where(inArray(userExtraCourses.groupId, groups)).all().map((r) => r.id);
  const candidates = db.select().from(users)
    .where(and(ne(users.role, "professor"), or(inArray(users.groupId, groups), extra.length ? inArray(users.id, extra) : undefined)))
    .all()
    .filter((u) => u.onboardedAt);
  const followedBy = followedByMany(candidates, cls.semester.id);
  const meetings = classEntries(cls).map((e) => e.id);
  return candidates.flatMap((user) => {
    const followed = followedBy(user);
    if (!followed.of(cls)) return [];
    const inClass = !!followed.of(cls, { fixedOnly: true });
    return [{ id: user.id, name: user.name, email: user.email, inClass, entryIds: meetings.filter((id) => followed.attends(id)) }];
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The students this class reaches: those who follow it through their own group or as an
 * extra course, and those of other groups who attend one of its meetings.
 */
export function classRoster(cls: Pick<TeachingClass, "courseKey" | "groupId" | "kind" | "semester">): RosterStudent[] {
  return followers(cls);
}

/** The dates on which the published timetable holds this class. */
export function publishedSessions(cls: Pick<TeachingClass, "courseKey" | "groupId" | "kind" | "semester">, from: string, to: string): PublishedSession[] {
  const { semester } = cls;
  const rows = classEntries(cls);
  const first = from > semester.startDate ? from : semester.startDate;
  const last = to < termEnd(semester) ? to : termEnd(semester);
  const sessions: PublishedSession[] = [];
  for (let date = first; date <= last; date = addDays(date, 1)) {
    if (isPublicHoliday(date)) continue;
    const n = date <= semester.endDate ? teachingWeek(semester, date) : null;
    for (const entry of rows) {
      if (entry.day !== weekday(date) || !occursInWeek(entry.weeks, n, mondayOf(date))) continue;
      sessions.push({
        entryId: entry.id, date, startMin: entry.startMin, endMin: entry.endMin,
        room: entry.room, teacher: entry.teacher, isSlotOption: entry.isSlotOption,
      });
    }
  }
  return sessions.sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);
}

/** What tells one published meeting on a date from a parallel one. */
const signature = (s: PublishedSession) => `${s.date}|${s.startMin}|${s.isSlotOption}|${s.room ?? ""}`;

/**
 * The active changes of the class's meetings, from every group that shares them. Those of
 * the class's own group that match no meeting any more come with no entries.
 */
function classRows(cls: TeachingClass) {
  const db = getDb();
  const own = new Set(classEntries(cls).map((e) => e.id));
  const rows = db.select({ row: classChanges, student: users.name }).from(classChanges)
    .leftJoin(users, eq(users.id, classChanges.studentId))
    .where(and(eq(classChanges.courseKey, cls.courseKey), inArray(classChanges.groupId, classGroups(cls)),
      eq(classChanges.kind, cls.kind), isNull(classChanges.revokedAt)))
    .orderBy(asc(classChanges.date), asc(classChanges.startMin), asc(classChanges.updatedAt)).all();
  const meetings = meetingsOf(db, rows.map((r) => r.row));
  return rows
    .map(({ row, student }) => ({ ...row, student, entryIds: (meetings.get(row.id) ?? []).filter((id) => own.has(id)) }))
    .filter((row) => row.entryIds.length > 0 || row.groupId === cls.groupId);
}

/**
 * Active changes and events of a class, each with the student it is for, if only one.
 * Another group's assignment can have set something for a meeting the two share: those
 * rows are shown here too, as this class's own.
 */
export function classArrangements(cls: TeachingClass, from: string) {
  const db = getDb();
  const found = classRows(cls).filter((row) => row.date >= from || row.newDate >= from);
  // One per meeting and audience: the later one, as students see it.
  const changes = [...new Map(found.map((row) =>
    [`${row.date}|${row.startMin}|${row.entryIds.join() || row.id}|${row.studentId ?? ""}`, row])).values()];
  const events = db.select({ row: courseEvents, student: users.name }).from(courseEvents)
    .leftJoin(users, eq(users.id, courseEvents.studentId))
    .where(and(eq(courseEvents.courseKey, cls.courseKey), inArray(courseEvents.groupId, classGroups(cls)),
      eq(courseEvents.kind, cls.kind), isNull(courseEvents.revokedAt)))
    .orderBy(asc(courseEvents.date), asc(courseEvents.startMin)).all()
    // Another group's tests are that class's, unless this professor added them for a shared one.
    .filter(({ row }) => row.date >= from
      && (row.groupId === cls.groupId || (row.professorId === cls.professorId && fixedGroups(cls).includes(row.groupId))))
    .map(({ row, student }) => ({ ...row, student }));
  return { changes, events };
}

/**
 * The class's published meetings with the change that applies to the whole group, or to one
 * student. Sessions moved from an earlier date to `from` or later are included.
 */
export function classSessions(cls: TeachingClass, from: string, to: string, studentId: string | null = null): ClassSession[] {
  const relevant = classArrangements(cls, from).changes.filter((c) => c.studentId === null || c.studentId === studentId);
  const earlier = relevant.filter((c) => c.date < from && !c.cancelled).map((c) => c.date);
  const published = publishedSessions(cls, earlier.reduce((a, b) => (b < a ? b : a), from), to);
  const listed = new Map<string, PublishedSession & { entryIds: number[] }>();
  for (const s of published) {
    listed.set(signature(s), { ...s, entryIds: [...(listed.get(signature(s))?.entryIds ?? []), s.entryId] });
  }
  return [...listed.values()].flatMap((s) => {
    const change = relevant.filter((c) => c.date === s.date && c.entryIds.includes(s.entryId)).sort(outranks).at(-1);
    return s.date >= from || (change && !change.cancelled && change.newDate >= from)
      ? [{ ...s, change: change ? { ...change, professor: null } : null }]
      : [];
  });
}

/** When students of the class are busy, without saying with what. */
export function classBusy(cls: TeachingClass, studentIds: string[], from: string, to: string) {
  const roster = new Set(classRoster(cls).map((s) => s.id));
  if (studentIds.some((id) => !roster.has(id))) throw new TeachingError("students");
  const rows = studentIds.length ? getDb().select().from(users).where(inArray(users.id, studentIds)).all() : [];
  return new Map(rows.map((student) => [student.id, eventsBetween(student, from, to)
    .map((e) => ({ date: e.date, startMin: e.startMin, endMin: e.endMin }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin)]));
}

export const studentBusy = (cls: TeachingClass, studentId: string, from: string, to: string) =>
  classBusy(cls, [studentId], from, to).get(studentId) ?? [];

/* ───────────────────────────── Changes ───────────────────────────── */

const clean = (value: string | null | undefined, max: number) => value?.trim().slice(0, max) || null;

function checkTarget(cls: TeachingClass, date: string, startMin: number, endMin: number) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new TeachingError("time");
  if (!Number.isInteger(startMin) || !Number.isInteger(endMin) || startMin < 0 || endMin > 1440 || endMin <= startMin) {
    throw new TeachingError("time");
  }
  if (date < nowLocal().date) throw new TeachingError("past");
  if (date < cls.semester.startDate || date > termEnd(cls.semester)) throw new TeachingError("term");
  if (isPublicHoliday(date)) throw new TeachingError("holiday");
}

/** The students named, checked against the roster; null means the whole group. */
function targets(roster: RosterStudent[], studentIds: string[] | null): string[] | null {
  if (studentIds === null) return null;
  const ids = [...new Set(studentIds)];
  const known = new Set(roster.map((s) => s.id));
  if (!ids.length || ids.some((id) => !known.has(id))) throw new TeachingError("students");
  return ids;
}

/** Sends the students' Google copies the new state right away. */
function refreshCalendars(userIds: string[]) {
  for (const userId of userIds) queueGoogleSync(userId);
}

export interface SessionChange {
  /** The published date and start time of the session. */
  date: string;
  startMin: number;
  /** Which meeting, when parallel ones are held at that hour. */
  entryId?: number;
  /** Null for everyone in the class. */
  studentIds: string[] | null;
  /** Null cancels the session. */
  to: { date: string; startMin: number; endMin: number; room?: string | null } | null;
  note?: string | null;
  /** Also every later session of the same weekly slot. */
  following?: boolean;
}

export interface ChangeResult {
  /** The published dates that now have this change. */
  dates: string[];
  /** Of those, the dates left without the class because the new day holds none. */
  skipped: number;
  /** Later dates left alone: the professor had cancelled them. */
  kept: number;
  /** The students the change is for. */
  reached: string[];
  /** Students who keep an arrangement made for them alone. */
  own: string[];
}

/**
 * The weekly slot of a session, from its date to the end of the term. It can be split over
 * several entries (week ranges, rooms). Alternative slots are told apart by their room.
 */
function weeklySlot(cls: TeachingClass, first: PublishedSession) {
  const byDate = new Map<string, PublishedSession[]>();
  for (const s of publishedSessions(cls, first.date, termEnd(cls.semester))) {
    if (s.startMin !== first.startMin || weekday(s.date) !== weekday(first.date) || s.isSlotOption !== first.isSlotOption) continue;
    byDate.set(s.date, [...(byDate.get(s.date) ?? []), s]);
  }
  return [...byDate.values()].flatMap((list) => {
    const same = list.find((s) => s.room === first.room);
    if (same) return list.filter((s) => signature(s) === signature(same));
    // The same weekly class in another room that week, unless that is another slot or one of two.
    return !first.isSlotOption && new Set(list.map(signature)).size === 1 ? list : [];
  });
}

/**
 * Moves or cancels a class on one date, or on that date and all following ones. The
 * published timetable is not rewritten: each affected date gets a change of its own.
 */
export function changeSession(professor: User, assignmentId: number, input: SessionChange): ChangeResult {
  const cls = requireClass(professor, assignmentId);
  const roster = followers(cls);
  const students = targets(roster, input.studentIds);
  const atHour = publishedSessions(cls, input.date, input.date).filter((s) => s.startMin === input.startMin);
  const chosen = input.entryId === undefined ? atHour[0] : atHour.find((s) => s.entryId === input.entryId);
  // Without a meeting named, the date and hour have to mean only one.
  if (!chosen || (input.entryId === undefined && new Set(atHour.map(signature)).size > 1)) throw new TeachingError("noSession");
  const today = nowLocal().date;
  const rows = classRows(cls);
  /** What is in force for one meeting and one audience. */
  const inForce = (session: PublishedSession, studentId: string | null) => {
    const found = rows.filter((c) => c.date === session.date && c.entryIds.includes(session.entryId)).sort(outranks);
    return found.filter((c) => c.studentId === studentId).at(-1) ?? found.filter((c) => c.studentId === null).at(-1);
  };
  let following = !!input.following;
  if (input.date < today) {
    // The published day has passed, but the class was moved to one still ahead.
    const pending = (studentId: string | null) => {
      const change = inForce(chosen, studentId);
      return !!change && !change.cancelled && change.newDate >= today;
    };
    if (!(students ?? [null]).every(pending)) throw new TeachingError("past");
    following = false;
  }
  if (input.to) checkTarget(cls, input.to.date, input.to.startMin, input.to.endMin);

  const sessions = following ? weeklySlot(cls, chosen) : atHour.filter((s) => signature(s) === signature(chosen));
  const entryIds = new Set(sessions.map((s) => s.entryId));
  // A lab slot, or one of several groups' meetings, is not attended by the whole roster.
  const attending = roster.filter((s) => s.entryIds.some((id) => entryIds.has(id)));
  const elsewhere = roster.filter((s) => students?.includes(s.id) && !attending.some((a) => a.id === s.id));
  if (elsewhere.length) throw new TeachingError("slot", elsewhere.map((s) => s.name));

  const shift = input.to ? daysBetween(input.date, input.to.date) : 0;
  const teaches = (date: string) => date <= cls.semester.endDate && teachingWeek(cls.semester, date) !== null;
  // Following dates keep their own published room and length unless the professor chose others.
  const given = clean(input.to?.room, 100);
  const room = following && given === chosen.room ? null : given;
  const length = (s: { startMin: number; endMin: number }) => s.endMin - s.startMin;
  const sameLength = !!input.to && length(input.to) === length(chosen);
  const note = clean(input.note, 500);
  const now = Date.now();
  const dates = new Map(sessions.map((s) => [s.date, s]));
  const changed = new Set<string>();
  const skipped = new Set<string>();
  const kept = new Set<string>();

  getDb().transaction((tx) => {
    for (const [date, published] of dates) {
      const newDate = addDays(date, shift);
      // A week whose new day holds no classes (a holiday, a break, after the term) does not hold this one.
      const nowhere = isPublicHoliday(newDate) || newDate > termEnd(cls.semester)
        || (date !== input.date && teaches(date) && !teaches(newDate));
      for (const studentId of students ?? [null]) {
        const current = inForce(published, studentId);
        // A date the professor cancelled stays cancelled when the weeks around it move.
        if (input.to && date !== input.date && current?.cancelled && !current.auto) {
          kept.add(date);
          continue;
        }
        const cancelled = !input.to || nowhere;
        // Where students expected the class until now, which is what a cancellation is about.
        const expected = !input.to && current && !current.cancelled ? current : null;
        const values = {
          professorId: professor.id, cancelled, auto: !!input.to && cancelled, note, updatedAt: now,
          publishedRoom: published.room, slotOption: published.isSlotOption,
          newDate: cancelled ? expected?.newDate ?? date : newDate,
          newStartMin: cancelled ? expected?.newStartMin ?? input.startMin : input.to!.startMin,
          newEndMin: cancelled ? expected?.newEndMin ?? published.endMin
            : sameLength && length(published) > 0 ? input.to!.startMin + length(published) : input.to!.endMin,
          room: cancelled ? null : room,
        };
        // One row per meeting and audience, whichever of the groups sharing it set it.
        const held = rows.filter((c) => c.date === date && c.studentId === studentId && c.entryIds.includes(published.entryId));
        const mine = held.find((c) => c.groupId === cls.groupId);
        const others = held.filter((c) => c !== mine).map((c) => c.id);
        if (others.length) tx.delete(classChanges).where(inArray(classChanges.id, others)).run();
        if (mine) {
          tx.update(classChanges).set(values).where(eq(classChanges.id, mine.id)).run();
        } else {
          tx.insert(classChanges).values({
            ...values, courseKey: cls.courseKey, groupId: cls.groupId, kind: cls.kind, studentId, date, startMin: input.startMin,
          }).run();
        }
        changed.add(date);
        if (values.auto) skipped.add(date);
      }
    }
  });
  refreshCalendars(students ?? roster.map((s) => s.id));
  const own = students ? [] : rows.flatMap((c) =>
    c.studentId && c.student && changed.has(c.date) && c.entryIds.some((id) => entryIds.has(id)) ? [c.student] : []);
  return {
    dates: [...changed].sort(),
    skipped: skipped.size,
    kept: kept.size,
    reached: students ?? attending.map((s) => s.id),
    own: [...new Set(own)].sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * Takes changes back: the sessions are as published again. A date that has passed cannot
 * be given back, so those are refused (move or cancel a class still pending instead).
 */
export function revokeChanges(professor: User, assignmentId: number, changeIds: number[]) {
  const cls = requireClass(professor, assignmentId);
  const rows = classRows(cls);
  const chosen = [...new Set(changeIds)].map((id) => rows.find((row) => row.id === id));
  if (!chosen.length || chosen.some((row) => !row)) throw new TeachingError("notFound");
  const today = nowLocal().date;
  // A change that matches no meeting any more shows nowhere, so it can be cleared whenever.
  if (chosen.some((row) => row!.date < today && row!.entryIds.length)) throw new TeachingError("past");
  // A meeting shared with another group can have that group's row under the one shown.
  const ids = rows.filter((row) => chosen.some((c) => row.id === c!.id
    || (row.date === c!.date && row.studentId === c!.studentId && row.entryIds.some((id) => c!.entryIds.includes(id)))))
    .map((row) => row.id);
  const now = Date.now();
  getDb().update(classChanges).set({ revokedAt: now, updatedAt: now }).where(inArray(classChanges.id, ids)).run();
  const students = chosen.every((row) => row!.studentId) ? chosen.map((row) => row!.studentId!) : classRoster(cls).map((s) => s.id);
  refreshCalendars([...new Set(students)]);
}

export const revokeChange = (professor: User, assignmentId: number, changeId: number) =>
  revokeChanges(professor, assignmentId, [changeId]);

export interface NewCourseEvent {
  type: CourseEventType;
  title: string;
  date: string;
  startMin: number;
  endMin: number;
  room?: string | null;
  note?: string | null;
  /** Null for everyone in the class. */
  studentIds: string[] | null;
}

/** Adds a test, an exam or an extra class. */
export function addCourseEvent(professor: User, assignmentId: number, input: NewCourseEvent) {
  const cls = requireClass(professor, assignmentId);
  const roster = classRoster(cls);
  const students = targets(roster, input.studentIds);
  if (!["test", "exam", "session"].includes(input.type)) throw new TeachingError("notFound");
  const title = clean(input.title, 100) ?? "";
  if (!title && input.type !== "session") throw new TeachingError("title");
  checkTarget(cls, input.date, input.startMin, input.endMin);
  const values = {
    professorId: professor.id, courseKey: cls.courseKey, groupId: cls.groupId, kind: cls.kind, type: input.type, title,
    date: input.date, startMin: input.startMin, endMin: input.endMin,
    room: clean(input.room, 100), note: clean(input.note, 500), updatedAt: Date.now(),
  };
  getDb().transaction((tx) => {
    for (const studentId of students ?? [null]) tx.insert(courseEvents).values({ ...values, studentId }).run();
  });
  refreshCalendars(students ?? roster.map((s) => s.id));
}

/** Withdraws a test, exam or extra class. */
export function revokeCourseEvent(professor: User, assignmentId: number, eventId: number) {
  const cls = requireClass(professor, assignmentId);
  const db = getDb();
  const event = db.select().from(courseEvents).where(and(
    eq(courseEvents.id, eventId), eq(courseEvents.courseKey, cls.courseKey), inArray(courseEvents.groupId, classGroups(cls)),
    eq(courseEvents.kind, cls.kind), isNull(courseEvents.revokedAt),
  )).get();
  if (!event || (event.groupId !== cls.groupId && event.professorId !== professor.id)) throw new TeachingError("notFound");
  const now = Date.now();
  db.update(courseEvents).set({ revokedAt: now, updatedAt: now }).where(eq(courseEvents.id, event.id)).run();
  refreshCalendars(event.studentId ? [event.studentId] : classRoster(cls).map((s) => s.id));
}

/* ───────────────────────────── Assigning classes (administrators) ───────────────────────────── */

export interface TeachingOption {
  courseKey: string;
  courseName: string;
  courseAbbr: string | null;
  kind: EntryKind;
  /** Teacher names printed in the published timetable, to help pick the right class. */
  teachers: string[];
}

/** The classes of a group's timetable in the running term. */
export function teachingOptions(groupId: number): TeachingOption[] {
  const rows = getDb().select({ entry: entries, course: courses }).from(entryGroups)
    .innerJoin(entries, eq(entries.id, entryGroups.entryId))
    .innerJoin(courses, eq(courses.id, entries.courseId))
    .innerJoin(semesters, eq(semesters.id, entries.semesterId))
    .where(and(eq(entryGroups.groupId, groupId), eq(semesters.isCurrent, true))).all();
  const options = new Map<string, TeachingOption>();
  for (const { entry, course } of rows) {
    const id = `${course.key}|${entry.kind}`;
    const option = options.get(id)
      ?? { courseKey: course.key, courseName: course.name, courseAbbr: course.abbreviation, kind: entry.kind, teachers: [] };
    if (entry.teacher && !option.teachers.includes(entry.teacher)) option.teachers.push(entry.teacher);
    options.set(id, option);
  }
  return [...options.values()].sort((a, b) => a.courseName.localeCompare(b.courseName) || a.kind.localeCompare(b.kind));
}

/** Gives a professor a class. The caller has checked that an administrator is asking. */
export function assignClass(professorId: string, courseKey: string, groupId: number, kind: string) {
  const db = getDb();
  const professor = db.select({ role: users.role }).from(users).where(eq(users.id, professorId)).get();
  const option = teachingOptions(groupId).find((o) => o.courseKey === courseKey && o.kind === kind);
  if (professor?.role !== "professor" || !option) throw new TeachingError("notFound");
  db.insert(teachingAssignments).values({ professorId, courseKey, groupId, kind: option.kind }).onConflictDoNothing().run();
}

export function removeAssignment(assignmentId: number) {
  getDb().delete(teachingAssignments).where(eq(teachingAssignments.id, assignmentId)).run();
}

/** Every professor's classes, for the administration page. */
export function allAssignments(locale: Locale = "en"): TeachingClass[] {
  return getDb().select().from(teachingAssignments).all().flatMap((row) => describeClass(row, locale) ?? []);
}
