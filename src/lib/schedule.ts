import "server-only";
import { and, asc, desc, eq, gte, inArray, lte, or, sql } from "drizzle-orm";
import { getDb } from "@/db";
import {
  attendance,
  buildings,
  courses,
  entries,
  entryGroups,
  examSpecializations,
  exams,
  faculties,
  groups,
  occurrenceOverrides,
  personalEvents,
  semesters,
  specializations,
  sponsoredEvents,
  sponsoredResponses,
  userCourses,
  userExtraCourses,
  userOverrides,
  type AttendanceStatus,
  type EntryKind,
} from "@/db/schema";
import type { Locale } from "@/i18n/config";
import { stripDiacritics } from "@/scraper/text";
import { common } from "@/i18n/messages/common";
import { calendar as calendarMessages } from "@/i18n/messages/calendar";
import { sponsoredNote } from "@/i18n/messages/sponsored";
import type { User } from "./auth";
import {
  changesBySession, classKey, groupsOfEntries, outranks, sharingGroups, teachingRows, type ClassChange, type CourseEvent,
} from "./class-changes";
import { campusRoomCode, campusRoomSite } from "./campuspath/known-room";
import { examAudience } from "./exam-audience";
import { sharedEventsFor } from "./group-events";
import { isPublicHoliday } from "./holidays";
import { isKeptWeek, keptSlot } from "./kept-weeks";
import { meetingsOf } from "./meetings";
import { calendarSlices, editorInterval } from "./calendar-timing";
import { applyGoogleSchedule, googleHiddenClasses, resetGoogleClass } from "./google-schedule";
import { addDays, busyEnd, daysBetween, describeWeeks, formatDate, formatMinutes, isDatedMeeting, mondayOf, occursInWeek, termEnd, weekday, weekEnd } from "./time";

/** Everything the calendar, the assistant and the exports need to know about one event. */
export interface CalEvent {
  id: string;
  type: "class" | "exam" | "personal" | "shared" | "sponsored" | "upt";
  kind: EntryKind | "exam" | "test" | "personal" | "shared" | "sponsored" | "upt";
  title: string;
  abbr: string | null;
  date: string;
  startMin: number;
  endMin: number;
  room: string | null;
  teacher: string | null;
  note: string | null;
  place: Place | null;
  entryId?: number;
  courseId?: number;
  examId?: number;
  personalId?: number;
  allDay?: boolean;
  privateCalendarEdit?: boolean;
  occurrence?: string;
  personalEditor?: { title: string; location: string; weekly: boolean; pattern: boolean;
    interval?: { date: string; endDate: string; startMin: number; endMin: number; allDay: boolean } };
  groupEventId?: string;
  sponsoredEventId?: string;
  /** A test or exam a professor added. */
  assessmentId?: number;
  /** An extra class a professor added. */
  sessionId?: number;
  /** The professor's change that put this class at this date and time. */
  changeId?: number;
  /** The professor who set this date, time or event: the student cannot move it. */
  setByProfessor?: string;
  /** Set for this student only, so contacts are told no more than that they are busy. */
  individual?: boolean;
  sourceUrl?: string;
  campusRoom?: string;
  moved?: boolean;
  /** For a class moved for one week only: the date it would normally be on. */
  originalDate?: string;
  /** A week from before a weekly move, still shown as it was: not a one-week move. */
  kept?: true;
  /** For a week moved once or kept: the date it is filed under. It stays through an edit in Google. */
  rowDate?: string;
  /** The entry repeats and can be rescheduled as a series. */
  recurring?: boolean;
  /**
   * Identifies the recurring series this occurrence belongs to, built from stable keys
   * so it survives re-scrapes.
   */
  seriesKey: string;
  /** Groups the series of one course (lecture, lab, …); equals `seriesKey` otherwise. */
  courseKey: string;
  attendance: AttendanceStatus | null;
  /** Original occurrence of a synced series whose sessions can share a displayed date. */
  attendanceOccurrence?: string;
  /** This mark predates occurrence keys and will be identified on the next attendance edit. */
  legacyAttendance?: boolean;
}

export function attendanceOccurrenceKey(event: CalEvent) {
  return event.attendanceOccurrence ?? event.originalDate ?? event.date;
}

/** A student's single-occurrence class moves, keyed by "entryId:originalDate". */
export function occurrenceMoves(userId: string) {
  const rows = getDb().select().from(occurrenceOverrides).where(eq(occurrenceOverrides.userId, userId)).all();
  return new Map(rows.map((o) => [`${o.entryId}:${o.date}`, o]));
}

export interface Place {
  name: string;
  address: string | null;
  lat: number;
  lng: number;
  /** The position on the map is approximate, or the building itself is a guess. */
  approximate: boolean;
  /** No rule matched the room code: this is the student's own faculty building, as a guess. */
  guessed?: boolean;
}

export type Semester = typeof semesters.$inferSelect & { weeks: string[] };

function withTeachingWeeks(row: typeof semesters.$inferSelect): Semester {
  return { ...row, weeks: JSON.parse(row.teachingWeeks) as string[] };
}

export function currentSemester(): Semester | null {
  const row = getDb().select().from(semesters).where(eq(semesters.isCurrent, true)).get();
  return row ? withTeachingWeeks(row) : null;
}

/** 1-based teaching week, including its public days off. Whole-week breaks and sessions return null. */
export function teachingWeek(semester: Semester, date: string): number | null {
  const index = semester.weeks.indexOf(mondayOf(date));
  return index === -1 ? null : index + 1;
}

/* ───────────────────────────── Places ───────────────────────────── */

/** The buildings table's entry for each building of the campus tour's room catalogue. */
const SITE_BUILDING: Record<string, string> = {
  electro: "ELECTRO", chimie: "CHIM", mecanica: "MEC", orologerie: "MEC", spm: "SPM", imf: "SPM",
  aspc: "ASPC", remus: "MPT", hidro: "HIDRO", constructii: "CT",
};

/** A site of the catalogue that is the building of one faculty, by the faculty's acronym. */
const SITE_FACULTY: Record<string, string> = { hunedoara: "fih" };

export function placeResolver(facultyId: number | null) {
  const db = getDb();
  const rules = db.select().from(buildings).orderBy(asc(buildings.priority)).all();
  const byCode = new Map(rules.map((b) => [b.code, b]));
  const faculty = facultyId ? db.select().from(faculties).where(eq(faculties.id, facultyId)).get() : undefined;
  const acronym = faculty?.shortName?.toLowerCase() ?? "";
  const compiled = rules.flatMap((b) => {
    if (!b.roomPattern) return [];
    const scope = b.scope.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (scope.length && !scope.includes(acronym)) return [];
    try {
      return [{ building: b, re: new RegExp(b.roomPattern, "i") }];
    } catch {
      return [];
    }
  });
  return (room: string | null): Place | null => {
    if (!room?.trim()) return null;
    const hit = compiled.find((c) => c.re.test(room.trim()));
    if (hit) {
      if (hit.building.code === "ONLINE") return null;
      return {
        name: hit.building.name,
        address: hit.building.address,
        lat: hit.building.lat,
        lng: hit.building.lng,
        approximate: /approx/i.test(hit.building.notes ?? ""),
      };
    }
    // The room catalogue behind the campus walkthroughs knows where many rooms are. A code it
    // has in one building only is placed there, so the calendar and the walkthrough agree
    // (a Mecanică class in C301B is in Electro, not "probably Mecanică").
    const site = campusRoomSite(room, faculty?.name);
    const known = site ? byCode.get(SITE_BUILDING[site] ?? "") : undefined;
    if (known) {
      return { name: known.name, address: known.address, lat: known.lat, lng: known.lng, approximate: /approx/i.test(known.notes ?? "") };
    }
    // The Hunedoara campus is its faculty's own building: there the faculty is not a guess.
    if (site && SITE_FACULTY[site] === acronym && faculty?.lat != null && faculty.lng != null) {
      return { name: faculty.name, address: faculty.address, lat: faculty.lat, lng: faculty.lng, approximate: true };
    }
    // An unrecognised room is most likely in the student's own faculty building.
    if (faculty?.lat != null && faculty.lng != null) {
      return { name: faculty.name, address: faculty.address, lat: faculty.lat, lng: faculty.lng, approximate: true, guessed: true };
    }
    return null;
  };
}

