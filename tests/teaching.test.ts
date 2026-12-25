import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import {
  classChanges, courseEvents, courses, entries, entryGroups, exams, examSpecializations, faculties, googleEventLinks, groups,
  occurrenceOverrides, semesters, specializations, teachingAssignments, userCourses, userOverrides, users,
} from "@/db/schema";
import { createUser, type User } from "@/lib/auth";
import { exportItems, toICS } from "@/lib/export";
import { localFields } from "@/lib/google-event";
import { eventsBetween, examsForUser, groupBusy } from "@/lib/schedule";
import { teachingNotices } from "@/lib/teaching-notices";
import { reanchorer } from "@/scraper/reanchor";
import { upcomingExams } from "@/lib/study-plan";
import { Importer } from "@/scraper/apply";
import {
  addCourseEvent, assignClass, changeSession, classesOf, classRoster, revokeChange, revokeCourseEvent, studentBusy,
  teachingOptions, TeachingError, classArrangements, classSessions, requireClass, sharedWith,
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
  }).dates.length;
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

describe("edge cases", () => {
  const cancel = (date = TUE, patch: Partial<Parameters<typeof changeSession>[2]> = {}) =>
    changeSession(professor, classId, { date, startMin: 720, studentIds: null, to: null, ...patch });
  /** Another published meeting of the course, for the given groups. */
  const meeting = (key: string, groupIds: number[], values: Partial<typeof entries.$inferInsert> = {}) => {
    const db = getDb();
    const lab = db.select().from(entries).where(eq(entries.id, labId)).get()!;
    const row = db.insert(entries).values({ ...lab, id: undefined, key, rawText: key, ...values }).returning().get();
    for (const group of groupIds) db.insert(entryGroups).values({ entryId: row.id, groupId: group }).run();
    return row.id;
  };
  const lectures = (user: User) => eventsBetween(user, ...WEEK).filter((e) => e.kind === "course").map((e) => e.date);

  it("closes a class once its term has ended", () => {
    vi.setSystemTime(new Date("2027-03-10T08:00:00Z"));
    getDb().update(semesters).set({ isCurrent: false }).run();
    expect(classesOf(professor)).toEqual([]);
    expect(failure(() => requireClass(professor, classId))).toBe("forbidden");
  });

  it("reaches every week of a slot split over several entries", () => {
    getDb().update(entries).set({ weeks: "1-8" }).where(eq(entries.id, labId)).run();
    meeting("lab-late", [groupId], { weeks: "9-14", room: "B7" });
    expect(cancel(TUE, { following: true }).dates).toEqual(expect.arrayContaining([TUE, "2026-12-08", "2027-01-19"]));
    expect(labs(ana, "2026-11-23", "2027-01-22")).toEqual([]);
  });

  it("changes a shared lecture for every group that attends it", () => {
    meeting("lecture", [groupId, otherGroup], { kind: "course", day: 3, startMin: 600, endMin: 720 });
    assignClass(professor.id, "ac-programming", groupId, "course");
    const lecture = classesOf(professor).find((c) => c.kind === "course")!;
    expect(classRoster(lecture).map((s) => s.id)).toEqual(["ana", "bogdan", "carol"]);
    expect(sharedWith(lecture)).toEqual(["1.2"]);

    changeSession(professor, lecture.id, {
      date: "2026-11-25", startMin: 600, studentIds: null, to: { date: THU, startMin: 600, endMin: 720 },
    });
    expect([lectures(ana), lectures(carol)]).toEqual([[THU], [THU]]);
    expect(teachingNotices(carol, "en")).toHaveLength(1);
    expect(groupBusy(otherGroup, ...WEEK).map((b) => b.date)).toContain(THU);

    // The same professor through the other group: one change for the meeting, seen from both classes.
    assignClass(professor.id, "ac-programming", otherGroup, "course");
    const other = classesOf(professor).find((c) => c.kind === "course" && c.groupId === otherGroup)!;
    changeSession(professor, other.id, {
      date: "2026-11-25", startMin: 600, studentIds: null, to: { date: "2026-11-27", startMin: 600, endMin: 720 },
    });
    expect([lectures(ana), lectures(carol)]).toEqual([["2026-11-27"], ["2026-11-27"]]);
    expect(classArrangements(lecture, TUE).changes.map((c) => c.newDate)).toEqual(["2026-11-27"]);
    revokeChange(professor, lecture.id, classArrangements(lecture, TUE).changes[0].id);
    expect(lectures(carol)).toEqual(["2026-11-25"]);

    addCourseEvent(professor, lecture.id, { type: "test", title: "Midterm", date: THU, startMin: 900, endMin: 960, studentIds: null });
    expect(examsForUser(carol).map((e) => e.assessment?.title)).toEqual(["Midterm"]);
  });

  it("can still change a class moved from a day that has passed", () => {
    move(null, 720, { to: "2026-12-10" });
    vi.setSystemTime(new Date("2026-11-25T08:00:00Z"));
    expect(failure(() => revokeChange(professor, classId, classArrangements(classesOf(professor)[0], TUE).changes[0].id))).toBe("past");
    cancel(TUE);
    expect(labs(ana, "2026-12-10", "2026-12-10")).toEqual([]);
    expect(teachingNotices(ana, "en")[0]).toMatchObject({ detail: expect.stringContaining("10 Dec") });
    // Nothing is pending any more, so the past date is closed.
    expect(failure(() => cancel(TUE))).toBe("past");
  });

  it("says who keeps their own arrangement, and leaves cancelled dates cancelled", () => {
    move(["bogdan"]);
    expect(cancel().own).toEqual(["bogdan"]);
    cancel("2026-12-08");
    const result = changeSession(professor, classId, {
      date: TUE, startMin: 720, studentIds: null, following: true, to: { date: THU, startMin: 720, endMin: 840 },
    });
    expect(result.kept).toBe(1);
    expect(labs(ana, "2026-12-07", "2026-12-13")).toEqual([]);
  });

  it("does not move a weekly class into a break or past the lectures", () => {
    const result = changeSession(professor, classId, {
      date: TUE, startMin: 720, studentIds: null, following: true, to: { date: "2026-12-08", startMin: 720, endMin: 840 },
    });
    expect(result.skipped).toBeGreaterThanOrEqual(3);
    expect(labs(ana, "2026-12-21", "2027-01-10")).toEqual([]);
    expect(labs(ana, "2027-01-25", "2027-02-14")).toEqual([]);
  });

  it("keeps a class the student deleted in Google deleted", () => {
    const item = exportItems(ana).find((i) => i.uid === `entry-${labId}`)!;
    getDb().insert(googleEventLinks).values({
      userId: ana.id, uid: item.uid, googleId: "g1", base: localFields(item), origin: "poli", remote: { id: "g1", status: "cancelled" },
    }).run();
    move(null);
    expect(labs(ana)).toEqual([]);
    expect(exportItems(ana).some((i) => i.uid.startsWith("change-"))).toBe(false);
    expect(labs(bogdan)).toHaveLength(1);
  });

  it("offers a lab slot only to those who attend it", () => {
    getDb().update(entries).set({ isSlotOption: true }).where(eq(entries.id, labId)).run();
    const wednesday = meeting("lab-wed", [groupId], { isSlotOption: true, day: 3 });
    const courseId = getDb().select().from(courses).get()!.id;
    getDb().insert(userCourses).values([
      { userId: ana.id, courseId, slotEntryId: wednesday }, { userId: bogdan.id, courseId, slotEntryId: labId },
    ]).run();
    expect(failure(() => move(["ana"]))).toBe("slot");
    expect(cancel().reached).toEqual(["bogdan"]);
  });

  it("follows a class that an import moves to another hour", () => {
    cancel();
    const imported = reanchorer(getDb());
    getDb().update(entries).set({ startMin: 735 }).where(eq(entries.id, labId)).run();
    expect(labs(ana)).toHaveLength(1);
    imported();
    expect(labs(ana)).toEqual([]);
  });

  it("links the notice of a change on the Saturday of the last teaching week", () => {
    getDb().update(entries).set({ day: 6 }).where(eq(entries.id, labId)).run();
    // The semester ends on Friday 22 January.
    move(null, 840, { date: "2027-01-23", to: "2027-01-23" });
    expect(teachingNotices(ana, "en").map((n) => n.href)).toEqual([expect.stringContaining(`event=e%3A${labId}%3A2027-01-23`)]);
  });
});

