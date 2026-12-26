import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as schedule } from "@/app/api/schedule/route";
import { getDb } from "@/db";
import {
  attendance, chatMessages, classChanges, courses, entries, entryGroups, faculties, groups, occurrenceOverrides, semesters,
  sources, specializations, userOverrides, users,
} from "@/db/schema";
import { messages } from "@/i18n/messages";
import { acceptPreview } from "@/lib/assistant/accept";
import { reviewTime } from "@/lib/assistant/preview";
import { runTool, type ToolContext } from "@/lib/assistant/tools";
import { attendanceRecords, markAttendance, summarizeAttendance } from "@/lib/attendance";
import { attendanceGoalOverview, setAttendanceGoal } from "@/lib/attendance-goals";
import { getUser, type User } from "@/lib/auth";
import { calendarSlices } from "@/lib/calendar-timing";
import { exportItems, toICS } from "@/lib/export";
import { setGoogleSyncMode, syncToGoogle } from "@/lib/google";
import { attendanceActivityId } from "@/lib/kinds";
import { practicalsInWeek } from "@/lib/labs";
import { studentNotifications } from "@/lib/notifications";
import { currentSemester, eventsBetween, studentWeek } from "@/lib/schedule";
import { addDays, formatMinutes, weekday } from "@/lib/time";
import { Importer } from "@/scraper/apply";
import type { NormalizedTimetable } from "@/scraper/types";
import { GoogleCalendarFixture } from "./fixtures/google-calendar";

/** A weekly move applies from the chosen week on: the weeks before it stay as they were shown. */

vi.mock("@/lib/auth", async (load) => ({ ...(await load<typeof import("@/lib/auth")>()), getUser: vi.fn() }));
vi.mock("@/i18n/server", async (load) => ({
  ...(await load<typeof import("@/i18n/server")>()), getLocale: async () => "en", getT: async () => messages.en,
}));

/*
 * Semester 1 of 2026-2027: teaching weeks 1-12 from 28 September, 13-14 from 11 January.
 * Monday 30 November and Tuesday 1 December (week 10) are public holidays.
 */
const MONDAYS = [...Array.from({ length: 12 }, (_, i) => addDays("2026-09-28", 7 * i)), "2027-01-11", "2027-01-18"];
const [FROM, TO] = ["2026-09-28", "2027-02-21"];

let ana: User;
let group: number;
let course: typeof courses.$inferSelect;
let lab: typeof entries.$inferSelect;