/**
 * The place behind a building name a link carries (`/campus?building=…`): a building of the
 * table, or the student's own faculty building, which is how a guess is named.
 */
export function placeByName(name: string, facultyId: number | null): Place | null {
  const db = getDb();
  const building = db.select().from(buildings).where(eq(buildings.name, name)).orderBy(asc(buildings.priority)).get();
  if (building && building.code !== "ONLINE") {
    return { name: building.name, address: building.address, lat: building.lat, lng: building.lng, approximate: /approx/i.test(building.notes ?? "") };
  }
  const faculty = facultyId ? db.select().from(faculties).where(eq(faculties.id, facultyId)).get() : undefined;
  if (faculty && faculty.name === name && faculty.lat != null && faculty.lng != null) {
    return { name: faculty.name, address: faculty.address, lat: faculty.lat, lng: faculty.lng, approximate: true, guessed: true };
  }
  return null;
}

/** The building of a site of the room catalogue ("electro"); null when unconfirmed or not in the table. */
export function placeBySite(site: string, facultyId: number | null): Place | null {
  const db = getDb();
  const code = SITE_BUILDING[site];
  const building = code ? db.select().from(buildings).where(eq(buildings.code, code)).get() : undefined;
  if (building) return placeByName(building.name, facultyId);
  // As above: the Hunedoara campus is its faculty's own building.
  const faculty = facultyId ? db.select().from(faculties).where(eq(faculties.id, facultyId)).get() : undefined;
  if (faculty && SITE_FACULTY[site] === faculty.shortName?.toLowerCase() && faculty.lat != null && faculty.lng != null) {
    return { name: faculty.name, address: faculty.address, lat: faculty.lat, lng: faculty.lng, approximate: true };
  }
  return null;
}

/* ───────────────────────────── A student's week ───────────────────────────── */

export interface WeekEntry {
  entryId: number;
  entryKey: string;
  courseId: number;
  courseKey: string;
  title: string;
  abbr: string | null;
  kind: EntryKind;
  day: number;
  startMin: number;
  endMin: number;
  weeks: string;
  room: string | null;
  teacher: string | null;
  note: string | null;
  moved: boolean;
  optionalCourse: boolean;
  /** The group through which the class is followed. */
  groupId: number;
  /** The published weekday, times and room, before the student's own changes. */
  officialDay: number;
  officialStartMin: number;
  officialEndMin: number;
  officialRoom: string | null;
}

export interface CourseChoice {
  courseId: number;
  name: string;
  abbr: string | null;
  isOptional: boolean;
  /** Whether the student may leave this course out of their timetable. */
  selectable: boolean;
  enrolled: boolean;
  /** Alternative slots (usually labs); the student attends exactly one. */
  slots: Array<{ entryId: number; kind: EntryKind; day: number; startMin: number; endMin: number; room: string | null }>;
  chosenSlotId: number | null;
  fixedCount: number;
  /** The group followed for a course added from another timetable. */
  extraGroupId: number | null;
  /**
   * The student's group already has this kind of class at a fixed time, and the slots are
   * sessions held besides it ("PC (l) - grupe suplimentare"): nothing is missing from the
   * timetable while none is picked.
   */
  slotsAreExtra: boolean;
}

/** A course with alternative slots and none picked, whose class is therefore not in the timetable. */
export function needsSlot(c: CourseChoice): boolean {
  return c.enrolled && c.slots.length > 0 && !c.chosenSlotId && !c.slotsAreExtra;
}

type GroupRow = { entry: typeof entries.$inferSelect; course: typeof courses.$inferSelect };
/** A timetable row the student follows; `extraGroupId` marks a course added from another group. */
type StudentRow = GroupRow & { extraGroupId?: number };

interface GroupData {
  rows: GroupRow[];
}

function loadGroup(groupId: number, semesterId: number): GroupData {
  const rows = getDb()
    .select({ entry: entries, course: courses })
    .from(entryGroups)
    .innerJoin(entries, eq(entries.id, entryGroups.entryId))
    .innerJoin(courses, eq(courses.id, entries.courseId))
    .where(and(eq(entryGroups.groupId, groupId), eq(entries.semesterId, semesterId)))
    .all();
  return { rows };
}

/** Sessions of the courses a student added from other groups, in the group they chose to follow. */
function loadExtras(userId: string, semesterId: number): StudentRow[] {
  return getDb()
    .select({ entry: entries, course: courses, extraGroupId: userExtraCourses.groupId })
    .from(userExtraCourses)
    .innerJoin(entryGroups, eq(entryGroups.groupId, userExtraCourses.groupId))
    .innerJoin(entries, and(eq(entries.id, entryGroups.entryId), eq(entries.courseId, userExtraCourses.courseId)))
    .innerJoin(courses, eq(courses.id, entries.courseId))
    .where(and(eq(userExtraCourses.userId, userId), eq(entries.semesterId, semesterId)))
    .all();
}

/** The group's timetable plus the student's extra courses. A course already in the group's timetable is not added twice. */
function loadStudent(user: Pick<User, "id" | "groupId">, semesterId: number): StudentRow[] {
  if (!user.groupId) return [];
  const own: StudentRow[] = loadGroup(user.groupId, semesterId).rows;
  const ownCourses = new Set(own.map((r) => r.course.id));
  const seen = new Set<number>();
  const extras = loadExtras(user.id, semesterId).filter((r) => {
    if (ownCourses.has(r.course.id) || seen.has(r.entry.id)) return false;
    seen.add(r.entry.id);
    return true;
  });
  return [...own, ...extras];
}

/** Whether a timetable entry belongs to the student's group or to one of their extra courses. */
export function studentOwnsEntry(user: Pick<User, "id" | "groupId">, entryId: number): boolean {
  if (!user.groupId) return false;
  const db = getDb();
  const own = db.select({ id: entryGroups.entryId }).from(entryGroups)
    .where(and(eq(entryGroups.entryId, entryId), eq(entryGroups.groupId, user.groupId))).get();
  if (own) return true;
  return !!db.select({ id: entries.id }).from(userExtraCourses)
    .innerJoin(entryGroups, eq(entryGroups.groupId, userExtraCourses.groupId))
    .innerJoin(entries, and(eq(entries.id, entryGroups.entryId), eq(entries.courseId, userExtraCourses.courseId)))
    .where(and(eq(userExtraCourses.userId, user.id), eq(entries.id, entryId))).get();
}

/** Electives start in year 3 of a bachelor's programme (and run through master's). */
const ELECTIVES_FROM_YEAR = 3;

/**
 * Per-course choices for a student: which courses they follow and which alternative
 * slot they attend.
 *
 * Published electives and courses marked optional by an administrator start
 * unticked. From year 3 students can also untick their other courses.
 */
