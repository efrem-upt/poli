import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import {
  courses, entries, entryGroups, faculties, googleEventLinks, groups, occurrenceOverrides, semesters, specializations, users,
} from "@/db/schema";
import type { User } from "@/lib/auth";
import { calendarSlices } from "@/lib/calendar-timing";
import type { GoogleEvent } from "@/lib/calendar-types";
import { exportItems, toICS } from "@/lib/export";
import { setGoogleSyncMode, syncToGoogle } from "@/lib/google";
import { remoteFields } from "@/lib/google-event";
import { eventsBetween } from "@/lib/schedule";
import { assignClass, changeSession, classArrangements, classesOf, revokeChange } from "@/lib/teaching";
import { addDays } from "@/lib/time";
import { GoogleCalendarFixture } from "./fixtures/google-calendar";

// Teaching week 8 of semester 1, 2026–2027. The lab is on Tuesdays at 12:00.
const NOW = "2026-11-20T08:00:00Z";
const TUE = "2026-11-24";
const WED = "2026-11-25";
const THU = "2026-11-26";
const FRI = "2026-11-27";
const LATER_TUE = "2026-12-08";
const WEEK = ["2026-11-23", "2026-11-29"] as const;
const LATER_WEEK = ["2026-12-07", "2026-12-13"] as const;

let professor: User;
let student: User;
let labId: number;
let classId: number;
let google: GoogleCalendarFixture;