/** As the faculties publish it: a lab of each group's own, and lab slots open to the whole year. */
describe("parallel meetings", () => {
  const db = () => getDb();
  /** A slot either group can choose, in its own room. */
  const slot = (values: Partial<typeof entries.$inferInsert>) => {
    const lab = db().select().from(entries).where(eq(entries.id, labId)).get()!;
    const row = db().insert(entries)
      .values({ ...lab, id: undefined, key: "slot", rawText: "slot", isSlotOption: true, room: "B9", ...values }).returning().get();
    db().insert(entryGroups).values([{ entryId: row.id, groupId }, { entryId: row.id, groupId: otherGroup }]).run();
    return row.id;
  };
  const choose = (user: User, slotEntryId: number) => db().insert(userCourses)
    .values({ userId: user.id, courseId: db().select().from(courses).get()!.id, slotEntryId }).run();
  const cancel = (who = professor, id = classId, patch: Partial<Parameters<typeof changeSession>[2]> = {}) =>
    changeSession(who, id, { date: TUE, startMin: 720, studentIds: null, to: null, ...patch });
  const rooms = (user: User) => labs(user, TUE, TUE).map((e) => e.room).sort();
  const cls = () => classesOf(professor)[0];

  beforeEach(() => { db().update(entries).set({ room: "B2" }).where(eq(entries.key, "lab-2")).run(); });

  it("keeps the other group's lab at the same hour apart", () => {
    slot({ day: 3 });
    assignClass(stranger.id, "ac-programming", otherGroup, "lab");
    const theirs = classesOf(stranger)[0].id;
    cancel(stranger, theirs);
    expect(classSessions(cls(), TUE, TUE).map((s) => s.change)).toEqual([null]);
    expect(classArrangements(cls(), TUE).changes).toEqual([]);

    move(null);
    revokeChange(professor, classId, classArrangements(cls(), TUE).changes[0].id);
    expect(labs(carol)).toEqual([]);
    expect(labs(ana)).toEqual(published);
  });

  it("tells a group's lab from a slot held at the same hour", () => {
    const open = slot({});
    choose(carol, open);
    expect(rooms(carol)).toEqual(["B2", "B9"]);
    expect(classSessions(cls(), TUE, TUE)).toHaveLength(2);
    expect(failure(() => cancel())).toBe("noSession");

    cancel(professor, classId, { entryId: labId });
    expect([rooms(ana), rooms(carol)]).toEqual([[], ["B2", "B9"]]);
    expect(failure(() => cancel(professor, classId, { entryId: labId, studentIds: ["carol"] }))).toBe("slot");
    expect(cancel(professor, classId, { entryId: open }).reached).toEqual(["carol"]);
    expect(rooms(carol)).toEqual(["B2"]);
  });

  it("keeps a group's test from students who only share a slot, unless they are named", () => {
    choose(carol, slot({ day: 3 }));
    const test = { type: "test" as const, title: "Pointers", date: THU, startMin: 600, endMin: 660 };
    addCourseEvent(professor, classId, { ...test, studentIds: null });
    expect(examsForUser(carol)).toEqual([]);
    expect(teachingNotices(carol, "en")).toEqual([]);
    expect(sharedWith(cls())).toEqual([]);
    addCourseEvent(professor, classId, { ...test, studentIds: ["carol"] });
    expect(examsForUser(carol)).toHaveLength(1);
  });

  /** What an import does to the timetable, with the changes re-attached around it. */
  const importing = (rewrite: () => void) => {
    const done = reanchorer(db());
    rewrite();
    done();
  };
  const set = (id: number, values: Partial<typeof entries.$inferInsert>) => db().update(entries).set(values).where(eq(entries.id, id)).run();
  const change = () => classArrangements(cls(), TUE).changes[0];

  it("never moves a change onto a slot when an import moves the class", () => {
    choose(carol, slot({ startMin: 840, endMin: 960 }));
    cancel();
    importing(() => set(labId, { day: 3 }));
    expect(change()).toMatchObject({ startMin: 720, entryIds: [] });
    expect(rooms(carol)).toEqual(["B2", "B9"]);
  });

  it("keeps a change on its own slot when an import moves or removes that slot", () => {
    const first = slot({});
    const second = slot({ key: "slot-2", room: "B8" });
    choose(carol, second);
    cancel(professor, classId, { entryId: first });

    importing(() => set(first, { startMin: 840, endMin: 960 }));
    expect(change()).toMatchObject({ startMin: 840, publishedRoom: "B9", entryIds: [first] });
    expect(rooms(carol)).toEqual(["B2", "B8"]);

    importing(() => db().delete(entries).where(eq(entries.id, first)).run());
    expect(change()).toMatchObject({ publishedRoom: "B9", entryIds: [] });
    expect(rooms(carol)).toEqual(["B2", "B8"]);
  });

  it("follows a slot's corrected room, not the later slot held in the old one", () => {
    const first = slot({});
    slot({ key: "slot-2", room: "B8" });
    const later = slot({ key: "slot-3", startMin: 840, endMin: 960 });
    choose(carol, later);
    cancel(professor, classId, { entryId: first });
    importing(() => set(first, { room: "B7" }));
    expect(change()).toMatchObject({ startMin: 720, publishedRoom: "B7", entryIds: [first] });
    expect(rooms(carol)).toEqual(["B2", "B9"]);
  });

  it("keeps a change when an import corrects the room, then the hour", () => {
    cancel();
    importing(() => set(labId, { room: "Z9" }));
    expect(labs(ana)).toEqual([]);
    importing(() => set(labId, { startMin: 735 }));
    expect(labs(ana)).toEqual([]);
  });

  it("follows a dated session re-timed to an hour that another date uses", () => {
    set(labId, { weeks: TUE });
    const lab = db().select().from(entries).where(eq(entries.id, labId)).get()!;
    const other = db().insert(entries).values({ ...lab, id: undefined, key: "dated", weeks: "2026-12-08", startMin: 840, endMin: 960 }).returning().get();
    db().insert(entryGroups).values({ entryId: other.id, groupId }).run();
    cancel();
    importing(() => set(labId, { startMin: 840, endMin: 960 }));
    expect(change()).toMatchObject({ startMin: 840, entryIds: [labId] });
    expect(labs(ana, TUE, TUE)).toEqual([]);
  });

  it("keeps a slot's change when the list of slots shrinks to one", () => {
    const only = slot({});
    choose(carol, only);
    cancel(professor, classId, { entryId: only });
    importing(() => set(only, { isSlotOption: false }));
    expect(rooms(carol)).toEqual(["B2"]);
  });

  it("tells a student once after a cancel, an undo, an import and a new cancel", () => {
    cancel();
    revokeChange(professor, classId, change().id);
    importing(() => set(labId, { room: "Z9" }));
    cancel();
    expect(teachingNotices(ana, "en").map((n) => n.category)).toHaveLength(1);
  });

  it("follows a class still ahead that was moved from a day now past", () => {
    move(null, 720, { to: "2026-12-10" });
    vi.setSystemTime(new Date("2026-11-25T08:00:00Z"));
    importing(() => set(labId, { startMin: 735 }));
    expect(labs(ana, "2026-12-10", "2026-12-10")).toEqual([{ date: "2026-12-10", startMin: 720, by: "ada", room: "C3" }]);
  });

  it("clears a change that matches nothing, even when its published day has passed", () => {
    move(null, 720, { to: "2026-12-10" });
    vi.setSystemTime(new Date("2026-11-25T08:00:00Z"));
    importing(() => set(labId, { day: 3 }));
    revokeChange(professor, classId, change().id);
    expect(classArrangements(cls(), TUE).changes).toEqual([]);
  });

  it("counts for the whole class only those who get what is set for it", () => {
    choose(carol, slot({ day: 3 }));
    expect(classRoster(cls()).map((s) => [s.id, s.inClass])).toEqual([["ana", true], ["bogdan", true], ["carol", false]]);
  });

  it("keeps each week's own length when following dates move", () => {
    db().update(entries).set({ weeks: "1-10" }).where(eq(entries.id, labId)).run();
    const lab = db().select().from(entries).where(eq(entries.id, labId)).get()!;
    const short = db().insert(entries).values({ ...lab, id: undefined, key: "short", weeks: "11-14", endMin: 780 }).returning().get();
    db().insert(entryGroups).values({ entryId: short.id, groupId }).run();
    changeSession(professor, classId, {
      date: TUE, startMin: 720, studentIds: null, following: true, to: { date: THU, startMin: 720, endMin: 840, room: "B1" },
    });
    expect(eventsBetween(ana, "2026-12-10", "2026-12-10").map((e) => [e.startMin, e.endMin])).toEqual([[720, 780]]);
  });
});