export function courseChoices(user: Pick<User, "id" | "groupId" | "year">, semester: Semester): CourseChoice[] {
  if (!user.groupId) return [];
  const rows = loadStudent(user, semester.id);
  const picks = new Map(
    getDb().select().from(userCourses).where(eq(userCourses.userId, user.id)).all().map((p) => [p.courseId, p]),
  );
  const byCourse = new Map<number, CourseChoice>();
  const required = new Set(rows.filter((r) => !r.extraGroupId && !r.entry.publishedOptional).map((r) => r.course.id));
  for (const { entry, course, extraGroupId } of rows) {
    let c = byCourse.get(course.id);
    if (!c) {
      const pick = picks.get(course.id);
      // The student added an extra course on purpose: it counts as followed until they untick it.
      const optional = !extraGroupId && (course.isOptional || !required.has(course.id));
      c = {
        courseId: course.id,
        name: course.name,
        abbr: course.abbreviation,
        isOptional: optional,
        selectable: optional || !!extraGroupId || (user.year ?? 0) >= ELECTIVES_FROM_YEAR,
        enrolled: pick ? pick.enrolled : !optional,
        slots: [],
        chosenSlotId: pick?.slotEntryId ?? null,
        fixedCount: 0,
        slotsAreExtra: false,
        extraGroupId: extraGroupId ?? null,
      };
      byCourse.set(course.id, c);
    }
    if (entry.isSlotOption) {
      c.slots.push({ entryId: entry.id, kind: entry.kind, day: entry.day, startMin: entry.startMin, endMin: entry.endMin, room: entry.room });
    } else c.fixedCount++;
  }
  const fixedKinds = new Map<number, Set<EntryKind>>();
  for (const { entry, course } of rows) {
    if (!entry.isSlotOption) fixedKinds.set(course.id, (fixedKinds.get(course.id) ?? new Set()).add(entry.kind));
  }
  for (const c of byCourse.values()) {
    c.slotsAreExtra = c.slots.length > 0 && c.slots.every((s) => fixedKinds.get(c.courseId)?.has(s.kind));
    c.slots.sort((a, b) => a.day - b.day || a.startMin - b.startMin);
    if (c.chosenSlotId && !c.slots.some((s) => s.entryId === c.chosenSlotId)) c.chosenSlotId = null;
  }
  return [...byCourse.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The student's effective weekly timetable after choices and personal overrides. */
export function studentWeek(user: Pick<User, "id" | "groupId" | "year">, semester: Semester): WeekEntry[] {
  if (!user.groupId) return [];
  const rows = loadStudent(user, semester.id);
  const choices = new Map(courseChoices(user, semester).map((c) => [c.courseId, c]));
  const overrides = new Map(
    getDb().select().from(userOverrides).where(eq(userOverrides.userId, user.id)).all().map((o) => [o.entryId, o]),
  );
  const out: WeekEntry[] = [];
  for (const { entry, course, extraGroupId } of rows) {
    const choice = choices.get(course.id)!;
    if (!choice.enrolled) continue;
    if (entry.isSlotOption && choice.chosenSlotId !== entry.id) continue;
    const o = overrides.get(entry.id);
    if (o?.hidden) continue;
    const moved = !!o && (o.day != null || o.startMin != null || o.room != null);
    out.push({
      entryId: entry.id,
      entryKey: entry.key,
      courseId: course.id,
      courseKey: course.key,
      title: course.name,
      abbr: course.abbreviation,
      kind: entry.kind,
      day: o?.day ?? entry.day,
      startMin: o?.startMin ?? entry.startMin,
      endMin: o?.endMin ?? entry.endMin,
      weeks: entry.weeks,
      room: o?.room ?? entry.room,
      teacher: entry.teacher,
      note: o?.note ?? null,
      moved,
      optionalCourse: choice.isOptional,
      groupId: extraGroupId ?? user.groupId,
      officialDay: entry.day,
      officialStartMin: entry.startMin,
      officialEndMin: entry.endMin,
      officialRoom: entry.room,
    });
  }
  return out.sort((a, b) => a.day - b.day || a.startMin - b.startMin);
}

/** The published timetable shared by a group. Lookups can also include its electives and alternative lab slots. */
export function groupWeek(groupId: number, semester: Semester, { includeOptions = false } = {}): WeekEntry[] {
  return loadGroup(groupId, semester.id)
    .rows.filter(({ entry, course }) => includeOptions || (!entry.isSlotOption && !entry.publishedOptional && !course.isOptional))
    .map(({ entry, course }) => ({
      entryId: entry.id,
      entryKey: entry.key,
      courseId: course.id,
      courseKey: course.key,
      title: course.name,
      abbr: course.abbreviation,
      kind: entry.kind,
      day: entry.day,
      startMin: entry.startMin,
      endMin: entry.endMin,
      weeks: entry.weeks,
      room: entry.room,
      teacher: entry.teacher,
      note: null,
      moved: false,
      optionalCourse: false,
      groupId,
      officialDay: entry.day,
      officialStartMin: entry.startMin,
      officialEndMin: entry.endMin,
      officialRoom: entry.room,
    }));
}

/* ───────────────────────────── What professors changed ───────────────────────────── */

export interface FollowedClass {
  courseId: number;
  courseKey: string;
  groupId: number;
  name: string;
  abbr: string | null;
}

/**
 * The classes a student follows, in any term: what professors' changes, tests and extra
 * sessions are matched against. A course the student left unticked is not among them.
 *
 * `of` finds the class a professor's row reaches: one followed through the row's own
 * group, or one with a meeting that group attends too (a shared lecture, a lab slot).
 * `attends` says whether a timetable entry is one of the student's meetings.
 */
export function followedClasses(user: Pick<User, "id" | "groupId" | "year">, semesterId?: number) {
  const byGroup = new Map<string, FollowedClass>();
  const meetings: Array<{ entryId: number; kind: EntryKind; slot: boolean; cls: FollowedClass }> = [];
  const terms = user.groupId
    ? getDb().select().from(semesters).where(semesterId ? eq(semesters.id, semesterId) : undefined).all().map(withTeachingWeeks)
    : [];
  for (const semester of terms) {
    const choices = new Map(courseChoices(user, semester).map((c) => [c.courseId, c]));
    for (const { entry, course, extraGroupId } of loadStudent(user, semester.id)) {
      const choice = choices.get(course.id);
      if (!choice?.enrolled) continue;
      const groupId = extraGroupId ?? user.groupId!;
      const cls = { courseId: course.id, courseKey: course.key, groupId, name: course.name, abbr: course.abbreviation };
      byGroup.set(classKey(course.key, groupId), cls);
      if (!entry.isSlotOption || choice.chosenSlotId === entry.id) {
        meetings.push({ entryId: entry.id, kind: entry.kind, slot: entry.isSlotOption, cls });
      }
    }
  }
  let linked: ReturnType<typeof groupsOfEntries> | undefined;
  return {
    /**
     * With `fixedOnly`, a lab slot open to other groups does not make their class the
     * student's: what a group's professor sets for "the whole class" is for that class.
     */
    of(row: { courseKey: string; groupId: number; kind: EntryKind }, { fixedOnly = false } = {}): FollowedClass | undefined {
      const own = byGroup.get(classKey(row.courseKey, row.groupId));
      if (own) return own;
      linked ??= groupsOfEntries(meetings.map((m) => m.entryId));
      const through = meetings.filter((m) => m.cls.courseKey === row.courseKey && m.kind === row.kind && linked!.get(m.entryId)?.has(row.groupId));
      const slotsCount = !fixedOnly || through.every((m) => !m.slot) || !hasFixedMeetings(row);
      return (slotsCount ? through[0] : through.find((m) => !m.slot))?.cls;
    },
    attends: (entryId: number) => meetings.some((m) => m.entryId === entryId),
    /** The student's own meetings of one activity of a course. */
    entriesOf: (row: { courseKey: string; kind: EntryKind }) =>
      meetings.filter((m) => m.cls.courseKey === row.courseKey && m.kind === row.kind).map((m) => m.entryId),
  };
}

/** Whether the student removed an activity from their timetable (an exempt lab): every meeting of it is hidden. */
export function optedOut(userId: string, followed: ReturnType<typeof followedClasses>) {
  let hidden: Set<number> | undefined;
  return (row: { courseKey: string; kind: EntryKind }) => {
    const mine = followed.entriesOf(row);
    if (!mine.length) return false;
    hidden ??= new Set([
      ...getDb().select({ id: userOverrides.entryId }).from(userOverrides)
        .where(and(eq(userOverrides.userId, userId), eq(userOverrides.hidden, true))).all().map((r) => r.id),
      ...googleHiddenClasses(userId),
    ]);
    return mine.every((id) => hidden!.has(id));
  };
}

/** Whether a group's class has meetings everyone in it attends, besides alternative slots. */
function hasFixedMeetings(row: { courseKey: string; groupId: number; kind: EntryKind }) {
  return !!getDb().select({ id: entries.id }).from(entryGroups)
    .innerJoin(entries, eq(entries.id, entryGroups.entryId))
    .innerJoin(courses, eq(courses.id, entries.courseId))
    .where(and(eq(entryGroups.groupId, row.groupId), eq(courses.key, row.courseKey), eq(entries.kind, row.kind), eq(entries.isSlotOption, false)))
    .get();
}

/** `followedClasses` for many students: those with no choices of their own share one answer. */
export function followedByMany(students: Array<Pick<User, "id" | "groupId" | "year">>, semesterId: number) {
  const db = getDb();
  const ids = students.map((s) => s.id);
  const personal = new Set(ids.length ? [
    ...db.selectDistinct({ id: userCourses.userId }).from(userCourses).where(inArray(userCourses.userId, ids)).all(),
    ...db.selectDistinct({ id: userExtraCourses.userId }).from(userExtraCourses).where(inArray(userExtraCourses.userId, ids)).all(),
  ].map((row) => row.id) : []);
  const shared = new Map<string, ReturnType<typeof followedClasses>>();
  return (student: Pick<User, "id" | "groupId" | "year">) => {
    if (personal.has(student.id)) return followedClasses(student, semesterId);
    const key = `${student.groupId}|${student.year}`;
    let followed = shared.get(key);
    if (!followed) shared.set(key, followed = followedClasses(student, semesterId));
    return followed;
  };
}

interface StudentTeaching {
  changes: Map<string, ClassChange>;
  events: Array<CourseEvent & { course: FollowedClass }>;
}

/** The professors' rows that reach this student, or null when there are none. */
function studentTeaching(user: Pick<User, "id" | "groupId" | "year">): StudentTeaching | null {
  if (!user.groupId) return null;
  const extra = getDb().select({ groupId: userExtraCourses.groupId }).from(userExtraCourses)
    .where(eq(userExtraCourses.userId, user.id)).all();
  const rows = teachingRows(sharingGroups([...new Set([user.groupId, ...extra.map((e) => e.groupId)])]), user.id);
  if (!rows.changes.length && !rows.events.length) return null;
  const followed = followedClasses(user);
  const left = optedOut(user.id, followed);
  return {
    changes: changesBySession(rows.changes.filter((c) => followed.of(c))),
    events: rows.events.flatMap((e) => {
      const course = followed.of(e, { fixedOnly: e.studentId === null });
      // An extra class for everyone is not for someone who left the activity; a test still is.
      const skipped = e.type === "session" && e.studentId === null && left(e);
      return course && !skipped ? [{ ...e, course }] : [];
    }),
  };
}

export interface ChangedSession {
  change: ClassChange;
  entry: typeof entries.$inferSelect;
  course: typeof courses.$inferSelect;
}

/** How a week is named in `replaced`: by the class entry and the Monday of the week. */
export const replacedKey = (entryId: number, date: string) => `${entryId}|${mondayOf(date)}`;

/**
 * What professors changed in one term of the student's timetable. `replaced` names the
 * weeks in which the published session no longer takes place as published; `moved` are
 * the sessions that take place instead.
 */
function termChanges(user: Pick<User, "id" | "groupId" | "year">, semester: Semester, teaching: StudentTeaching, week: WeekEntry[]) {
  const replaced = new Set<string>();
  const moved: ChangedSession[] = [];
  /** Ids of the changes that reach a session this student attends. */
  const applied = new Set<number>();
  const rows = teaching.changes.size ? loadStudent(user, semester.id) : [];
  const meetings = meetingsOf(getDb(), [...teaching.changes.values()]);
  const shown = new Set(week.map((e) => e.entryId));
  // A class the student deleted in Google stays deleted, whatever changes for the group.
  if (rows.length) for (const id of googleHiddenClasses(user.id)) shown.delete(id);
  /** The change in force for one meeting on one date: two groups' rows can name the same one. */
  const winners = new Map<string, ChangedSession>();
  const choices = new Map(rows.length ? courseChoices(user, semester).map((c) => [c.courseId, c]) : []);
  for (const change of teaching.changes.values()) {
    const named = meetings.get(change.id)!;
    for (const { entry, course } of rows) {
      if (!named.includes(entry.id)) continue;
      // Only the lab slot the student attends; and a change made for the whole group leaves
      // a class the student hid as hidden.
      if (entry.isSlotOption && choices.get(course.id)?.chosenSlotId !== entry.id) continue;
      if (change.studentId === null && !shown.has(entry.id)) continue;
      const key = `${entry.id}|${change.date}`;
      const held = winners.get(key);
      if (!held || outranks(change, held.change) > 0) winners.set(key, { change, entry, course });
    }
  }
  for (const { change, entry, course } of winners.values()) {
    replaced.add(replacedKey(entry.id, change.date));
    applied.add(change.id);
    if (!change.cancelled && !moved.some((m) => m.change.id === change.id)) moved.push({ change, entry, course });
  }
  return { replaced, moved, applied };
}

/**
 * The student's changed sessions of one term, for exports: the same ones the calendar
 * draws.
 */
export function professorChanges(user: Pick<User, "id" | "groupId" | "year">, semester: Semester) {
  const teaching = studentTeaching(user);
  if (!teaching) return { replaced: new Set<string>(), moved: [] as ChangedSession[], applied: new Set<number>() };
  return termChanges(user, semester, teaching, studentWeek(user, semester));
}

/** Extra classes professors added for the student. */
export function extraSessions(user: Pick<User, "id" | "groupId" | "year">, from?: string, to?: string) {
  const teaching = studentTeaching(user);
  if (!teaching) return [];
  return teaching.events.filter((e) => e.type === "session" && (!from || e.date >= from) && (!to || e.date <= to));
}

/* ───────────────────────────── Exams ───────────────────────────── */

/** An exam from the faculty's published list, or a test or exam a professor added. */
export interface UserExam {
  id: number;
  /** "exam-<id>" or "assessment-<id>": the two are numbered separately. */
  uid: string;
  /** Stable across re-imports; study plans and attendance refer to it. */
  key: string;
  kind: "exam" | "test";
  courseName: string;
  courseAbbr: string | null;
  date: string;
  startMin: number;
  endMin: number;
  room: string | null;
  teacher: string | null;
  audience: string | null;
  /** Set on the professor's own tests and exams. */
  assessment?: { id: number; title: string; note: string | null; individual: boolean };
}

export function examsForUser(
  user: Pick<User, "id" | "groupId" | "specializationId" | "year">,
  from?: string,
  to?: string,
): UserExam[] {
  const published: UserExam[] = !user.specializationId || !user.year ? [] : getDb()
    .select({ exam: exams })
    .from(examSpecializations)
    .innerJoin(exams, eq(exams.id, examSpecializations.examId))
    .where(
      and(
        eq(examSpecializations.specializationId, user.specializationId),
        eq(exams.year, user.year),
        from ? gte(exams.date, from) : undefined,
        to ? lte(exams.date, to) : undefined,
      ),
    )
    .all()
    .map(({ exam }) => ({ ...exam, uid: `exam-${exam.id}`, kind: "exam" as const }));
  const teaching = studentTeaching(user);
  const added: UserExam[] = (teaching?.events ?? []).flatMap((e) => {
    if (e.type === "session" || (from && e.date < from) || (to && e.date > to)) return [];
    return [{
      id: e.id, uid: `assessment-${e.id}`, key: `assessment:${e.id}`, kind: e.type,
      courseName: e.course.name, courseAbbr: e.course.abbr, date: e.date, startMin: e.startMin, endMin: e.endMin,
      room: e.room, teacher: e.professor, audience: null,
      assessment: { id: e.id, title: e.title, note: e.note, individual: e.studentId !== null },
    }];
  });
  return [...published, ...added].sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);
}

/* ───────────────────────────── Calendar events ───────────────────────────── */

/** Only events the student explicitly added belong in their timetable and exports. */
export function savedSponsoredEvents(userId: string, { from, to, id }: { from?: string; to?: string; id?: string } = {}) {
  return getDb().select({
    id: sponsoredEvents.id, title: sponsoredEvents.title, sponsor: sponsoredEvents.sponsor,
    date: sponsoredEvents.date, startMin: sponsoredEvents.startMin, endMin: sponsoredEvents.endMin,
    location: sponsoredEvents.location, description: sponsoredEvents.description,
  }).from(sponsoredResponses).innerJoin(sponsoredEvents, eq(sponsoredEvents.id, sponsoredResponses.eventId))
    .where(and(eq(sponsoredResponses.userId, userId), eq(sponsoredResponses.response, "saved"), eq(sponsoredEvents.cancelled, false),
      from ? gte(sponsoredEvents.date, from) : undefined, to ? lte(sponsoredEvents.date, to) : undefined,
      id ? eq(sponsoredEvents.id, id) : undefined)).all();
}

/**
 * Expands the student's effective schedule into dated events. `locale` is the language
 * of the short notes on each event ("odd weeks", "moved by you"); data for the assistant
 * model stays in English.
 */
function originalEvents(
  user: Pick<User, "id" | "facultyId" | "specializationId" | "year" | "groupId">,
  from: string,
  to: string,
  locale: Locale = "en",
  /** Collects the weeks in which a professor's change replaces the published class. */
  replaced?: Set<string>,
): CalEvent[] {
  const t = common[locale].time;
  const place = placeResolver(user.facultyId);
  const events: CalEvent[] = [];
  const once = [...occurrenceMoves(user.id).values()];
  // By week, so that a one-week move still counts after the weekly class is moved to another day.
  const movedOnce = new Set(once.map((o) => replacedKey(o.entryId, o.date)));
  // A kept week holds what was on screen, even a session a series moved in Google put on a holiday.
  const movedHere = once.filter((o) => o.newDate >= from && o.newDate <= to && (!isPublicHoliday(o.newDate) || isKeptWeek(o)));
  // The date a moved class would have been on, as its note says it.
  const day = (date: string) => formatDate(date, { weekday: "short", day: "numeric", month: "short" }, locale);
  const teaching = studentTeaching(user);
  const arrivals = [...(teaching?.changes.values() ?? [])].filter((c) => !c.cancelled && c.newDate >= from && c.newDate <= to);
  // A class deleted in Google takes the weeks kept from before a weekly move with it.
  const deleted = new Set(movedHere.length ? googleHiddenClasses(user.id) : []);

  // Every term the range touches, up to the end of its exam session (dated meetings can fall there).
  const terms = user.groupId ? getDb().select().from(semesters).all().map(withTeachingWeeks) : [];
  for (const semester of terms) {
    const end = termEnd(semester);
    const teachingEnd = weekEnd(semester.endDate);
    const first = from > semester.startDate ? from : semester.startDate;
    const last = to < end ? to : end;
    const inTerm = ({ date }: { date: string }) => date >= semester.startDate && date <= end;
    if (first > last && !movedHere.some(inTerm) && !arrivals.some(inTerm)) continue;
    const week = studentWeek(user, semester);
    const changed = teaching ? termChanges(user, semester, teaching, week) : null;
    for (const key of changed?.replaced ?? []) replaced?.add(key);
    for (let date = first; date <= last; date = addDays(date, 1)) {
      if (isPublicHoliday(date)) continue;
      // Weekly classes need a teaching week. A dated meeting can also fall in a break or the session.
      const n = date >= semester.startDate && date <= teachingEnd ? teachingWeek(semester, date) : null;
      const monday = mondayOf(date);
      const dayOfWeek = weekday(date);
      for (const e of week) {
        if (e.day !== dayOfWeek || !occursInWeek(e.weeks, n, monday)) continue;
        // Moved for this week only: it appears on its new date instead (below).
        if (movedOnce.has(replacedKey(e.entryId, date)) || changed?.replaced.has(replacedKey(e.entryId, date))) continue;
        events.push({
          id: `e:${e.entryId}:${date}`,
          type: "class",
          kind: e.kind,
          title: e.title,
          abbr: e.abbr,
          date,
          startMin: e.startMin,
          endMin: e.endMin,
          room: e.room,
          teacher: e.teacher,
          note: [describeWeeks(e.weeks, locale), e.endMin === e.startMin ? t.endTimeUnpublished : null,
            e.moved ? t.movedByYou : null, e.note].filter(Boolean).join(" · ") || null,
          place: place(e.room),
          entryId: e.entryId,
          recurring: semester.isCurrent && !isDatedMeeting(e.weeks),
          courseId: e.courseId,
          moved: e.moved,
          seriesKey: `e:${e.entryKey}`,
          courseKey: `c:${e.courseKey}`,
          attendance: null,
        });
      }
    }
    const byEntry = new Map(week.map((e) => [e.entryId, e]));
    for (const o of movedHere) {
      const e = byEntry.get(o.entryId);
      // What the professor set for a week wins over the student's own move of it.
      if (!e || changed?.replaced.has(replacedKey(o.entryId, o.date))) continue;
      // A week kept from before a weekly move reads as a class of the timetable, not as a one-week move.
      const held = keptSlot(o);
      const kept = isKeptWeek(o);
      if (kept && deleted.has(o.entryId)) continue;
      // There no room means the published one, not the one the weekly class has now.
      const room = o.room ?? (held ? e.officialRoom : e.room);
      const changedFromPublished = !(o.newDate === o.date && weekday(o.date) === e.officialDay
        && o.startMin === e.officialStartMin && o.endMin === e.officialEndMin && room === e.officialRoom);
      events.push({
        id: `e:${e.entryId}:${o.date}`,
        type: "class",
        kind: e.kind,
        title: e.title,
        abbr: e.abbr,
        date: o.newDate,
        startMin: o.startMin,
        endMin: o.endMin,
        room,
        teacher: e.teacher,
        note: kept
          ? [describeWeeks(e.weeks, locale), o.endMin === o.startMin ? t.endTimeUnpublished : null,
            changedFromPublished ? t.movedByYou : null, e.note].filter(Boolean).join(" · ") || null
          : t.movedOnce(`${day(o.date)} ${formatMinutes(held?.startMin ?? e.startMin)}`),
        place: place(room),
        entryId: e.entryId,
        courseId: e.courseId,
        moved: kept ? changedFromPublished : true,
        ...(kept ? { kept: true as const, recurring: semester.isCurrent && !isDatedMeeting(e.weeks) } : {}),
        originalDate: o.date,
        rowDate: o.date,
        seriesKey: `e:${e.entryKey}`,
        courseKey: `c:${e.courseKey}`,
        attendance: null,
      });
    }
    for (const { change, entry, course } of changed?.moved ?? []) {
      if (change.newDate < from || change.newDate > to) continue;
      const room = change.room ?? entry.room;
      const professor = change.professor ?? t.aProfessor;
      events.push({
        id: `e:${entry.id}:${change.date}`,
        type: "class",
        kind: entry.kind,
        title: course.name,
        abbr: course.abbreviation,
        date: change.newDate,
        startMin: change.newStartMin,
        endMin: change.newEndMin,
        room,
        teacher: entry.teacher,
        note: [t.movedByProfessor(professor, `${day(change.date)} ${formatMinutes(entry.startMin)}`), change.note]
          .filter(Boolean).join(" · "),
        place: place(room),
        entryId: entry.id,
        courseId: course.id,
        originalDate: change.date,
        changeId: change.id,
        setByProfessor: professor,
        individual: change.studentId !== null,
        seriesKey: `e:${entry.key}`,
        courseKey: `c:${course.key}`,
        attendance: null,
      });
    }
  }

  for (const session of teaching?.events ?? []) {
    if (session.type !== "session" || session.date < from || session.date > to) continue;
    const { course } = session;
    const professor = session.professor ?? t.aProfessor;
    events.push({
      id: `s:${session.id}`,
      type: "class",
      kind: session.kind,
      title: course.name,
      abbr: course.abbr,
      date: session.date,
      startMin: session.startMin,
      endMin: session.endMin,
      room: session.room,
      teacher: session.professor,
      note: [session.title || t.extraSession, t.addedByProfessor(professor), session.note].filter(Boolean).join(" · "),
      place: place(session.room),
      courseId: course.courseId,
      sessionId: session.id,
      setByProfessor: professor,
      individual: session.studentId !== null,
      seriesKey: `s:${session.id}`,
      courseKey: `c:${session.courseKey}`,
      attendance: null,
    });
  }

  for (const x of examsForUser(user, from, to)) {
    const added = x.assessment;
    const professor = added ? x.teacher ?? t.aProfessor : undefined;
    const id = added ? `x:assessment:${added.id}` : `x:${x.id}`;
    events.push({
      id,
      type: "exam",
      kind: x.kind,
      title: x.courseName,
      abbr: x.courseAbbr,
      date: x.date,
      startMin: x.startMin,
      endMin: x.endMin,
      room: x.room,
      teacher: x.teacher,
      note: [
        added ? added.title : examAudience(x.audience, locale),
        x.endMin === x.startMin ? t.endTimeUnpublished : null,
        professor ? t.addedByProfessor(professor) : null,
        added?.note,
      ].filter(Boolean).join(" · ") || null,
      place: place(x.room),
      ...(added
        ? { assessmentId: added.id, setByProfessor: professor, individual: added.individual }
        : { examId: x.id }),
      seriesKey: `x:${x.key}`,
      courseKey: `x:${x.key}`,
      attendance: null,
    });
  }

  const personal = getDb().select().from(personalEvents).where(eq(personalEvents.userId, user.id)).all();
  for (const p of personal) {
    const dates: string[] = [];
    if (p.date) {
      if (p.date >= from && p.date <= to) dates.push(p.date);
    } else if (p.day) {
      const span = daysBetween(from, to);
      const first = (p.day - weekday(from) + 7) % 7;
      for (let i = first; i <= span; i += 7) dates.push(addDays(from, i));
    }
    const timing = p.calendarTiming;
    const interval = timing ? editorInterval(timing) : undefined;
    const slices = timing ? calendarSlices(timing, from, to) : dates.map(date => ({ date, startMin: p.startMin, endMin: p.endMin, allDay: false, occurrence: undefined }));
    for (const { date, startMin, endMin, allDay, occurrence } of slices) {
      events.push({
        id: occurrence ? `p:${p.id}:${date}:${occurrence}` : `p:${p.id}:${date}`,
        type: "personal",
        kind: "personal",
        title: p.title,
        abbr: null,
        date,
        startMin, endMin, allDay, occurrence,
        attendanceOccurrence: timing?.recurrence?.length ? occurrence : undefined,
        personalEditor: { title: p.title, location: p.location ?? "", weekly: !!p.day || !!timing?.recurrence?.length, pattern: !!timing?.recurrence?.length, interval },
        room: p.location,
        teacher: null,
        note: p.description || (p.day ? t.everyWeek : null),
        place: null,
        personalId: p.id,
        recurring: !!p.day || !!timing?.recurrence?.length,
        seriesKey: `p:${p.id}`,
        courseKey: `p:${p.id}`,
        attendance: null,
      });
    }
  }

  for (const e of sharedEventsFor(user.id, from, to)) {
    events.push({
      id: `g:${e.id}`, groupEventId: e.id, type: "shared", kind: "shared", title: e.title,
      date: e.date, startMin: e.startMin, endMin: e.endMin, room: e.location,
      abbr: null, teacher: null, note: null, place: null,
      seriesKey: `g:${e.id}`, courseKey: `g:${e.id}`, attendance: null,
    });
  }

  for (const e of savedSponsoredEvents(user.id, { from, to })) {
    const key = `s:${e.id}`;
    events.push({
      id: key, seriesKey: key, courseKey: key, sponsoredEventId: e.id, type: "sponsored", kind: "sponsored",
      title: e.title, date: e.date, startMin: e.startMin, endMin: e.endMin, room: e.location || null,
      note: sponsoredNote(e, locale),
      abbr: null, teacher: null, place: null, attendance: null,
    });
  }

  return events;
}

export function eventsBetween(
  user: Pick<User, "id" | "facultyId" | "specializationId" | "year" | "groupId">,
  from: string, to: string, locale: Locale = "en",
): CalEvent[] {
  const read = (first: string, last: string) => originalEvents(user, first, last, locale);
  const replaced = new Set<string>();
  const events = applyGoogleSchedule(user.id, from, to, originalEvents(user, from, to, locale, replaced), read,
    (entryId, date) => replaced.has(replacedKey(entryId, date)));
  const byDay = new Map<string, CalEvent[]>();
  for (const e of events) {
    e.title ||= calendarMessages[locale].personal.untitled;
    if (!e.place) e.campusRoom = campusRoomCode(e.room);
    const key = `${e.seriesKey}|${e.date}`;
    const day = byDay.get(key);
    if (day) day.push(e);
    else byDay.set(key, [e]);
  }
  const marks = getDb().select({ seriesKey: attendance.seriesKey, date: attendance.date, status: attendance.status,
    occurrenceKey: attendance.occurrenceKey, startMin: attendance.startMin }).from(attendance)
    .where(and(eq(attendance.userId, user.id), gte(attendance.date, from), lte(attendance.date, to)))
    .orderBy(desc(attendance.occurrenceKey)).all(); // Match explicit keys before legacy rows.
  for (const mark of marks) {
    const day = byDay.get(`${mark.seriesKey}|${mark.date}`);
    if (!day) continue;
    const event = mark.occurrenceKey
      ? day.find(e => attendanceOccurrenceKey(e) === mark.occurrenceKey)
      : day.find(e => !e.attendance && e.startMin === mark.startMin) ?? day.find(e => !e.attendance);
    if (event) {
      event.attendance = mark.status;
      if (!mark.occurrenceKey) event.legacyAttendance = true;
    }
  }

  return events.sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin || a.endMin - b.endMin);
}