beforeAll(() => {
  vi.stubEnv("DATABASE_PATH", ":memory:");
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterAll(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

/** `local` is a campus time in winter (UTC+2) or summer time (UTC+3, up to 25 October). */
const now = (local: string) => vi.setSystemTime(new Date(`${local}:00${local < "2026-10-25" ? "+03:00" : "+02:00"}`));

beforeEach(() => {
  // Monday of week 7, before the Tuesday lab.
  now("2026-11-09T09:00");
  vi.stubGlobal("__uptDb", undefined);
  const db = getDb();
  db.update(semesters).set({ isCurrent: false }).run();
  db.update(semesters).set({ isCurrent: true }).where(eq(semesters.number, 1)).run();
  const faculty = db.insert(faculties).values({ name: "Engineering", slug: "eng" }).returning().get().id;
  const spec = db.insert(specializations).values({ facultyId: faculty, degree: "bachelor", name: "Software", slug: "software" }).returning().get().id;
  group = db.insert(groups).values({ specializationId: spec, year: 2, name: "2.1" }).returning().get().id;
  course = db.insert(courses).values({ key: "os", semesterId: currentSemester()!.id, facultyId: faculty, name: "Operating Systems", abbreviation: "OS" }).returning().get();
  lab = addClass({});
  ana = db.insert(users).values({
    id: "ana", name: "Ana", email: "ana@example.org", passwordHash: "x", feedToken: "ana", facultyId: faculty,
    specializationId: spec, groupId: group, year: 2, onboardedAt: "2026-09-01",
  }).returning().get();
  vi.mocked(getUser).mockResolvedValue(ana);
});

/** A Tuesday 10:00-12:00 lab, unless told otherwise. */
function addClass(values: Partial<typeof entries.$inferInsert>) {
  const db = getDb();
  const row = db.insert(entries).values({
    key: `os-${values.key ?? "lab"}`, semesterId: currentSemester()!.id, courseId: course.id, rawText: "OS", kind: "lab",
    day: 2, startMin: 600, endMin: 720, weeks: "all", room: "A101", ...values,
  }).returning().get();
  db.insert(entryGroups).values({ entryId: row.id, groupId: group }).run();
  return row;
}

async function change(action: string, data: Record<string, unknown>) {
  const response = await schedule(new Request("http://localhost/api/schedule", { method: "POST", body: JSON.stringify({ action, ...data }) }));
  expect(response.status).toBe(200);
}
/** The calendar dialog's weekly move to Thursday 10:00, made on the occurrence of `from`. */
const toThursday = (from?: string, extra: Record<string, unknown> = {}) =>
  change("move", { entryId: lab.id, day: 4, startMin: 600, endMin: 720, room: "", from, ...extra });

const context = (): ToolContext => ({ user: ana, location: null, changed: false, locale: "en" });
const tool = (name: string, args: Record<string, unknown>, ctx = context()) => runTool(name, args, ctx) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const classes = (entryId = lab.id) => eventsBetween(ana, FROM, TO).filter((e) => e.type === "class" && e.entryId === entryId);
const at = (date: string, startMin: number) => `${date} ${formatMinutes(startMin)}`;
const shown = (entryId = lab.id) => classes(entryId).map((e) => at(e.date, e.startMin)).sort();
/** One session in each of these teaching weeks (1-based), on a weekday at an hour. */
const weeks = (from: number, to: number, day: number, startMin = 600) =>
  MONDAYS.slice(from - 1, to).map((monday) => at(addDays(monday, day - 1), startMin))
    .filter((session) => !["2026-11-30", "2026-12-01"].includes(session.slice(0, 10)));
const on = (date: string) => classes().find((e) => e.date === date)!;

function mark(...dates: string[]) {
  for (const date of dates) {
    expect(markAttendance(ana, { eventId: on(date).id, date, status: "attended" }, "2027-02-01")).toMatchObject({ ok: true });
  }
}
const marked = () => classes().filter((e) => e.attendance === "attended").map((e) => e.date);

/** Every date and hour the calendar file holds for the class. */
function inFile(entryId = lab.id) {
  return exportItems(ana).filter((i) => i.uid === `entry-${entryId}` || i.uid.startsWith(`entry-${entryId}-`)).flatMap((i) => {
    if (!i.until) return [at(i.date, i.startMin)];
    const series: string[] = [];
    for (let date = i.date; date <= i.until; date = addDays(date, 7)) if (!i.exdates?.includes(date)) series.push(at(date, i.startMin));
    return series;
  }).sort();
}
/** The same for what Google Calendar holds, with the sessions of a series edited one by one. */
function inGoogle(google: GoogleCalendarFixture, entryId = lab.id) {
  const events = [...google.events.values()];
  const slices = (e: (typeof events)[number]) =>
    calendarSlices({ start: e.start!, end: e.end!, recurrence: e.recurrence ?? undefined }, FROM, TO).map((s) => at(s.date, s.startMin));
  return google.live().filter((e) => new RegExp(`^entry-${entryId}(-|$)`).test(e.extendedProperties?.private?.uptOrar ?? ""))
    .flatMap((e) => {
      const edited = events.filter((x) => x.recurringEventId === e.id);
      const replaced = new Set(edited.map((x) => x.originalStartTime!.dateTime!.slice(0, 10)));
      return [
        ...slices(e).filter((s) => !replaced.has(s.slice(0, 10))),
        ...edited.filter((x) => x.status !== "cancelled").flatMap(slices),
      ];
    }).sort();
}
const inGoogleSeries = (google: GoogleCalendarFixture) =>
  google.live().find((e) => e.extendedProperties?.private?.uptOrar === `entry-${lab.id}`)!;

function connectGoogle() {
  ana = getDb().update(users).set({ googleRefreshToken: "fixture-refresh" }).where(eq(users.id, ana.id)).returning().get();
  vi.mocked(getUser).mockResolvedValue(ana);
  setGoogleSyncMode(ana.id, "two_way");
  const google = new GoogleCalendarFixture();
  vi.stubGlobal("fetch", google.fetch);
  return google;
}
async function sync() {
  const result = await syncToGoogle(ana);
  expect(result).toHaveProperty("calendarId");
}

describe("a weekly move made in the calendar", () => {
  it("keeps the weeks before it where they were, with their marks and counts", async () => {
    const activity = attendanceActivityId({ courseKey: `c:${course.key}`, kind: "lab" });
    expect(setAttendanceGoal(ana, activity, 12)).toBeNull();
    const attended = ["2026-10-06", "2026-10-13", "2026-10-20", "2026-10-27", "2026-11-03"];
    mark(...attended);
    const goal = () => attendanceGoalOverview(ana, currentSemester(), "en").goals[0];
    const before = goal();
    expect(before).toMatchObject({ attended: 5, unmarkedPast: 1 });

    await toThursday("2026-11-10");

    expect(shown()).toEqual([...weeks(1, 6, 2), ...weeks(7, 14, 4)].sort());
    expect(marked()).toEqual(attended);
    expect(summarizeAttendance(attendanceRecords(ana.id))).toMatchObject({ attended: 5, missed: 0 });
    expect(goal()).toMatchObject({ attended: 5, unmarkedPast: 1 });
    // An earlier week reads as it did: the published class, not a moved one.
    expect(on("2026-10-06")).toMatchObject({ moved: false, kept: true, recurring: true, room: "A101", originalDate: "2026-10-06" });
    expect(on("2026-10-06").note).toBeNull();
    expect(on("2026-11-12")).toMatchObject({ moved: true, recurring: true });
    expect(inFile()).toEqual(shown());
    const file = toICS(exportItems(ana));
    expect(file.match(/BEGIN:VEVENT/g)).toHaveLength(7); // The series and the six earlier weeks.
    expect(file).not.toContain("Moved from");
    // Marking one of the kept weeks again keeps one mark for that session.
    mark("2026-10-06");
    expect(getDb().select().from(attendance).all()).toHaveLength(5);
  });

  it("starts at the next session that has not begun when no week is named", async () => {
    for (const [time, firstWeek] of [
      ["2026-11-09T09:00", 7],
      ["2026-11-10T10:30", 8], // The Tuesday lab has started.
      ["2026-11-13T09:00", 8],
    ] as const) {
      getDb().delete(occurrenceOverrides).run();
      getDb().delete(userOverrides).run();
      now(time);
      await toThursday();
      expect(shown(), time).toEqual([...weeks(1, firstWeek - 1, 2), ...weeks(firstWeek, 14, 4)].sort());
    }
    // Moved earlier in the week, to an hour that has already passed this week.
    getDb().delete(occurrenceOverrides).run();
    getDb().delete(userOverrides).run();
    now("2026-11-09T12:00");
    await change("move", { entryId: lab.id, day: 1, startMin: 600, endMin: 720 });
    expect(shown()).toEqual([...weeks(1, 7, 2), ...weeks(8, 14, 1)].filter((s) => !s.startsWith("2026-11-30")).sort());
  });

  it("keeps each earlier period through later moves, including one that reaches further back", async () => {
    await toThursday("2026-10-27"); // Week 5.
    await change("move", { entryId: lab.id, day: 5, startMin: 480, endMin: 600, room: "B7", from: "2026-11-26" }); // Week 9.
    expect(shown()).toEqual([...weeks(1, 4, 2), ...weeks(5, 8, 4), ...weeks(9, 14, 5, 480)].sort());
    expect(on("2026-11-05")).toMatchObject({ room: "A101", moved: true });
    expect(on("2026-11-05").note).toContain("moved");
    expect(on("2026-12-04").room).toBe("B7");
    expect(inFile()).toEqual(shown());

    // From week 3 on there is one weekly time again.
    await change("move", { entryId: lab.id, day: 3, startMin: 840, endMin: 960, from: "2026-10-13" });
    expect(shown()).toEqual([...weeks(1, 2, 2), ...weeks(3, 14, 3, 840)].sort());
    expect(getDb().select().from(occurrenceOverrides).all()).toHaveLength(2);
    expect(inFile()).toEqual(shown());
  });

  it("undoes one week back to what it showed, and keeps the student's own moves of single weeks", async () => {
    // Weeks 4 and 11 moved on their own before the weekly move.
    for (const [date, to] of [["2026-10-20", "2026-10-21"], ["2026-12-08", "2026-12-09"]]) {
      expect(tool("move_class_once", { course: "OS", date, to_date: to, confirmed: true }).moved).toBeDefined();
    }
    mark("2026-10-21");
    await toThursday("2026-11-10");
    // And one of the kept weeks afterwards.
    expect(tool("move_class_once", { course: "OS", date: "2026-10-13", to_date: "2026-10-16", confirmed: true }).moved).toBeDefined();
    expect(shown()).toContain("2026-10-16 10:00");
    expect(shown()).toContain("2026-10-21 10:00");
    expect(shown()).toContain("2026-12-09 10:00");
    expect(shown()).not.toContain("2026-12-10 10:00");
    expect(on("2026-10-21")).toMatchObject({ moved: true, originalDate: "2026-10-20", attendance: "attended" });
    expect(on("2026-10-21").kept).toBeUndefined();

    await change("reset", { entryId: lab.id, date: "2026-10-13" });
    await change("reset", { entryId: lab.id, date: "2026-10-20" });
    await change("reset", { entryId: lab.id, date: "2026-12-08" });
    // Asking to undo a kept week changes nothing.
    await change("reset", { entryId: lab.id, date: "2026-10-06" });
    // The earlier weeks go back to their Tuesday, the later one to the new Thursday.
    expect(shown()).toEqual([...weeks(1, 6, 2), ...weeks(7, 14, 4)].sort());
  });

  it("removes the kept weeks when the class is restored", async () => {
    await toThursday("2026-11-10");
    await change("reset", { entryId: lab.id });
    expect(shown()).toEqual(weeks(1, 14, 2));
    expect(getDb().select().from(occurrenceOverrides).all()).toHaveLength(0);

    await toThursday("2026-11-10");
    const ctx = context();
    expect(tool("restore_class", {}, ctx)).toMatchObject({ weekly_changes: 1, one_off_moves: 0 });
    expect(tool("restore_class", { course: "OS" }).restored).toBe(1);
    expect(shown()).toEqual(weeks(1, 14, 2));
    expect(getDb().select().from(occurrenceOverrides).all()).toHaveLength(0);
  });

  it("follows the labs of the week, the make-up finder and the reminders", async () => {
    const ids = () => studentNotifications(ana, "en").upcoming.filter((n) => n.title === course.name).map((n) => [n.id, n.date]);
    const reminders = ids();
    // From week 9: the two weeks before it are still to come.
    await toThursday("2026-11-24");
    expect(ids().slice(0, 2)).toEqual(reminders.slice(0, 2));
    expect(practicalsInWeek(ana, "2026-10-13").running.map((e) => e.date)).toEqual(["2026-10-13"]);
    expect(practicalsInWeek(ana, "2026-11-24").running.map((e) => e.date)).toEqual(["2026-11-26"]);
    expect(practicalsInWeek(ana, "2026-10-13").skipped).toEqual([]);
    // The holiday week runs on the new day only.
    expect(practicalsInWeek(ana, "2026-12-01").running.map((e) => e.date)).toEqual(["2026-12-03"]);
    expect(tool("find_makeup_lab", { course: "OS", missed_on: "2026-11-19" })).toMatchObject({
      scheduled_on_missed_date: false, previous_on: "2026-11-17", next_on: "2026-11-26",
    });
    expect(tool("find_makeup_lab", { course: "OS", missed_on: "2026-11-17" }).scheduled_on_missed_date).toBe(true);
  });

  it("keeps odd weeks odd", async () => {
    getDb().update(entries).set({ weeks: "odd" }).where(eq(entries.id, lab.id)).run();
    await toThursday("2026-11-10");
    const odd = (list: string[]) => list.filter((s) => MONDAYS.findIndex((m) => s >= m && s < addDays(m, 7)) % 2 === 0);
    expect(shown()).toEqual(odd([...weeks(1, 6, 2), ...weeks(7, 14, 4)]).sort());
    expect(inFile()).toEqual(shown());
  });

  it("does not add a session to a week that had none because of a holiday", async () => {
    await toThursday("2026-12-15"); // Week 12: week 10's Tuesday was a holiday.
    expect(shown()).toEqual([...weeks(1, 11, 2), ...weeks(12, 14, 4)].sort());
    expect(shown().filter((s) => s >= "2026-11-30" && s <= "2026-12-06")).toEqual([]);
    expect(inFile()).toEqual(shown());
    // The other way round, the Thursday that was held stays.
    await change("reset", { entryId: lab.id });
    getDb().update(entries).set({ day: 4 }).where(eq(entries.id, lab.id)).run();
    await change("move", { entryId: lab.id, day: 2, startMin: 600, endMin: 720, from: "2026-12-17" });
    expect(shown()).toEqual([...weeks(1, 11, 4), ...weeks(12, 14, 2)].sort());
    expect(inFile()).toEqual(shown());
    // Asked for in the holiday week itself, the new day of that week is already held.
    await change("reset", { entryId: lab.id });
    getDb().update(entries).set({ day: 2 }).where(eq(entries.id, lab.id)).run();
    for (const time of ["2026-11-30T09:00", "2026-12-02T09:00"]) {
      now(time);
      await toThursday();
      expect(shown(), time).toContain("2026-12-03 10:00");
      await change("reset", { entryId: lab.id });
    }
  });

  it("moves a dated class without keeping anything, and the chat still refuses it for every week", async () => {
    const dated = addClass({ key: "dated", day: 4, weeks: "2026-11-12", startMin: 840, endMin: 960 });
    expect(tool("move_class", { entry_id: dated.id, to_weekday: 5 }).error).toMatch(/dated class/);
    await change("move", { entryId: dated.id, day: 5, startMin: 840, endMin: 960, from: "2026-11-12" });
    expect(shown(dated.id)).toEqual(["2026-11-13 14:00"]);
  });

  it("leaves a professor's changes in force, and the old time underneath them", async () => {
    const changeSession = (date: string, newDate: string) => getDb().insert(classChanges).values({
      courseKey: course.key, groupId: group, kind: "lab", date, startMin: 600, publishedRoom: "A101",
      newDate, newStartMin: 480, newEndMin: 600, room: "C3", updatedAt: Date.now(),
    }).returning().get();
    const earlier = changeSession("2026-10-20", "2026-10-23");
    const later = changeSession("2026-11-24", "2026-11-25");
    await toThursday("2026-11-10");
    const expected = (week4: string) => [
      ...weeks(1, 3, 2), week4, ...weeks(5, 6, 2), ...weeks(7, 8, 4), "2026-11-25 08:00", ...weeks(10, 14, 4),
    ].sort();
    expect(shown()).toEqual(expected("2026-10-23 08:00"));
    expect(inFile()).toEqual(shown().filter((s) => !s.endsWith("08:00"))); // The professor's sessions have their own items.
    getDb().update(classChanges).set({ revokedAt: Date.now() }).where(eq(classChanges.id, earlier.id)).run();
    getDb().update(classChanges).set({ revokedAt: Date.now() }).where(eq(classChanges.id, later.id)).run();
    expect(shown()).toEqual([...weeks(1, 6, 2), ...weeks(7, 14, 4)].sort());
  });

  it("keeps the mark of a professor's session when the professor withdraws the change afterwards", async () => {
    now("2026-11-11T09:00");
    const professors = getDb().insert(classChanges).values({
      courseKey: course.key, groupId: group, kind: "lab", date: "2026-11-10", startMin: 600, publishedRoom: "A101",
      newDate: "2026-11-10", newStartMin: 600, newEndMin: 720, room: "C3", updatedAt: Date.now(),
    }).returning().get();
    mark("2026-11-10");
    await toThursday("2026-11-03");
    getDb().update(classChanges).set({ revokedAt: Date.now() }).where(eq(classChanges.id, professors.id)).run();
    expect(marked()).toEqual(["2026-11-10"]);
    expect(shown().filter((s) => s.startsWith("2026-11-1"))).toEqual([at("2026-11-10", 600), at("2026-11-19", 600)]);
  });

  it("survives a timetable import afterwards, which still corrects the room of the kept weeks", async () => {
    const db = getDb();
    const faculty = db.insert(faculties).values({ slug: "imported", name: "Imported" }).returning().get();
    const source = db.insert(sources).values({ facultyId: faculty.id, url: "https://f.upt.ro/orar.xlsx", label: "Orar", kind: "timetable", format: "xlsx" }).returning().get();
    const spec = { name: "Calculatoare", degree: "bachelor" as const };
    const publish = (room: string) => new Importer(db, faculty.id, currentSemester()!.id).importTimetable(source.id, [{
      groups: [{ spec, year: 2, series: "", name: "1.1" }], warnings: [],
      entries: [{ sheet: "An 2", day: 2, startMin: 600, endMin: 720, kind: "lab", courseName: "Programare", courseAbbr: "P",
        room, teacher: null, weeks: "all", rawText: "P", isSlotOption: false, groups: [0] }],
    } satisfies NormalizedTimetable]);
    publish("A101");
    const imported = db.select().from(entries).where(eq(entries.sourceId, source.id)).get()!;
    const row = db.all<{ id: number; specialization_id: number }>("SELECT id, specialization_id FROM groups WHERE name = '1.1'")[0];
    ana = db.update(users).set({ facultyId: faculty.id, specializationId: row.specialization_id, groupId: row.id }).where(eq(users.id, ana.id)).returning().get();
    vi.mocked(getUser).mockResolvedValue(ana);
    lab = imported;
    mark("2026-10-06", "2026-11-03");
    await toThursday("2026-11-10");

    publish("A205");

    expect(shown()).toEqual([...weeks(1, 6, 2), ...weeks(7, 14, 4)].sort());
    expect(marked()).toEqual(["2026-10-06", "2026-11-03"]);
    expect([on("2026-10-06").room, on("2026-11-12").room]).toEqual(["A205", "A205"]);
    expect(on("2026-10-06").moved).toBe(false);
  });
});

describe("Google Calendar, simulated", () => {
  it("holds each session once after a weekly move and after restoring", async () => {
    const google = connectGoogle();
    await sync();
    expect(inGoogle(google)).toEqual(shown());
    await toThursday("2026-11-10");
    await sync();
    expect(inGoogle(google)).toEqual(shown());
    expect(shown()).toEqual([...weeks(1, 6, 2), ...weeks(7, 14, 4)].sort());
    const writes = google.writes.length;
    await sync();
    expect(google.writes).toHaveLength(writes);
    expect(shown()).toEqual([...weeks(1, 6, 2), ...weeks(7, 14, 4)].sort());

    await change("reset", { entryId: lab.id });
    await sync();
    expect(inGoogle(google)).toEqual(weeks(1, 14, 2));
    expect(shown()).toEqual(weeks(1, 14, 2));
  });

  it("keeps a session moved or deleted on its own in Google that way", async () => {
    const google = connectGoogle();
    await sync();
    const series = inGoogleSeries(google);
    const zone = "Europe/Bucharest";
    const session = (date: string) => ({ id: `${series.id}_${date.replaceAll("-", "")}T070000Z`, recurringEventId: series.id,
      originalStartTime: { dateTime: `${date}T10:00:00+03:00`, timeZone: zone } });
    google.put({ ...series, ...session("2026-10-13"), recurrence: undefined,
      start: { dateTime: "2026-10-15T14:00:00", timeZone: zone }, end: { dateTime: "2026-10-15T16:00:00", timeZone: zone } });
    google.put({ ...session("2026-10-20"), status: "cancelled" });
    await sync();
    mark("2026-10-15");
    const before = shown().filter((s) => s < "2026-11-09");
    expect(before).toEqual(["2026-09-29 10:00", "2026-10-06 10:00", "2026-10-15 14:00", "2026-10-27 10:00", "2026-11-03 10:00"]);

    await toThursday("2026-11-10");
    for (let i = 0; i < 3; i++) {
      await sync();
      expect(shown()).toEqual([...before, ...weeks(7, 14, 4)].sort());
      expect(marked()).toEqual(["2026-10-15"]);
    }
    expect(inGoogle(google)).toEqual(shown());
  });

  it("keeps the earlier weeks at the time the student had given the series in Google", async () => {
    const google = connectGoogle();
    await sync();
    const series = inGoogleSeries(google);
    google.put({ ...series,
      start: { dateTime: "2026-09-30T14:00:00", timeZone: "Europe/Bucharest" }, end: { dateTime: "2026-09-30T16:00:00", timeZone: "Europe/Bucharest" },
      recurrence: ["RRULE:FREQ=WEEKLY;UNTIL=20270122T235959Z;BYDAY=WE"] });
    await sync();
    mark("2026-10-14");
    const before = shown().filter((s) => s < "2026-11-09");
    expect(before).toContain("2026-10-14 14:00");

    await toThursday("2026-11-10");

    expect(shown().filter((s) => s < "2026-11-09")).toEqual(before);
    expect(shown().filter((s) => s >= "2026-11-09")).toEqual(weeks(7, 14, 4));
    expect(marked()).toEqual(["2026-10-14"]);
    expect(on("2026-10-14").moved).toBe(true);
    await sync();
    expect(inGoogle(google)).toEqual(shown());
    await sync();
    expect(shown().filter((s) => s < "2026-11-09")).toEqual(before);
    expect(marked()).toEqual(["2026-10-14"]);
  });

  const zone = "Europe/Bucharest";
  const times = (date: string, from: string, to: string) =>
    ({ start: { dateTime: `${date}T${from}`, timeZone: zone }, end: { dateTime: `${date}T${to}`, timeZone: zone } });
  const single = (google: GoogleCalendarFixture, date: string) =>
    google.live().find((e) => e.extendedProperties?.private?.uptOrar === `entry-${lab.id}-${date}`)!;

  it("does not bring back an old Google edit or deletion of a week that is kept again after restoring", async () => {
    const google = connectGoogle();
    await sync();
    await toThursday("2026-11-10");
    await sync();
    google.put({ ...single(google, "2026-10-06"), ...times("2026-10-07", "14:00:00", "16:00:00") });
    google.put({ ...single(google, "2026-10-13"), status: "cancelled" });
    await sync();
    expect(shown()).toContain("2026-10-07 14:00");
    expect(shown()).not.toContain("2026-10-13 10:00");

    // Restored and moved again before the next sync.
    await change("reset", { entryId: lab.id });
    await toThursday("2026-11-10");

    const expected = [...weeks(1, 6, 2), ...weeks(7, 14, 4)].sort();
    expect(shown()).toEqual(expected);
    await sync();
    await sync();
    expect(shown()).toEqual(expected);
    expect(inGoogle(google)).toEqual(expected);
  });

  it("keeps a week Google moved into the next one apart from that next week", async () => {
    const google = connectGoogle();
    await sync();
    expect(tool("move_class_once", { course: "OS", date: "2026-10-13", to_date: "2026-10-15", confirmed: true }).moved).toBeDefined();
    await sync();
    google.put({ ...single(google, "2026-10-13"), ...times("2026-10-19", "16:00:00", "18:00:00") });
    await sync();
    const before = shown().filter((s) => s < "2026-11-09");
    expect(before).toEqual(["2026-09-29 10:00", "2026-10-06 10:00", "2026-10-19 16:00", "2026-10-20 10:00", "2026-10-27 10:00", "2026-11-03 10:00"]);

    await toThursday("2026-11-10");

    expect(shown().filter((s) => s < "2026-11-09")).toEqual(before);
    await sync();
    expect(inGoogle(google)).toEqual(shown());
  });

  it("keeps a session that a series moved in Google had put on a holiday", async () => {
    const google = connectGoogle();
    await sync();
    google.put({ ...inGoogleSeries(google), ...times("2026-09-28", "08:00:00", "10:00:00"),
      recurrence: ["RRULE:FREQ=WEEKLY;UNTIL=20270122T235959Z;BYDAY=MO"] });
    await sync();
    const before = shown().filter((s) => s < "2026-12-07");
    expect(before).toContain("2026-11-30 08:00");

    await toThursday("2026-12-10");

    expect(shown().filter((s) => s < "2026-12-07")).toEqual(before);
    expect(inFile()).toEqual(shown());
    await sync();
    expect(inGoogle(google)).toEqual(shown());
  });

  it("keeps a marked session on its day, so that its week cannot be counted twice", async () => {
    // Wednesday of week 7: this week's Tuesday lab was attended, and the move is made on it.
    now("2026-11-11T09:00");
    mark("2026-11-03", "2026-11-10");
    await toThursday("2026-11-10");
    expect(marked()).toEqual(["2026-11-03", "2026-11-10"]);
    expect(shown().filter((s) => s.startsWith("2026-11-1"))).toEqual([at("2026-11-10", 600), at("2026-11-19", 600)]);
    expect(summarizeAttendance(attendanceRecords(ana.id))).toMatchObject({ attended: 2 });
    // Undoing the whole change puts every week back, with the same marks.
    await change("reset", { entryId: lab.id });
    expect(marked()).toEqual(["2026-11-03", "2026-11-10"]);
    expect(shown()).toContain(at("2026-11-17", 600));
  });

  it("changes only the time of a marked session when the day stays", async () => {
    now("2026-11-11T09:00");
    mark("2026-11-10");
    await change("move", { entryId: lab.id, day: 2, startMin: 840, endMin: 960, room: "", from: "2026-11-10" });
    expect(on("2026-11-10")).toMatchObject({ startMin: 840, attendance: "attended" });
  });

  it("names the first week that will show a move made from chat when this week is marked", () => {
    now("2026-11-11T09:00");
    mark("2026-11-10");
    const reply = tool("move_class", { course: "OS", to_weekday: 4, from_date: "2026-11-10" });
    expect(reply.preview_shown).toMatchObject({ from_date: "2026-11-19" });
  });

  it("keeps the mark when the weekly time takes over from a series moved in Google", async () => {
    const google = connectGoogle();
    await sync();
    google.put({ ...inGoogleSeries(google), ...times("2026-09-29", "14:00:00", "16:00:00") });
    await sync();
    now("2026-11-11T09:00");
    mark("2026-11-10");
    // The same day, so the marked session takes the new time.
    await change("move", { entryId: lab.id, day: 2, startMin: 720, endMin: 840, room: "", from: "2026-11-10" });
    expect(on("2026-11-10")).toMatchObject({ startMin: 720, attendance: "attended" });
    await sync();
    expect(marked()).toEqual(["2026-11-10"]);
    expect(getDb().select().from(attendance).all()).toHaveLength(1);
  });

  it("keeps a marked session that the weekly time would have no week for", async () => {
    const google = connectGoogle();
    await sync();
    // Without its exceptions, the series moved in Google also meets in the winter break.
    google.put({ ...inGoogleSeries(google), ...times("2026-09-29", "14:00:00", "16:00:00"),
      recurrence: ["RRULE:FREQ=WEEKLY;UNTIL=20270122T235959Z;BYDAY=TU"] });
    await sync();
    now("2027-01-05T09:00");
    mark("2026-12-29");
    await change("move", { entryId: lab.id, day: 2, startMin: 720, endMin: 840, room: "", from: "2026-12-29" });
    expect(marked()).toEqual(["2026-12-29"]);
  });

  it.each([
    ["at once", ["2026-10-13"]],
    ["after first keeping that week", ["2026-11-10", "2026-10-13"]],
  ])("keeps the mark of a session moved on its own in Google when the class moves to its day %s", async (_, froms) => {
    const google = connectGoogle();
    await sync();
    const series = inGoogleSeries(google);
    google.put({ ...series, id: `${series.id}_20261013T070000Z`, recurringEventId: series.id, recurrence: undefined,
      originalStartTime: { dateTime: "2026-10-13T10:00:00+03:00", timeZone: zone }, ...times("2026-10-15", "10:00:00", "12:00:00") });
    await sync();
    mark("2026-10-15");
    for (const from of froms) await toThursday(from);
    expect(marked()).toEqual(["2026-10-15"]);
    expect(classes().filter((e) => e.date === "2026-10-15")).toHaveLength(1);
    await sync();
    expect(inGoogle(google)).toEqual(shown());
  });

  it("moves a class marked both before and after its series was moved in Google", async () => {
    const google = connectGoogle();
    await sync();
    mark("2026-10-06");
    google.put({ ...inGoogleSeries(google), ...times("2026-09-29", "14:00:00", "16:00:00") });
    await sync();
    expect(markAttendance(ana, { eventId: on("2026-10-06").id, date: "2026-10-06", status: "missed" }, "2027-02-01")).toMatchObject({ ok: true });

    await toThursday("2026-11-10"); // Used to fail: both marks asked for one name.

    expect(on("2026-10-06")).toMatchObject({ startMin: 840, attendance: "missed" });
    expect(getDb().select().from(attendance).all()).toHaveLength(2);
  });
});

describe("a weekly move asked for in the chat", () => {
  const save = (ctx: ToolContext) => getDb().insert(chatMessages)
    .values({ userId: ana.id, role: "assistant", content: "Proposed", preview: JSON.stringify(ctx.preview) }).returning().get().id;

  it("previews the first week that changes and saves from there", () => {
    const ctx = context();
    const result = tool("move_class", { course: "OS", to_weekday: 4 }, ctx);
    expect(result.preview_shown).toMatchObject({ this_week_and_following: true, from_date: "2026-11-12" });
    expect(ctx.preview).toMatchObject({ date: "2026-11-12", weekly: true, following: true, from: { date: "2026-11-10", start: "10:00" } });
    expect(shown()).toEqual(weeks(1, 14, 2));
    const accepted = acceptPreview(ana, save(ctx), "en");
    expect(accepted).toMatchObject({ ok: true, reply: expect.stringContaining("Thursday, 10:00–12:00, this week and all following ones") });
    expect(shown()).toEqual([...weeks(1, 6, 2), ...weeks(7, 14, 4)].sort());
    expect(studentWeek(ana, currentSemester()!)[0].day).toBe(4);
  });

  it("names a later week, in Romanian too, and can reach back over an earlier move", () => {
    const ctx: ToolContext = { ...context(), locale: "ro" };
    expect(tool("move_class", { course: "OS", to_weekday: 4, from_date: "2026-11-24" }, ctx).preview_shown).toMatchObject({ from_date: "2026-11-26" });
    const accepted = acceptPreview(ana, save(ctx), "ro");
    expect(accepted).toMatchObject({ ok: true, reply: expect.stringContaining("în săptămâna din 23 noiembrie și în toate cele următoare") });
    expect(shown()).toEqual([...weeks(1, 8, 2), ...weeks(9, 14, 4)].sort());

    // The weekly time is already Thursday, but weeks 7 and 8 are still on Tuesday.
    expect(tool("move_class", { course: "OS", to_weekday: 4, confirmed: true }).moved).toBeDefined();
    expect(shown()).toEqual([...weeks(1, 6, 2), ...weeks(7, 14, 4)].sort());
    expect(tool("move_class", { course: "OS", to_weekday: 4 }).error).toBe("That is already its time.");
  });

  it("previews a week that will show the new time when earlier ones were moved on their own", () => {
    // Week 7 moved to before the semester, week 8 within its week.
    for (const [date, to] of [["2026-11-10", "2026-09-25"], ["2026-11-17", "2026-11-18"]]) {
      expect(tool("move_class_once", { course: "OS", date, to_date: to, confirmed: true }).moved).toBeDefined();
    }
    const ctx = context();
    expect(tool("move_class", { course: "OS", to_weekday: 4 }, ctx).preview_shown).toMatchObject({ from_date: "2026-11-26" });
    expect(ctx.preview).toMatchObject({ date: "2026-11-26", from: { date: "2026-11-24" } });
    expect(acceptPreview(ana, save(ctx), "en")).toMatchObject({ ok: true });
    expect(shown()).toContain("2026-11-18 10:00");
    expect(shown()).toContain("2026-11-26 10:00");
    expect(shown()).not.toContain("2026-11-19 10:00");
  });

  it("lets the previewed day be changed when that starts a week later", () => {
    now("2026-11-09T12:00");
    const ctx = context();
    tool("move_class", { course: "OS", to_weekday: 5 }, ctx);
    expect(ctx.preview).toMatchObject({ date: "2026-11-13" });
    const reviewed = reviewTime(ana, { id: save(ctx), date: "2026-11-09", start: "10:00", end: "12:00" }, "en");
    expect(reviewed).toMatchObject({ ok: true, preview: { date: "2026-11-16", following: true },
      reply: expect.stringContaining("Monday, 10:00–12:00, in the week of 16 November and all following ones") });
  });

  it("offers no move that would only reach weeks you have marked", () => {
    now("2026-11-11T09:00");
    mark("2026-11-10");
    const again = { course: "OS", to_weekday: 4, from_date: "2026-11-10", confirmed: true };
    expect(tool("move_class", again).moved).toBeDefined();
    expect(tool("move_class", again).error).toBe("That is already its time.");

    now("2027-01-21T09:00"); // The last session of the term, attended.
    mark("2027-01-21");
    expect(tool("move_class", { course: "OS", to_weekday: 2, from_date: "2027-01-21" }).error).toMatch(/no session left/);
  });

  it("says so when no session is left to move", () => {
    now("2027-01-25T09:00");
    expect(tool("move_class", { course: "OS", to_weekday: 4, confirmed: true }).error).toMatch(/no session left/);
    expect(getDb().select().from(userOverrides).where(and(eq(userOverrides.userId, ana.id), eq(userOverrides.entryId, lab.id))).all()).toEqual([]);
    expect(weekday(classes()[0].date)).toBe(2);
  });
});
