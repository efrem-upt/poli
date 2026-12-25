import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import {
  courses, entries, entryGroups, faculties, googleEventLinks, groups, occurrenceOverrides, semesters, specializations, users,
} from "@/db/schema";
import { createUser, type User } from "@/lib/auth";
import { exportItems, toICS } from "@/lib/export";
import { localFields } from "@/lib/google-event";
import { eventsBetween, examsForUser, groupBusy } from "@/lib/schedule";
import { upcomingExams } from "@/lib/study-plan";
import {
  addCourseEvent, assignClass, changeSession, classesOf, classRoster, revokeChange, revokeCourseEvent, studentBusy,
  teachingOptions, TeachingError, classArrangements, classSessions,
} from "@/lib/teaching";

// Teaching week 8 of semester 1, 2026–2027. 1 December (a Tuesday) is a public holiday.
const NOW = "2026-11-20T08:00:00Z";
const TUE = "2026-11-24";
const THU = "2026-11-26";
const HOLIDAY = "2026-12-01";
const WEEK = ["2026-11-23", "2026-11-29"] as const;

let professor: User;
let stranger: User;
let ana: User;
let bogdan: User;
let carol: User;
let groupId: number;
let otherGroup: number;
let labId: number;
let classId: number;

beforeAll(() => {
  vi.stubEnv("DATABASE_PATH", ":memory:");
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterAll(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

beforeEach(() => {
  vi.setSystemTime(new Date(NOW));
  vi.stubGlobal("__uptDb", undefined);
  const db = getDb();
  const semester = db.select().from(semesters).where(and(eq(semesters.academicYear, "2026-2027"), eq(semesters.number, 1))).get()!;
  db.update(semesters).set({ isCurrent: false }).run();
  db.update(semesters).set({ isCurrent: true }).where(eq(semesters.id, semester.id)).run();
  const faculty = db.insert(faculties).values({ slug: "ac", name: "Automation", shortName: "AC" }).returning().get();
  const spec = db.insert(specializations).values({ facultyId: faculty.id, degree: "bachelor", name: "Computers", slug: "computers" }).returning().get();
  groupId = db.insert(groups).values({ specializationId: spec.id, year: 1, name: "1.1" }).returning().get().id;
  otherGroup = db.insert(groups).values({ specializationId: spec.id, year: 1, name: "1.2" }).returning().get().id;
  const course = db.insert(courses)
    .values({ key: "ac-programming", semesterId: semester.id, facultyId: faculty.id, name: "Programming", abbreviation: "PC", year: 1 })
    .returning().get();
  const lab = (key: string, group: number) => {
    const row = db.insert(entries)
      .values({ key, semesterId: semester.id, courseId: course.id, kind: "lab", day: 2, startMin: 720, endMin: 840, room: "B1", teacher: "Ada", rawText: key })
      .returning().get();
    db.insert(entryGroups).values({ entryId: row.id, groupId: group }).run();
    return row.id;
  };
  labId = lab("lab-1", groupId);
  lab("lab-2", otherGroup);

  const account = (id: string, values: Partial<typeof users.$inferInsert> = {}) => db.insert(users)
    .values({ id, name: id, email: `${id}@example.org`, passwordHash: "x", feedToken: id, facultyId: faculty.id,
      specializationId: spec.id, year: 1, groupId, onboardedAt: "2026-09-01", ...values })
    .returning().get();
  professor = account("ada", { role: "professor", groupId: null, onboardedAt: null });
  stranger = account("eve", { role: "professor", groupId: null, onboardedAt: null });
  ana = account("ana");
  bogdan = account("bogdan");
  carol = account("carol", { groupId: otherGroup });
  assignClass(professor.id, course.key, groupId, "lab");
  classId = classesOf(professor)[0].id;
});

const labs = (user: User, from: string = WEEK[0], to: string = WEEK[1]) =>
  eventsBetween(user, from, to).filter((e) => e.kind === "lab")
    .map((e) => ({ date: e.date, startMin: e.startMin, by: e.setByProfessor, room: e.room }));
const published = [{ date: TUE, startMin: 720, by: undefined, room: "B1" }];
const move = (studentIds: string[] | null, startMin = 840, extra: { following?: boolean; date?: string; to?: string } = {}) =>
  changeSession(professor, classId, {
    date: extra.date ?? TUE, startMin: 720, studentIds, following: extra.following,
    to: { date: extra.to ?? THU, startMin, endMin: startMin + 120, room: "C3" },
  });
const failure = (run: () => unknown) => {
  try { run(); } catch (e) { if (e instanceof TeachingError) return e.code; throw e; }
  return null;
};

describe("assigning classes", () => {
  it("offers the classes of a group and lists only the students who follow one", () => {
    expect(teachingOptions(groupId)).toEqual([expect.objectContaining({ courseName: "Programming", kind: "lab", teachers: ["Ada"] })]);
    expect(classRoster(classesOf(professor)[0]).map((s) => s.id)).toEqual(["ana", "bogdan"]);
    expect(classesOf(stranger)).toEqual([]);
    expect(failure(() => assignClass(ana.id, "ac-programming", groupId, "lab"))).toBe("notFound");
  });
});

describe("moving and cancelling", () => {
  it("moves one date, everywhere the student sees it, and nothing else", () => {
    expect(move(null)).toBe(1);
    expect(labs(ana)).toEqual([{ date: THU, startMin: 840, by: "ada", room: "C3" }]);
    expect(labs(carol)).toEqual(published);
    expect(labs(ana, "2026-12-07", "2026-12-13")).toEqual([{ date: "2026-12-08", startMin: 720, by: undefined, room: "B1" }]);
    // The new day alone, and the old day alone.
    expect(labs(ana, THU, THU)).toHaveLength(1);
    expect(labs(ana, TUE, TUE)).toEqual([]);
    expect(groupBusy(groupId, ...WEEK).map((b) => [b.date, b.startMin])).toEqual([[THU, 840]]);

    const items = exportItems(ana);
    expect(items.find((i) => i.uid === `entry-${labId}`)!.exdates).toContain(TUE);
    const moved = items.find((i) => i.uid.startsWith("change-"))!;
    expect([moved.date, moved.startMin, moved.location.split(",")[0]]).toEqual([THU, 840, "C3"]);
    expect(toICS(items)).toContain(`UID:${moved.uid}@upt-orar`);
  });

  it("keeps a change for one student to that student, above the group's", () => {
    move(null);
    move(["bogdan"], 960);
    expect(labs(ana)).toEqual([{ date: THU, startMin: 840, by: "ada", room: "C3" }]);
    expect(labs(bogdan)).toEqual([{ date: THU, startMin: 960, by: "ada", room: "C3" }]);
    expect(eventsBetween(bogdan, ...WEEK)[0].individual).toBe(true);
    expect(classArrangements(classesOf(professor)[0], TUE).changes.map((c) => c.student)).toEqual([null, "bogdan"]);
    expect(groupBusy(groupId, ...WEEK).map((b) => b.startMin)).toEqual([840]);
  });

  it("moves this and all following dates", () => {
    const count = move(null, 720, { date: "2026-12-08", to: "2026-12-09", following: true });
    expect(count).toBeGreaterThan(3);
    expect(labs(ana)).toEqual(published);
    expect(labs(ana, "2026-12-07", "2026-12-20").map((e) => e.date)).toEqual(["2026-12-09", "2026-12-16"]);
    const sessions = classSessions(classesOf(professor)[0], "2026-12-07", "2026-12-20");
    expect(sessions.map((s) => s.change?.newDate)).toEqual(["2026-12-09", "2026-12-16"]);
  });

  it("wins over the student's own move of that week", () => {
    getDb().insert(occurrenceOverrides)
      .values({ userId: ana.id, entryId: labId, date: TUE, newDate: "2026-11-27", startMin: 600, endMin: 720 }).run();
    expect(labs(ana).map((e) => e.date)).toEqual(["2026-11-27"]);
    move(null);
    expect(labs(ana).map((e) => e.date)).toEqual([THU]);
    expect(exportItems(ana).some((i) => i.uid === `entry-${labId}-${TUE}`)).toBe(false);
  });

  it("cancels a date and restores it when withdrawn", () => {
    changeSession(professor, classId, { date: TUE, startMin: 720, studentIds: null, to: null });
    expect(labs(ana)).toEqual([]);
    expect(groupBusy(groupId, ...WEEK)).toEqual([]);
    revokeChange(professor, classId, classArrangements(classesOf(professor)[0], TUE).changes[0].id);
    expect(labs(ana)).toEqual(published);
  });

  it("is not undone by edits in Google Calendar", () => {
    move(null);
    const item = exportItems(ana).find((i) => i.uid.startsWith("change-"))!;
    getDb().insert(googleEventLinks).values({
      userId: ana.id, uid: item.uid, googleId: "g1", base: localFields(item), origin: "poli",
      remote: { id: "g1", status: "cancelled" }, overrides: { summary: "Gone" },
    }).run();
    expect(labs(ana)).toEqual([{ date: THU, startMin: 840, by: "ada", room: "C3" }]);
    expect(exportItems(ana).find((i) => i.uid === item.uid)!.title).toBe(item.title);
  });
});

describe("tests and extra classes", () => {
  const add = (type: "test" | "session", studentIds: string[] | null) => addCourseEvent(professor, classId, {
    type, title: type === "test" ? "Pointers" : "", date: THU, startMin: 600, endMin: 660, room: "B2", studentIds,
  });

  it("shows a test to the chosen student only, without planning study for it", () => {
    add("test", ["ana"]);
    const [test] = examsForUser(ana);
    expect(test).toMatchObject({ kind: "test", courseName: "Programming", teacher: "ada", assessment: { title: "Pointers", individual: true } });
    expect(test.uid).toBe(`assessment-${test.assessment!.id}`);
    expect(examsForUser(bogdan)).toEqual([]);
    expect(upcomingExams(ana)).toEqual([]);
    expect(eventsBetween(ana, THU, THU)).toEqual([expect.objectContaining({
      id: `x:assessment:${test.assessment!.id}`, type: "exam", kind: "test", setByProfessor: "ada",
    })]);
    expect(exportItems(ana).find((i) => i.uid === test.uid)!.title).toContain("Test: Programming");

    revokeCourseEvent(professor, classId, test.assessment!.id);
    expect(examsForUser(ana)).toEqual([]);
    expect(eventsBetween(ana, THU, THU)).toEqual([]);
  });

  it("adds an extra class for the group", () => {
    add("session", null);
    for (const student of [ana, bogdan]) {
      expect(labs(student, THU, THU)).toEqual([{ date: THU, startMin: 600, by: "ada", room: "B2" }]);
    }
    expect(labs(carol, THU, THU)).toEqual([]);
    expect(groupBusy(groupId, THU, THU)).toHaveLength(1);
    expect(exportItems(ana).some((i) => i.uid.startsWith("session-"))).toBe(true);
  });

  it("tells a professor when a student is busy, never with what", () => {
    add("session", null);
    expect(studentBusy(classesOf(professor)[0], "ana", THU, THU)).toEqual([{ date: THU, startMin: 600, endMin: 660 }]);
    expect(failure(() => studentBusy(classesOf(professor)[0], "carol", THU, THU))).toBe("students");
  });
});

describe("what is refused", () => {
  const change = (who: User, patch: Partial<Parameters<typeof changeSession>[2]> = {}) => failure(() =>
    changeSession(who, classId, { date: TUE, startMin: 720, studentIds: null, to: null, ...patch }));

  it("refuses anyone but the assigned professor", () => {
    expect(change(stranger)).toBe("forbidden");
    expect(change(ana)).toBe("forbidden");
    expect(change({ ...professor, role: "student" })).toBe("forbidden");
    expect(failure(() => addCourseEvent(stranger, classId, { type: "test", title: "x", date: THU, startMin: 1, endMin: 2, studentIds: null }))).toBe("forbidden");
  });

  it("refuses other students, past dates, holidays and empty times", () => {
    expect(change(professor, { studentIds: ["carol"] })).toBe("students");
    expect(change(professor, { studentIds: [] })).toBe("students");
    expect(change(professor, { date: "2026-11-17" })).toBe("past");
    expect(change(professor, { startMin: 1 })).toBe("noSession");
    expect(change(professor, { to: { date: HOLIDAY, startMin: 720, endMin: 840 } })).toBe("holiday");
    expect(change(professor, { to: { date: THU, startMin: 840, endMin: 840 } })).toBe("time");
    expect(change(professor, { to: { date: "2027-09-01", startMin: 720, endMin: 840 } })).toBe("term");
    expect(labs(ana)).toEqual(published);
  });
});

it("makes an address listed in PROFESSOR_EMAILS a professor", () => {
  vi.stubEnv("PROFESSOR_EMAILS", " Ion.Pop@cs.upt.ro ");
  const user = createUser({ email: "ion.pop@cs.upt.ro", name: "Ion Pop", password: "long-password" });
  expect(user.role).toBe("professor");
});