/* ───────────────────────────── Free time ───────────────────────────── */

export interface FreeSlot {
  date: string;
  startMin: number;
  endMin: number;
}

/** Gaps of at least `minMinutes` between busy intervals, inside the working day. */
export function freeSlots(
  busy: Array<{ date: string; startMin: number; endMin: number }>,
  from: string,
  to: string,
  opts: { dayStart?: number; dayEnd?: number; minMinutes?: number; weekdaysOnly?: boolean } = {},
): FreeSlot[] {
  const { dayStart = 8 * 60, dayEnd = 20 * 60, minMinutes = 60, weekdaysOnly = true } = opts;
  const out: FreeSlot[] = [];
  const span = Math.min(daysBetween(from, to), 60);
  for (let i = 0; i <= span; i++) {
    const date = addDays(from, i);
    if (weekdaysOnly && weekday(date) > 5) continue;
    const day = busy.filter((b) => b.date === date).sort((a, b) => a.startMin - b.startMin);
    let cursor = dayStart;
    for (const b of day) {
      // Clip to the working day, so an evening event cannot produce a slot ending before it starts.
      const gapEnd = Math.min(b.startMin, dayEnd);
      if (gapEnd - cursor >= minMinutes) out.push({ date, startMin: cursor, endMin: gapEnd });
      cursor = Math.max(cursor, busyEnd(b));
    }
    if (dayEnd - cursor >= minMinutes) out.push({ date, startMin: cursor, endMin: dayEnd });
  }
  return out;
}