describe("what a professor adds, next to the rest", () => {
  const add = (type: "exam" | "session", date: string) => addCourseEvent(professor, classId, {
    type, title: type === "exam" ? "Colloquium" : "", date, startMin: 600, endMin: 660, room: "B2", studentIds: null,
  });

  it("plans study for the faculty's exam and for the professor's own exam", () => {
    const db = getDb();
    const exam = db.insert(exams).values({ key: "final", facultyId: ana.facultyId!, courseName: "Programming",
      date: "2027-02-02", startMin: 540, endMin: 660, year: 1, rawText: "final" }).returning().get();
    db.insert(examSpecializations).values({ examId: exam.id, specializationId: ana.specializationId! }).run();
    add("exam", "2027-01-19");
    expect(upcomingExams(ana).map((x) => [x.date, x.alsoOn])).toEqual([["2027-01-19", []], ["2027-02-02", []]]);
    // Entered again for the faculty's day, it is the same exam.
    add("exam", "2027-02-02");
    expect(upcomingExams(ana).map((x) => x.date)).toEqual(["2027-01-19", "2027-02-02"]);
  });

  it("leaves a student who unticked the lab out of an extra lab, but not out of a test", () => {
    getDb().insert(userOverrides).values({ userId: ana.id, entryId: labId, hidden: true }).run();
    add("session", THU);
    add("exam", "2027-01-19");
    expect(labs(ana, THU, THU)).toEqual([]);
    expect(labs(bogdan, THU, THU)).toHaveLength(1);
    expect(teachingNotices(ana, "en").map((n) => n.category)).toHaveLength(1);
    expect(teachingNotices(bogdan, "en")).toHaveLength(2);
    expect(examsForUser(ana)).toHaveLength(1);
  });
});