beforeAll(() => {
  vi.stubEnv("DATABASE_PATH", ":memory:");
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterAll(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

beforeEach(() => {
  vi.setSystemTime(new Date(NOW));
  vi.stubGlobal("__uptDb", undefined);
  google = new GoogleCalendarFixture();
  vi.stubGlobal("fetch", google.fetch);
  const db = getDb();
  const semester = db.select().from(semesters).where(and(eq(semesters.academicYear, "2026-2027"), eq(semesters.number, 1))).get()!;
  db.update(semesters).set({ isCurrent: false }).run();
  db.update(semesters).set({ isCurrent: true }).where(eq(semesters.id, semester.id)).run();
  const faculty = db.insert(faculties).values({ slug: "ac", name: "Automation", shortName: "AC" }).returning().get();
  const spec = db.insert(specializations).values({ facultyId: faculty.id, degree: "bachelor", name: "Computers", slug: "computers" }).returning().get();
  const groupId = db.insert(groups).values({ specializationId: spec.id, year: 1, name: "1.1" }).returning().get().id;
  const course = db.insert(courses)
    .values({ key: "ac-programming", semesterId: semester.id, facultyId: faculty.id, name: "Programming", abbreviation: "PC", year: 1 })
    .returning().get();
  labId = db.insert(entries)
    .values({ key: "lab", semesterId: semester.id, courseId: course.id, kind: "lab", day: 2, startMin: 720, endMin: 840, room: "B1", teacher: "Ada", rawText: "lab" })
    .returning().get().id;
  db.insert(entryGroups).values({ entryId: labId, groupId }).run();
  const account = (id: string, values: Partial<typeof users.$inferInsert> = {}) => db.insert(users)
    .values({ id, name: id, email: `${id}@example.org`, passwordHash: "x", feedToken: id, facultyId: faculty.id,
      specializationId: spec.id, year: 1, groupId, onboardedAt: "2026-09-01", ...values })
    .returning().get();
  professor = account("ada", { role: "professor", groupId: null, onboardedAt: null });
  student = account("ana", { googleRefreshToken: "fixture-refresh" });
  assignClass(professor.id, course.key, groupId, "lab");
  classId = classesOf(professor)[0].id;
  setGoogleSyncMode(student.id, "two_way");
});

const sync = () => syncToGoogle(student);
const labs = (from: string = WEEK[0], to: string = WEEK[1]) =>
  eventsBetween(student, from, to).filter((e) => e.kind === "lab").map((e) => [e.date, e.startMin]);
const series = () => google.live().find((e) => !e.recurringEventId && e.extendedProperties?.private?.uptOrar === "entry-" + labId);
/** The dates and start times Google draws for the student's series. */
const inGoogle = ([from, to]: readonly [string, string] = WEEK) =>
  calendarSlices(remoteFields(series()!).timing, from, to).map((s) => [s.date, s.startMin]);
const link = () => getDb().select().from(googleEventLinks)
  .where(and(eq(googleEventLinks.userId, student.id), eq(googleEventLinks.uid, "entry-" + labId))).get()!;
const ownStart = () => link().overrides?.timing?.start.dateTime?.slice(11, 16);
const ownRule = () => JSON.stringify(link().overrides?.timing?.recurrence);

const at = (date: string, hour: number) => ({ dateTime: `${date}T${hour}:00:00`, timeZone: "Europe/Bucharest" });
/** The student edits "all events" in Google. */
function editSeries(dayShift: number, hour: number) {
  const master = series()!;
  const date = addDays(master.start!.dateTime!.slice(0, 10), dayShift);
  google.put({ ...master, start: at(date, hour), end: at(date, hour + 2) });
}
/** The student moves one date of the series to 16:00 in Google, or deletes it. */
function editDate(id: string, date: string, change: Partial<GoogleEvent> = {}) {
  google.put({ id, recurringEventId: series()!.id, originalStartTime: at(date, 12), summary: "My lab",
    start: at(date, 16), end: at(date, 18), ...change });
}

const move = (date = TUE, to: string | null = THU) => changeSession(professor, classId, {
  date, startMin: 720, studentIds: null, to: to ? { date: to, startMin: 600, endMin: 720 } : null,
});
const withdraw = () => {
  for (const c of classArrangements(classesOf(professor)[0], TUE).changes) revokeChange(professor, classId, c.id);
};

describe("a series the student moved in Google", () => {
  beforeEach(async () => {
    await sync();
    editSeries(1, 13);
    await sync();
  });

  it("keeps the student's time when a professor moves one date, and gets the date back when withdrawn", async () => {
    move();
    await sync();
    expect(ownStart()).toBe("13:00");
    expect(ownRule()).not.toContain("20261125");
    expect(inGoogle()).toEqual([]);
    expect(inGoogle(LATER_WEEK)).toEqual([["2026-12-09", 780]]);
    expect(labs()).toEqual([[THU, 600]]);
    const writes = google.writes.length;
    await sync();
    expect(google.writes).toHaveLength(writes);

    // A later edit of the series is accepted without Poli's exclusion becoming part of it.
    editSeries(0, 15);
    await sync();
    expect(ownStart()).toBe("15:00");
    expect(ownRule()).not.toContain("20261125");
    expect(inGoogle()).toEqual([]);
    expect(toICS(exportItems(student))).toContain("EXDATE;TZID=Europe/Bucharest:20261125T150000");

    withdraw();
    await sync();
    expect(ownStart()).toBe("15:00");
    expect(inGoogle()).toEqual([[WED, 900]]);
    expect(series()!.recurrence).toEqual(link().overrides!.timing!.recurrence);
    expect(labs()).toEqual([[WED, 900]]);
  });

  it("keeps it in one-way mode too", async () => {
    setGoogleSyncMode(student.id, "one_way");
    move(TUE, null);
    await sync();
    expect(ownStart()).toBe("13:00");
    expect(inGoogle()).toEqual([]);
    expect(inGoogle(LATER_WEEK)).toEqual([["2026-12-09", 780]]);
    const writes = google.writes.length;
    await sync();
    expect(google.writes).toHaveLength(writes);
    withdraw();
    await sync();
    expect(inGoogle()).toEqual([[WED, 780]]);
    expect(ownStart()).toBe("13:00");
  });

  it("keeps it when the response to the upload is lost", async () => {
    move();
    google.losePatchResponse = true;
    await expect(sync()).rejects.toThrow("Lost PATCH");
    await sync();
    expect(ownStart()).toBe("13:00");
    expect(ownRule()).not.toContain("20261125");
    expect(inGoogle()).toEqual([]);
    withdraw();
    await sync();
    expect(inGoogle()).toEqual([[WED, 780]]);
  });

  it("keeps it when the student moves one week in Poli, without showing that week twice", async () => {
    getDb().insert(occurrenceOverrides)
      .values({ userId: student.id, entryId: labId, date: TUE, newDate: FRI, startMin: 600, endMin: 720 }).run();
    await sync();
    expect(ownStart()).toBe("13:00");
    expect(inGoogle()).toEqual([]);
    expect(labs()).toEqual([[FRI, 600]]);
  });
});

it.each(["before", "after"])("drops Poli's exclusion from a first series edit, downloaded %s a withdrawal", async (when) => {
  await sync();
  move();
  await sync();
  editSeries(1, 13);
  if (when === "before") await sync();
  withdraw();
  await sync();
  expect(ownStart()).toBe("13:00");
  expect(ownRule()).not.toContain("20261124");
  expect(inGoogle()).toEqual([[WED, 780]]);
  expect(labs()).toEqual([[WED, 780]]);
});

describe("a single date the student edited in Google", () => {
  const instances = () => exportItems(student).filter((i) => i.uid.startsWith("instance-"));

  beforeEach(async () => {
    await sync();
    editDate("mine", TUE);
    editDate("gone", LATER_TUE, { status: "cancelled" });
    await sync();
    expect(labs()).toEqual([[TUE, 960]]);
  });

  it("is shown once while a professor's change replaces it, and returns when that is withdrawn", async () => {
    move();
    move(LATER_TUE, null);
    expect(instances()).toEqual([]);
    expect(labs()).toEqual([[THU, 600]]);
    await sync();
    expect(google.events.get("mine")?.status).toBe("cancelled");

    // Neither the echo of that removal nor a complete listing loses the student's edit.
    await sync();
    google.minCursor = google.version;
    await sync();
    google.remove("mine");
    await sync();

    withdraw();
    expect(labs()).toEqual([[TUE, 960]]);
    await sync();
    expect(google.events.get("mine")).toMatchObject({ status: "confirmed", summary: "My lab", start: at(TUE, 16) });
    await sync();
    expect(labs()).toEqual([[TUE, 960]]);
    expect(labs(...LATER_WEEK)).toEqual([]);
    expect(google.events.get("gone")?.status).toBe("cancelled");
    expect(instances()).toHaveLength(1);
  });

  it("stays replaced when the student then moves that week in Poli", async () => {
    getDb().insert(occurrenceOverrides)
      .values({ userId: student.id, entryId: labId, date: TUE, newDate: FRI, startMin: 600, endMin: 720 }).run();
    await sync();
    google.remove("mine");
    await sync();
    expect(labs()).toEqual([[FRI, 600]]);
    expect(instances()).toEqual([]);
    const writes = google.writes.length;
    await sync();
    expect(google.writes).toHaveLength(writes);
    expect(google.events.get("mine")?.status).toBe("cancelled");
  });

  it("is kept when the student edits it again, or Google removes it, as the change is uploaded", async () => {
    move();
    google.beforePatch = () => {
      google.beforePatch = () => google.put({ ...google.events.get("mine")!, summary: "Edited again" });
    };
    await sync();
    expect(google.events.get("mine")?.status).toBe("cancelled");
    withdraw();
    await sync();
    expect(google.events.get("mine")).toMatchObject({ status: "confirmed", summary: "Edited again" });

    move();
    google.beforePatch = () => google.remove("mine");
    await sync();
    withdraw();
    await sync();
    expect(google.events.get("mine")).toMatchObject({ status: "confirmed", summary: "Edited again" });
    expect(labs()).toEqual([[TUE, 960]]);
  });

  it("is not restored by one-way publishing on a date the series leaves out", async () => {
    setGoogleSyncMode(student.id, "one_way");
    move(TUE, null);
    await sync();
    expect(google.events.get("mine")?.status).toBe("cancelled");
    await sync();
    expect(google.events.get("mine")?.status).toBe("cancelled");

    // Switching direction while the date is still cancelled keeps the edit as well.
    setGoogleSyncMode(student.id, "two_way");
    await sync();
    withdraw();
    await sync();
    expect(google.events.get("mine")).toMatchObject({ status: "confirmed", summary: "My lab", start: at(TUE, 16) });
    expect(labs()).toEqual([[TUE, 960]]);
  });
});

it.each(["two_way", "one_way"] as const)("keeps a deleted class deleted when a change of its every date is withdrawn (%s)", async (mode) => {
  getDb().update(entries).set({ weeks: TUE }).where(eq(entries.id, labId)).run();
  await sync();
  google.remove(series()!.id);
  await sync();
  setGoogleSyncMode(student.id, mode);
  changeSession(professor, classId, { date: TUE, startMin: 720, studentIds: [student.id], to: null });
  await sync();
  withdraw();
  await sync();
  expect(series()).toBeUndefined();
  expect(labs()).toEqual([]);
});

it("writes no stray control characters into the calendar file", () => {
  const feed = toICS([{ uid: "x", title: "a\rb\r\nc\u0007d\te", description: "", location: "", date: TUE, startMin: 600, endMin: 660 }]);
  expect(feed).toContain("SUMMARY:a\\nb\\ncd\te\r\n");
  expect(feed.split("\r\n").some((line) => line.includes("\r"))).toBe(false);
});