/** Whether two time ranges on the same day overlap; back-to-back ranges do not. */
export function overlaps(a: { startMin: number; endMin: number }, b: { startMin: number; endMin: number }): boolean {
  return a.startMin < busyEnd(b) && b.startMin < busyEnd(a);
}

export interface SlotQuery {
  from: string;
  to: string;
  durationMin: number;
  /** Earliest start on any day. Default 08:00. */
  dayStart?: number;
  /** Latest end on any day. Default 20:00. */
  dayEnd?: number;
  /** Nothing is offered before this moment (normally "now"). */
  notBefore?: { date: string; minutes: number };
  /** Allowed weekdays, 1 = Monday … 7 = Sunday. Empty or missing means every day. */
  weekdays?: number[];
  /** Start times already offered or turned down. */
  exclude?: Array<{ date: string; startMin: number }>;
  /** How many options to return. Default 3. */
  count?: number;
}

/**
 * Concrete options for an activity of a given length, earliest first. Starts are
 * rounded up to the quarter hour, and every free gap contributes its earliest start
 * before any gap contributes a second one, so a short list spreads over different
 * parts of the week instead of offering 14:00, 15:00 and 16:00 of the same afternoon.
 */
export function suggestSlots(busy: Array<{ date: string; startMin: number; endMin: number }>, q: SlotQuery): FreeSlot[] {
  const { durationMin, dayStart = 8 * 60, dayEnd = 20 * 60, count = 3 } = q;
  const allowed = q.weekdays?.length ? new Set(q.weekdays) : null;
  const excluded = new Set((q.exclude ?? []).map((x) => `${x.date} ${x.startMin}`));
  const step = Math.max(durationMin, 60);

  const perGap: FreeSlot[][] = [];
  for (const gap of freeSlots(busy, q.from, q.to, { dayStart, dayEnd, minMinutes: durationMin, weekdaysOnly: false })) {
    if (allowed && !allowed.has(weekday(gap.date))) continue;
    let start = gap.startMin;
    if (q.notBefore) {
      if (gap.date < q.notBefore.date) continue;
      if (gap.date === q.notBefore.date) start = Math.max(start, q.notBefore.minutes);
    }
    start = Math.ceil(start / 15) * 15;
    const options: FreeSlot[] = [];
    for (let s = start; s + durationMin <= gap.endMin; s += step) {
      if (!excluded.has(`${gap.date} ${s}`)) options.push({ date: gap.date, startMin: s, endMin: s + durationMin });
    }
    if (options.length) perGap.push(options);
  }

  const picked: FreeSlot[] = [];
  for (let pass = 0; picked.length < count && perGap.some((o) => o.length > pass); pass++) {
    for (const options of perGap) {
      if (picked.length >= count) break;
      if (options[pass]) picked.push(options[pass]);
    }
  }
  return picked.sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);
}