describe("timetable imports that change the groups", () => {
  /** What an import does at its end, once a group has lost its classes to another. */
  const publish = (name: string) => {
    const db = getDb();
    const old = db.select().from(groups).where(eq(groups.id, groupId)).get()!;
    const next = db.insert(groups).values({ specializationId: old.specializationId, year: old.year, name }).returning().get();
    db.update(entryGroups).set({ groupId: next.id }).where(eq(entryGroups.groupId, groupId)).run();
    const course = db.select().from(courses).get()!;
    db.update(courses).set({ key: `${course.facultyId}:${course.semesterId}:1:programming` }).run();
    for (const table of [teachingAssignments, classChanges, courseEvents] as const) {
      db.update(table).set({ courseKey: `${course.facultyId}:${course.semesterId}:1:programming` }).run();
    }
    new Importer(db, course.facultyId, course.semesterId).prune();
    return next.id;
  };
  const held = () => [teachingAssignments, classChanges, courseEvents]
    .map((table) => getDb().select({ groupId: table.groupId }).from(table).all().map((r) => r.groupId));
  const prepare = () => {
    move(null);
    addCourseEvent(professor, classId, { type: "test", title: "Pointers", date: THU, startMin: 600, endMin: 660, studentIds: null });
  };

  it("moves the professor's work to the new label of the same group", () => {
    getDb().delete(entries).where(eq(entries.key, "lab-2")).run();
    getDb().delete(users).where(eq(users.id, carol.id)).run();
    getDb().delete(groups).where(eq(groups.id, otherGroup)).run();
    prepare();
    const next = publish("1.1 (2)");
    expect(held()).toEqual([[next], [next], [next]]);
  });

  it("keeps it on a group that is only missing from one publication", () => {
    getDb().update(users).set({ groupId: otherGroup }).where(eq(users.groupId, groupId)).run();
    prepare();
    // Nobody is left in 1.1 and it has no classes, while 1.2 still has its own.
    getDb().delete(entries).where(eq(entries.id, labId)).run();
    const lab = getDb().select().from(courses).get()!;
    new Importer(getDb(), lab.facultyId, lab.semesterId).prune();
    expect(held()).toEqual([[groupId], [groupId], [groupId]]);
  });
});

it("makes an address listed in PROFESSOR_EMAILS a professor", () => {
  vi.stubEnv("PROFESSOR_EMAILS", " Ion.Pop@cs.upt.ro ");
  const user = createUser({ email: "ion.pop@cs.upt.ro", name: "Ion Pop", password: "long-password" });
  expect(user.role).toBe("professor");
});
