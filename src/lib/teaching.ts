import "server-only";
import { and, asc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { getDb } from "@/db";
import {
  classChanges, courseEvents, courses, entries, entryGroups, googleEventLinks, googleExceptions, semesters,
  teachingAssignments, userExtraCourses, users, type CourseEventType, type EntryKind,
} from "@/db/schema";
import type { Locale } from "@/i18n/config";
import type { User } from "./auth";
import { campusDate } from "./calendar-timing";
import { changesBySession, classKey, sessionKey, type ClassChange, type CourseEvent } from "./class-changes";
import { queueGoogleSync } from "./google-worker";
import { isPublicHoliday } from "./holidays";
import { describeGroup, eventsBetween, followedClasses, teachingWeek, type Semester } from "./schedule";
import { addDays, daysBetween, mondayOf, nowLocal, occursInWeek, weekday } from "./time";

/**
 * What professors and administrators do. Every professor function takes the signed-in
 * professor and checks the class is theirs: ids from a form are never trusted.
 */

export type TeachingErrorCode =
  | "forbidden" | "noSession" | "past" | "holiday" | "time" | "term" | "students" | "title" | "notFound";

export class TeachingError extends Error {
  constructor(readonly code: TeachingErrorCode) {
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
  /** The change in force for this date, if any. */
  change: ClassChange | null;
}

export interface RosterStudent {
  id: string;
  name: string;
  email: string;
}

const termEnd = (s: Semester) => (s.examEnd && s.examEnd > s.endDate ? s.examEnd : s.endDate);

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
  const today = nowLocal().date;
  return getDb().select().from(teachingAssignments).where(eq(teachingAssignments.professorId, professor.id)).all()
    .flatMap((row) => describeClass(row, locale) ?? [])
    .filter((c) => c.semester.isCurrent || termEnd(c.semester) >= today)
    .sort((a, b) => a.courseName.localeCompare(b.courseName) || a.groupLabel.localeCompare(b.groupLabel) || a.kind.localeCompare(b.kind));
}

export function requireClass(professor: Pick<User, "id" | "role">, assignmentId: number, locale: Locale = "en"): TeachingClass {
  const row = professor.role === "professor" && Number.isInteger(assignmentId)
    ? getDb().select().from(teachingAssignments)
      .where(and(eq(teachingAssignments.id, assignmentId), eq(teachingAssignments.professorId, professor.id))).get()
    : undefined;
  const found = row && describeClass(row, locale);
  if (!found) throw new TeachingError("forbidden");
  return found;
}

/** The students who follow this class, through their own group or as an extra course. */
export function classRoster(cls: Pick<TeachingClass, "courseKey" | "groupId">): RosterStudent[] {
  const db = getDb();
  const extra = db.select({ id: userExtraCourses.userId }).from(userExtraCourses)
    .where(eq(userExtraCourses.groupId, cls.groupId)).all().map((r) => r.id);
  return db.select().from(users)
    .where(and(ne(users.role, "professor"), or(eq(users.groupId, cls.groupId), extra.length ? inArray(users.id, extra) : undefined)))
    .all()
    .filter((u) => u.onboardedAt && followedClasses(u).has(classKey(cls.courseKey, cls.groupId)))
    .map((u) => ({ id: u.id, name: u.name, email: u.email }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The dates on which the published timetable holds this class. */
export function publishedSessions(cls: Pick<TeachingClass, "courseKey" | "groupId" | "kind" | "semester">, from: string, to: string): PublishedSession[] {
  const { semester } = cls;
  const rows = getDb().select({ entry: entries }).from(entryGroups)
    .innerJoin(entries, eq(entries.id, entryGroups.entryId))
    .innerJoin(courses, eq(courses.id, entries.courseId))
    .where(and(eq(entryGroups.groupId, cls.groupId), eq(courses.key, cls.courseKey), eq(entries.kind, cls.kind), eq(entries.semesterId, semester.id)))
    .all();
  const first = from > semester.startDate ? from : semester.startDate;
  const last = to < termEnd(semester) ? to : termEnd(semester);
  const sessions: PublishedSession[] = [];
  for (let date = first; date <= last; date = addDays(date, 1)) {
    if (isPublicHoliday(date)) continue;
    const n = date <= semester.endDate ? teachingWeek(semester, date) : null;
    for (const { entry } of rows) {
      if (entry.day !== weekday(date) || !occursInWeek(entry.weeks, n, mondayOf(date))) continue;
      sessions.push({
        entryId: entry.id, date, startMin: entry.startMin, endMin: entry.endMin,
        room: entry.room, teacher: entry.teacher, isSlotOption: entry.isSlotOption,
      });
    }
  }
  return sessions.sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);
}

/** Active changes and events of a class, each with the student it is for, if only one. */
export function classArrangements(cls: Pick<TeachingClass, "courseKey" | "groupId" | "kind">, from: string) {
  const db = getDb();
  const changes = db.select({ row: classChanges, student: users.name }).from(classChanges)
    .leftJoin(users, eq(users.id, classChanges.studentId))
    .where(and(eq(classChanges.courseKey, cls.courseKey), eq(classChanges.groupId, cls.groupId), eq(classChanges.kind, cls.kind), isNull(classChanges.revokedAt)))
    .orderBy(asc(classChanges.date), asc(classChanges.startMin)).all()
    .filter(({ row }) => row.date >= from || row.newDate >= from)
    .map(({ row, student }) => ({ ...row, student }));
  const events = db.select({ row: courseEvents, student: users.name }).from(courseEvents)
    .leftJoin(users, eq(users.id, courseEvents.studentId))
    .where(and(eq(courseEvents.courseKey, cls.courseKey), eq(courseEvents.groupId, cls.groupId), eq(courseEvents.kind, cls.kind), isNull(courseEvents.revokedAt)))
    .orderBy(asc(courseEvents.date), asc(courseEvents.startMin)).all()
    .filter(({ row }) => row.date >= from)
    .map(({ row, student }) => ({ ...row, student }));
  return { changes, events };
}

/**
 * The class's published dates with the change that applies to the whole group, or to one
 * student. Sessions moved from an earlier date to `from` or later are included.
 */
export function classSessions(cls: TeachingClass, from: string, to: string, studentId: string | null = null): ClassSession[] {
  const relevant = classArrangements(cls, from).changes
    .filter((c) => c.studentId === null || c.studentId === studentId)
    .map((c) => ({ ...c, professor: null }));
  const changes = changesBySession(relevant);
  const earlier = relevant.filter((c) => c.date < from && !c.cancelled).map((c) => c.date);
  const sessions = publishedSessions(cls, earlier.reduce((a, b) => (b < a ? b : a), from), to);
  return sessions.flatMap((s) => {
    const change = changes.get(sessionKey({ ...cls, date: s.date, startMin: s.startMin })) ?? null;
    return s.date >= from || (change && !change.cancelled && change.newDate >= from) ? [{ ...s, change }] : [];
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

/**
 * Sends the students' Google copies the new state: their own edits to single classes on
 * these dates give way, and the next sync runs right away.
 */
function refreshCalendars(userIds: string[], dates: { entryId: number; date: string }[] = []) {
  const db = getDb();
  for (const userId of userIds) {
    for (const entryId of new Set(dates.map((d) => d.entryId))) {
      const link = db.select().from(googleEventLinks)
        .where(and(eq(googleEventLinks.userId, userId), eq(googleEventLinks.uid, `entry-${entryId}`))).get();
      if (!link) continue;
      const changed = new Set(dates.filter((d) => d.entryId === entryId).map((d) => d.date));
      const mine = and(eq(googleExceptions.userId, userId), eq(googleExceptions.parentId, link.googleId));
      for (const exception of db.select().from(googleExceptions).where(mine).all()) {
        const start = exception.event.originalStartTime;
        if (start && changed.has(campusDate(start))) {
          db.delete(googleExceptions).where(and(mine, eq(googleExceptions.googleId, exception.googleId))).run();
        }
      }
    }
    queueGoogleSync(userId);
  }
}

export interface SessionChange {
  /** The published date and start time of the session. */
  date: string;
  startMin: number;
  /** Null for everyone in the class. */
  studentIds: string[] | null;
  /** Null cancels the session. */
  to: { date: string; startMin: number; endMin: number; room?: string | null } | null;
  note?: string | null;
  /** Also every later session of the same weekly slot. */
  following?: boolean;
}

/**
 * Moves or cancels a class on one date, or on that date and all following ones. The
 * published timetable is not rewritten: each affected date gets a change of its own.
 * Returns how many dates were changed.
 */
export function changeSession(professor: User, assignmentId: number, input: SessionChange): number {
  const cls = requireClass(professor, assignmentId);
  const roster = classRoster(cls);
  const students = targets(roster, input.studentIds);
  const matching = publishedSessions(cls, input.date, input.date).filter((s) => s.startMin === input.startMin);
  if (!matching.length) throw new TeachingError("noSession");
  if (input.date < nowLocal().date) throw new TeachingError("past");
  if (input.to) checkTarget(cls, input.to.date, input.to.startMin, input.to.endMin);

  const slot = new Set(matching.map((s) => s.entryId));
  const sessions = input.following
    ? publishedSessions(cls, input.date, termEnd(cls.semester))
      .filter((s) => s.startMin === input.startMin && weekday(s.date) === weekday(input.date) && slot.has(s.entryId))
    : matching;
  const shift = input.to ? daysBetween(input.date, input.to.date) : 0;
  const note = clean(input.note, 500);
  const now = Date.now();
  // Parallel published entries at the same time are one session to change.
  const dates = new Map(sessions.map((s) => [s.date, s]));

  getDb().transaction((tx) => {
    for (const session of dates.values()) {
      const newDate = addDays(session.date, shift);
      // A week whose new day is a holiday, or past the end of term, does not hold the class.
      const cancelled = !input.to || isPublicHoliday(newDate) || newDate > termEnd(cls.semester);
      for (const studentId of students ?? [null]) {
        const values = {
          professorId: professor.id, cancelled, note, updatedAt: now,
          newDate: cancelled ? session.date : newDate,
          newStartMin: cancelled ? session.startMin : input.to!.startMin,
          newEndMin: cancelled ? session.endMin : input.to!.endMin,
          room: cancelled ? null : clean(input.to!.room, 100),
        };
        const same = and(
          eq(classChanges.courseKey, cls.courseKey), eq(classChanges.groupId, cls.groupId), eq(classChanges.kind, cls.kind),
          eq(classChanges.date, session.date), eq(classChanges.startMin, session.startMin),
          studentId ? eq(classChanges.studentId, studentId) : isNull(classChanges.studentId),
          isNull(classChanges.revokedAt),
        );
        if (tx.select({ id: classChanges.id }).from(classChanges).where(same).get()) {
          tx.update(classChanges).set(values).where(same).run();
        } else {
          tx.insert(classChanges).values({
            ...values, courseKey: cls.courseKey, groupId: cls.groupId, kind: cls.kind, studentId,
            date: session.date, startMin: session.startMin,
          }).run();
        }
      }
    }
  });
  refreshCalendars(students ?? roster.map((s) => s.id), sessions);
  return dates.size;
}

/** Takes a change back: the session is as published again. */
export function revokeChange(professor: User, assignmentId: number, changeId: number) {
  const cls = requireClass(professor, assignmentId);
  const db = getDb();
  const where = and(
    eq(classChanges.id, changeId), eq(classChanges.courseKey, cls.courseKey), eq(classChanges.groupId, cls.groupId),
    eq(classChanges.kind, cls.kind), isNull(classChanges.revokedAt),
  );
  const change = db.select().from(classChanges).where(where).get();
  if (!change) throw new TeachingError("notFound");
  const now = Date.now();
  db.update(classChanges).set({ revokedAt: now, updatedAt: now }).where(where).run();
  refreshCalendars(change.studentId ? [change.studentId] : classRoster(cls).map((s) => s.id));
}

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
  const where = and(
    eq(courseEvents.id, eventId), eq(courseEvents.courseKey, cls.courseKey), eq(courseEvents.groupId, cls.groupId),
    eq(courseEvents.kind, cls.kind), isNull(courseEvents.revokedAt),
  );
  const event: CourseEvent | undefined = db.select().from(courseEvents).where(where).all().map((e) => ({ ...e, professor: null }))[0];
  if (!event) throw new TeachingError("notFound");
  const now = Date.now();
  db.update(courseEvents).set({ revokedAt: now, updatedAt: now }).where(where).run();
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