/** Busy intervals of a whole group's shared timetable over a date range. */
export function groupBusy(groupId: number, from: string, to: string) {
  const semester = currentSemester();
  if (!semester) return [];
  const week = groupWeek(groupId, semester);
  const linked = groupsOfEntries(week.map((e) => e.entryId));
  // What professors set for the whole group. Arrangements with single students are theirs.
  const rows = teachingRows(sharingGroups([groupId]), null);
  const meetings = meetingsOf(getDb(), rows.changes);
  const shares = (e: WeekEntry, row: { courseKey: string; groupId: number; kind: EntryKind }) =>
    e.courseKey === row.courseKey && e.kind === row.kind && !!linked.get(e.entryId)?.has(row.groupId);
  /** The change in force for each of the group's meetings, by entry and published date. */
  const changes = new Map<string, { change: ClassChange; title: string }>();
  for (const change of [...rows.changes].sort(outranks)) {
    for (const e of week) {
      if (meetings.get(change.id)!.includes(e.entryId)) changes.set(`${e.entryId}|${change.date}`, { change, title: e.title });
    }
  }
  const busy: Array<{ date: string; startMin: number; endMin: number; title: string }> = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    if (isPublicHoliday(date)) continue;
    const n = teachingWeek(semester, date);
    const monday = mondayOf(date);
    for (const e of week) {
      if (e.day !== weekday(date) || !occursInWeek(e.weeks, n, monday)) continue;
      if (changes.has(`${e.entryId}|${date}`)) continue;
      busy.push({ date, startMin: e.startMin, endMin: e.endMin, title: e.title });
    }
  }
  // Parallel entries share one change, listed once.
  for (const { change: c, title } of new Map([...changes.values()].map((x) => [x.change.id, x])).values()) {
    if (!c.cancelled && c.newDate >= from && c.newDate <= to) {
      busy.push({ date: c.newDate, startMin: c.newStartMin, endMin: c.newEndMin, title });
    }
  }
  for (const e of rows.events) {
    const entry = e.groupId === groupId ? week.find((w) => w.courseKey === e.courseKey) : week.find((w) => shares(w, e));
    if (entry && e.date >= from && e.date <= to) busy.push({ date: e.date, startMin: e.startMin, endMin: e.endMin, title: entry.title });
  }
  return busy.sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);
}

/* ───────────────────────────── Lookups for pickers ───────────────────────────── */

export function describeGroup(groupId: number | null, locale: Locale = "en") {
  if (!groupId) return null;
  const row = getDb()
    .select({ group: groups, spec: specializations, faculty: faculties })
    .from(groups)
    .innerJoin(specializations, eq(specializations.id, groups.specializationId))
    .innerJoin(faculties, eq(faculties.id, specializations.facultyId))
    .where(eq(groups.id, groupId))
    .get();
  if (!row) return null;
  const label = [row.group.series, row.group.name].filter(Boolean).join(" · ") || common[locale].time.wholeYear;
  return { ...row, label };
}

/** The asker's own programme and series, for `findGroups` to prefer. */
export function ownCohort(user: Pick<User, "specializationId" | "groupId">): { specializationId: number | null; series: string | null } {
  const group = user.groupId ? getDb().select({ series: groups.series }).from(groups).where(eq(groups.id, user.groupId)).get() : undefined;
  return { specializationId: user.specializationId, series: group?.series || null };
}

/** Finds groups by a loose text query ("TI 3.2", "calculatoare anul 3 grupa 1.1"). */
export function findGroups(
  query: string,
  facultyId: number | null,
  preferYear: number | null = null,
  limit = 8,
  /** The asker's own programme and series: "2.1" then means the 2.1 next door, not another programme's. */
  prefer: { specializationId?: number | null; series?: string | null } = {},
) {
  const all = getDb()
    .select({ group: groups, spec: specializations })
    .from(groups)
    .innerJoin(specializations, eq(specializations.id, groups.specializationId))
    .where(facultyId ? eq(specializations.facultyId, facultyId) : undefined)
    .all();
  const tokens = query.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").split(/[^a-z0-9.]+/).filter(Boolean);
  const scored = all
    .map((r) => {
      const hay = `${r.spec.name} ${r.spec.code ?? ""} ${r.group.series} ${r.group.name} an ${r.group.year} year ${r.group.year}`
        .toLowerCase()
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "");
      const words = hay.split(/[^a-z0-9.]+/);
      let score = tokens.reduce((n, t) => n + (words.includes(t) ? 2 : hay.includes(t) ? 1 : 0), 0);
      // "TI 3.2" exists in several years; a student most likely means their own.
      if (score > 0 && preferYear && r.group.year === preferYear) score += 0.5;
      // Smaller nudges than the year's, so they only order groups that match the text equally well.
      if (score > 0 && prefer.specializationId && r.spec.id === prefer.specializationId) score += 0.2;
      if (score > 0 && prefer.series && r.group.series === prefer.series) score += 0.1;
      return { ...r, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}


/** Individual hidden classes offered for restoration in Settings and by Poli. */
export function hiddenClasses(userId: string, semesterId?: number) {
  if (!semesterId) return [];
  const db = getDb();
  const hidden = db
    .select({ id: entries.id, name: courses.name, kind: entries.kind, day: entries.day, time: entries.startMin,
      movedDay: userOverrides.day, movedTime: userOverrides.startMin })
    .from(userOverrides)
    .innerJoin(entries, eq(entries.id, userOverrides.entryId))
    .innerJoin(courses, eq(courses.id, entries.courseId))
    .where(and(eq(userOverrides.userId, userId), eq(userOverrides.hidden, true), eq(entries.semesterId, semesterId)))
    .orderBy(entries.day, entries.startMin).all();
  const ids = googleHiddenClasses(userId).filter(id => !hidden.some(e => e.id === id));
  if (ids.length) {
    const remote = db.select({ id: entries.id, name: courses.name, kind: entries.kind, day: entries.day, time: entries.startMin })
      .from(entries).innerJoin(courses, eq(courses.id, entries.courseId))
      .where(and(eq(entries.semesterId, semesterId), inArray(entries.id, ids))).all();
    hidden.push(...remote.map(row => ({ ...row, movedDay: null, movedTime: null })));
  }
  return hidden;
}

export function unhideClass(userId: string, entryId: number) {
  const ownClass = and(eq(userOverrides.userId, userId), eq(userOverrides.entryId, entryId), eq(userOverrides.hidden, true));
  const restored = resetGoogleClass(userId, entryId, true);
  return getDb().update(userOverrides).set({ hidden: false, updatedAt: new Date().toISOString() }).where(ownClass).run().changes > 0 || restored;
}

/* ───────────────────────────── Timetable review ───────────────────────────── */

export interface ReviewActivity {
  entryId: number;
  kind: EntryKind;
  day: number;
  startMin: number;
  endMin: number;
  weeks: string;
  room: string | null;
  teacher: string | null;
  /** The student took it out of their timetable (here, in the calendar, or by deleting it in Google). */
  hidden: boolean;
  /** Where the student moved it every week, when they did. */
  moved: { day: number; startMin: number; endMin: number; room: string | null } | null;
}

export type ReviewCourse = CourseChoice & {
  /** The sessions every student of the group attends (alternative slots are in `slots`). */
  activities: ReviewActivity[];
  hiddenSlotIds: number[];
  /** For an extra course: the group whose sessions the student follows. */
  extraGroup: { groupId: number; label: string; specialization: string; year: number } | null;
};

/** Every course in the student's timetable with all its sessions, for the student to check and correct. */
export function timetableReview(user: Pick<User, "id" | "groupId" | "year">, semester: Semester, locale: Locale = "en"): ReviewCourse[] {
  if (!user.groupId) return [];
  const rows = loadStudent(user, semester.id);
  const overrides = new Map(
    getDb().select().from(userOverrides).where(eq(userOverrides.userId, user.id)).all().map((o) => [o.entryId, o]),
  );
  const remoteHidden = new Set(googleHiddenClasses(user.id));
  const activities = new Map<number, ReviewActivity[]>();
  for (const { entry } of rows) {
    if (entry.isSlotOption) continue;
    const o = overrides.get(entry.id);
    const moved = o && (o.day != null || o.startMin != null || o.room != null)
      ? { day: o.day ?? entry.day, startMin: o.startMin ?? entry.startMin, endMin: o.endMin ?? entry.endMin, room: o.room ?? entry.room }
      : null;
    const list = activities.get(entry.courseId) ?? [];
    list.push({
      entryId: entry.id, kind: entry.kind, day: entry.day, startMin: entry.startMin, endMin: entry.endMin,
      weeks: entry.weeks, room: entry.room, teacher: entry.teacher,
      hidden: !!o?.hidden || remoteHidden.has(entry.id), moved,
    });
    activities.set(entry.courseId, list);
  }
  const choices = courseChoices(user, semester);
  const extraGroups = new Map<number, ReviewCourse["extraGroup"]>();
  for (const c of choices) {
    if (!c.extraGroupId || extraGroups.has(c.extraGroupId)) continue;
    const g = describeGroup(c.extraGroupId, locale);
    if (g) extraGroups.set(c.extraGroupId, { groupId: c.extraGroupId, label: g.label, specialization: g.spec.code ?? g.spec.name, year: g.group.year });
  }
  const order = (a: ReviewActivity) => kindRank(a.kind) * 10_000 + a.day * 1_440 + a.startMin;
  return choices
    .map((c) => ({
      ...c,
      hiddenSlotIds: c.slots.map((s) => s.entryId).filter((id) => overrides.get(id)?.hidden || remoteHidden.has(id)),
      activities: (activities.get(c.courseId) ?? []).sort((a, b) => order(a) - order(b)),
      extraGroup: c.extraGroupId ? extraGroups.get(c.extraGroupId) ?? null : null,
    }))
    // The group's own courses first, then the ones the student added.
    .sort((a, b) => Number(!!a.extraGroupId) - Number(!!b.extraGroupId) || a.name.localeCompare(b.name));
}

const KIND_RANK: EntryKind[] = ["course", "seminar", "lab", "project", "other"];
function kindRank(kind: EntryKind) {
  const i = KIND_RANK.indexOf(kind);
  return i === -1 ? KIND_RANK.length : i;
}

export interface ExtraCourseOption {
  courseId: number;
  name: string;
  abbr: string | null;
  year: number | null;
  groups: Array<{
    groupId: number;
    specialization: string;
    year: number;
    label: string;
    sessions: Array<{ kind: EntryKind; day: number; startMin: number; endMin: number }>;
  }>;
}

/**
 * Courses of the current semester the student could add from another group: a retake, or an
 * elective taught elsewhere. Searches the student's faculty by course name or abbreviation.
 */
export function extraCourseOptions(
  user: Pick<User, "id" | "groupId" | "facultyId">, semester: Semester, query: string, locale: Locale = "en", limit = 12,
): ExtraCourseOption[] {
  const q = stripDiacritics(query.trim()).toLowerCase();
  if (q.length < 2 || !user.groupId) return [];
  const db = getDb();
  const taken = new Set(loadStudent(user, semester.id).map((r) => r.course.id));
  const pattern = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const found = db.select().from(courses)
    .where(and(
      eq(courses.semesterId, semester.id),
      user.facultyId ? eq(courses.facultyId, user.facultyId) : undefined,
      or(
        sql`fold_name(${courses.name}) LIKE ${pattern} ESCAPE '\\'`,
        sql`fold_name(coalesce(${courses.abbreviation}, '')) LIKE ${pattern} ESCAPE '\\'`,
      ),
    ))
    .orderBy(asc(courses.name)).limit(60).all()
    .filter((c) => !taken.has(c.id));
  if (!found.length) return [];
  const rows = db.select({ entry: entries, group: groups, spec: specializations })
    .from(entries)
    .innerJoin(entryGroups, eq(entryGroups.entryId, entries.id))
    .innerJoin(groups, eq(groups.id, entryGroups.groupId))
    .innerJoin(specializations, eq(specializations.id, groups.specializationId))
    .where(and(eq(entries.semesterId, semester.id), inArray(entries.courseId, found.map((c) => c.id))))
    .all();
  const wholeYear = common[locale].time.wholeYear;
  return found
    .map((course) => {
      const byGroup = new Map<number, ExtraCourseOption["groups"][number]>();
      for (const { entry, group, spec } of rows) {
        if (entry.courseId !== course.id || group.id === user.groupId) continue;
        let g = byGroup.get(group.id);
        if (!g) {
          g = { groupId: group.id, specialization: spec.code ?? spec.name, year: group.year,
            label: [group.series, group.name].filter(Boolean).join(" · ") || wholeYear, sessions: [] };
          byGroup.set(group.id, g);
        }
        if (!g.sessions.some((s) => s.kind === entry.kind && s.day === entry.day && s.startMin === entry.startMin)) {
          g.sessions.push({ kind: entry.kind, day: entry.day, startMin: entry.startMin, endMin: entry.endMin });
        }
      }
      const options = [...byGroup.values()]
        .map((g) => ({ ...g, sessions: g.sessions.sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.day - b.day || a.startMin - b.startMin) }))
        .sort((a, b) => a.specialization.localeCompare(b.specialization) || a.year - b.year || a.label.localeCompare(b.label, undefined, { numeric: true }));
      return { courseId: course.id, name: course.name, abbr: course.abbreviation, year: course.year, groups: options };
    })
    .filter((c) => c.groups.length > 0)
    .slice(0, limit);
}

/** Adds a course from another group to the student's timetable. False when the group has no sessions of it this semester. */
export function addExtraCourse(user: Pick<User, "id" | "groupId">, courseId: number, groupId: number): boolean {
  const semester = currentSemester();
  if (!semester || !user.groupId || groupId === user.groupId) return false;
  const db = getDb();
  const taught = db.select({ id: entries.id }).from(entries)
    .innerJoin(entryGroups, eq(entryGroups.entryId, entries.id))
    .where(and(eq(entries.courseId, courseId), eq(entries.semesterId, semester.id), eq(entryGroups.groupId, groupId))).get();
  if (!taught) return false;
  if (loadGroup(user.groupId, semester.id).rows.some((r) => r.course.id === courseId)) return false;
  db.transaction((tx) => {
    tx.insert(userExtraCourses).values({ userId: user.id, courseId, groupId })
      .onConflictDoUpdate({ target: [userExtraCourses.userId, userExtraCourses.courseId], set: { groupId } }).run();
    // A fresh start: followed, with no lab slot picked yet.
    tx.insert(userCourses).values({ userId: user.id, courseId, enrolled: true, slotEntryId: null })
      .onConflictDoUpdate({ target: [userCourses.userId, userCourses.courseId], set: { enrolled: true, slotEntryId: null } }).run();
  });
  return true;
}

/** Takes an added course out of the student's timetable again, with the changes they made to it. */
export function removeExtraCourse(userId: string, courseId: number): boolean {
  const db = getDb();
  return db.transaction((tx) => {
    const removed = tx.delete(userExtraCourses)
      .where(and(eq(userExtraCourses.userId, userId), eq(userExtraCourses.courseId, courseId))).run().changes > 0;
    if (!removed) return false;
    tx.delete(userCourses).where(and(eq(userCourses.userId, userId), eq(userCourses.courseId, courseId))).run();
    const ids = tx.select({ id: entries.id }).from(entries).where(eq(entries.courseId, courseId)).all().map((e) => e.id);
    if (ids.length) {
      tx.delete(userOverrides).where(and(eq(userOverrides.userId, userId), inArray(userOverrides.entryId, ids))).run();
      tx.delete(occurrenceOverrides).where(and(eq(occurrenceOverrides.userId, userId), inArray(occurrenceOverrides.entryId, ids))).run();
    }
    return true;
  });
}
