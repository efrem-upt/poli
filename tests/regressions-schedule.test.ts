import { eq } from "drizzle-orm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { jsx } from "react/jsx-runtime";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import ExamsPage from "@/app/(app)/exams/page";
import { GET as makeupRoute } from "@/app/api/makeup/route";
import { termEnd as pickerEnd } from "@/app/teaching/dates";
import { WeekLabs } from "@/components/WeekLabs";
import { getDb } from "@/db";
import {
  contacts, courses, entries, entryGroups, eventParticipants, examSpecializations, exams, faculties, googleEventLinks,
  groupEvents, groups, occurrenceOverrides, personalEvents, semesters, specializations, userExtraCourses, userOverrides, users,
  type EntryKind,
} from "@/db/schema";
import { LocaleProvider } from "@/i18n/client";
import { messages } from "@/i18n/messages";
import { attendanceRecords, markAttendance, seriesDetails, summarizeAttendance } from "@/lib/attendance";
import { attendanceGoalOverview, setAttendanceGoal } from "@/lib/attendance-goals";
import { askLocal } from "@/lib/assistant/local";
import { getUser, requireOnboardedUser, type User } from "@/lib/auth";
import { contactWeek, currentContactStatuses } from "@/lib/contact-schedule";
import { examHeadline } from "@/lib/examTips";
import { exportItems } from "@/lib/export";
import { createGroupEvent } from "@/lib/group-planning";
import { attendanceActivityId } from "@/lib/kinds";
import { makeupSessions, nextOccurrence } from "@/lib/labs";
import { practicalsInWeek } from "@/lib/labs";
import { entryFinder } from "@/lib/meetings";
import { availabilityAt, listPeople } from "@/lib/people";
import { currentSemester, eventsBetween, freeSlots, overlaps, suggestSlots } from "@/lib/schedule";
import { busyEnd, formatDate } from "@/lib/time";

vi.mock("@/lib/auth", async (load) => ({ ...(await load<typeof import("@/lib/auth")>()), getUser: vi.fn(), requireOnboardedUser: vi.fn() }));
vi.mock("@/i18n/server", async (load) => ({
  ...(await load<typeof import("@/i18n/server")>()), getLocale: async () => "en", getT: async () => messages.en,
}));

let faculty: number;
let spec: number;
let group: number;
let second: number;
let third: number;
let ana: User;

beforeAll(() => {
  vi.stubEnv("DATABASE_PATH", ":memory:");
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterAll(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

beforeEach(() => {
  // Monday 5 October 2026, 10:00 in Timișoara: the second teaching week of semester 1.
  vi.setSystemTime(new Date("2026-10-05T07:00:00Z"));
  vi.stubGlobal("__uptDb", undefined);
  const db = getDb();
  db.update(semesters).set({ isCurrent: false }).run();
  db.update(semesters).set({ isCurrent: true }).where(eq(semesters.number, 1)).run();
  faculty = db.insert(faculties).values({ name: "Engineering", slug: "eng" }).returning().get().id;
  spec = db.insert(specializations).values({ facultyId: faculty, degree: "bachelor", name: "Software", slug: "software" }).returning().get().id;
  const addGroup = (name: string) => db.insert(groups).values({ specializationId: spec, year: 2, name }).returning().get().id;
  group = addGroup("2.1");
  second = addGroup("2.2");
  third = addGroup("2.3");
  ana = account("ana");
});

function account(id: string, values: Partial<User> = {}): User {
  return getDb().insert(users).values({
    id, name: id, email: `${id}@example.org`, passwordHash: "fixture", feedToken: id, facultyId: faculty,
    specializationId: spec, groupId: group, year: 2, onboardedAt: "2026-09-01", ...values,
  }).returning().get();
}

function course(name: string) {
  return getDb().insert(courses).values({ key: name, semesterId: currentSemester()!.id, facultyId: faculty, name }).returning().get();
}

function entry(of: typeof courses.$inferSelect, day: number, startMin: number, endMin: number, who = [group], kind: EntryKind = "lab") {
  const db = getDb();
  const row = db.insert(entries).values({
    key: `${of.key}-${day}-${startMin}-${who.join()}`, semesterId: of.semesterId, courseId: of.id, kind, day, startMin, endMin, rawText: "",
  }).returning().get();
  for (const groupId of who) db.insert(entryGroups).values({ entryId: row.id, groupId }).run();
  return row;
}

function exam(date: string, startMin: number, endMin: number) {
  const db = getDb();
  const row = db.insert(exams).values({
    key: `exam-${date}`, facultyId: faculty, year: 2, courseName: "Mechanics", date, startMin, endMin, rawText: "",
  }).returning().get();
  db.insert(examSpecializations).values({ examId: row.id, specializationId: spec }).run();
}

const moveOnce = (entryId: number, date: string, newDate: string, startMin = 600, endMin = 720) =>
  getDb().insert(occurrenceOverrides).values({ userId: ana.id, entryId, date, newDate, startMin, endMin }).run();

describe("a one-week move followed by a weekly move", () => {
  it("shows the class once that week, in the calendar, the export and the next date", () => {
    const lab = entry(course("Physics"), 1, 480, 600);
    moveOnce(lab.id, "2026-10-12", "2026-10-13");
    getDb().insert(userOverrides).values({ userId: ana.id, entryId: lab.id, day: 5, startMin: 480, endMin: 600 }).run();

    const week = eventsBetween(ana, "2026-10-12", "2026-10-18");
    expect(week.map((e) => e.date)).toEqual(["2026-10-13"]);
    // The note says the date in words, not as the database holds it.
    expect(week[0].note).toContain(formatDate("2026-10-12", { weekday: "short", day: "numeric", month: "short" }, "en"));
    expect(week[0].note).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(eventsBetween(ana, "2026-10-19", "2026-10-25").map((e) => e.date)).toEqual(["2026-10-23"]);

    expect(exportItems(ana).find((i) => i.uid === `entry-${lab.id}`)!.exdates).toContain("2026-10-16");
    const moves = [{ date: "2026-10-12", newDate: "2026-10-13" }];
    expect(nextOccurrence({ day: 5, weeks: "all" }, currentSemester()!, "2026-10-12", moves)).toBe("2026-10-13");
  });
});

describe("a Saturday class in the last teaching week", () => {
  it("is held although the semester ends on the Friday", () => {
    const physics = course("Physics");
    const lab = entry(physics, 6, 480, 600);
    expect(eventsBetween(ana, "2027-01-23", "2027-01-23")).toHaveLength(1);
    expect(eventsBetween(ana, "2027-01-30", "2027-01-30")).toEqual([]);
    expect(exportItems(ana).find((i) => i.uid === `entry-${lab.id}`)!.until).toBe("2027-01-23");
    expect(nextOccurrence({ day: 6, weeks: "all" }, currentSemester()!, "2027-01-18")).toBe("2027-01-23");
    const found = entryFinder(getDb())({ courseKey: physics.key, groupId: group, kind: "lab", date: "2027-01-23" });
    expect(found.map((e) => e.id)).toEqual([lab.id]);
    // The professor's date pickers reach it too, with no exam session on record.
    expect(pickerEnd({ endDate: "2027-01-22", examEnd: null })).toBe("2027-01-24");
  });
});

describe("make-up sessions", () => {
  const range = { from: "2026-10-05", to: "2026-10-11" };

  it("finds other groups of a course taken with another group, and only of the course named", () => {
    const oop = course("Object-oriented programming");
    const programming = course("Programming");
    entry(oop, 1, 480, 600);
    entry(oop, 2, 480, 600, [second]);
    entry(programming, 3, 480, 600, [second]);
    const other = entry(programming, 4, 480, 600, [third]);
    getDb().insert(userExtraCourses).values({ userId: ana.id, courseId: programming.id, groupId: second }).run();

    for (const kind of ["lab", undefined] as const) {
      expect(makeupSessions(ana, { course: "Programming", kind, ...range })).toMatchObject({
        ok: true, result: { course: "Programming", own: [{ date: "2026-10-07" }], sessions: [{ entryId: other.id, date: "2026-10-08" }] },
      });
    }
    expect(makeupSessions(ana, { course: "Object-oriented programming", kind: "lab", ...range })).toMatchObject({
      ok: true, result: { sessions: [{ date: "2026-10-06" }] },
    });
  });

  it("tells a retake from this year's course of the same name", async () => {
    const english = course("English");
    const retake = getDb().insert(courses)
      .values({ key: "english-1", semesterId: english.semesterId, facultyId: faculty, name: "English" }).returning().get();
    entry(english, 1, 480, 600);
    entry(english, 2, 480, 600, [second]);
    entry(retake, 3, 480, 600, [second]);
    entry(retake, 4, 480, 600, [third]);
    getDb().insert(userExtraCourses).values({ userId: ana.id, courseId: retake.id, groupId: second }).run();

    // By name alone, as in the chat, the group's own course is meant.
    expect(makeupSessions(ana, { course: "English", ...range })).toMatchObject({ ok: true, result: { sessions: [{ date: "2026-10-06" }] } });
    // The button names the course.
    vi.mocked(getUser).mockResolvedValue(ana);
    const ask = async (courseId: number) =>
      (await (await makeupRoute(new Request(`http://localhost/api/makeup?course=English&kind=lab&courseId=${courseId}`))).json()).sessions;
    expect(await ask(english.id)).toMatchObject([{ date: "2026-10-06" }, {}]);
    expect(await ask(retake.id)).toMatchObject([{ date: "2026-10-08" }, {}]);
  });
});

describe("a session published with a start time alone", () => {
  const date = "2026-10-07";

  it("keeps two hours busy and is still shown as published", () => {
    exam(date, 600, 600);
    const day = eventsBetween(ana, date, date);
    expect(day[0]).toMatchObject({ startMin: 600, endMin: 600 });
    expect(freeSlots(day, date, date)).toEqual([{ date, startMin: 480, endMin: 600 }, { date, startMin: 720, endMin: 1200 }]);
    expect(overlaps(day[0], { startMin: 600, endMin: 660 })).toBe(true);
    expect(overlaps({ startMin: 600, endMin: 720 }, day[0])).toBe(true);
    expect(overlaps(day[0], { startMin: 720, endMin: 780 })).toBe(false);
    expect(suggestSlots(day, { from: date, to: date, durationMin: 60, dayStart: 600, count: 1 })[0].startMin).toBe(720);
    expect(busyEnd({ startMin: 1400, endMin: 1400 })).toBe(1440);
  });

  it("counts for contacts too, also inside a block that hides what they are doing", () => {
    const bea = account("bea", { shareActivityDetails: false, sharePrivateDetails: false });
    getDb().insert(contacts).values({ firstId: ana.id, secondId: bea.id, requestedBy: ana.id, accepted: true }).run();
    exam(date, 600, 600);
    getDb().insert(personalEvents).values({ userId: bea.id, title: "Errand", date, day: null, startMin: 540, endMin: 600 }).run();

    expect(contactWeek(ana.id, bea.id, date)!.events).toMatchObject([{ kind: "busy", startMin: 540, endMin: 600 }]);
    expect(availabilityAt(listPeople(ana.id), date, 660, 720)[0].free).toBe(false);
    expect(availabilityAt(listPeople(ana.id), date, 720, 780)[0].free).toBe(true);
    expect(currentContactStatuses(ana.id, "en", { date, minutes: 690 }).get(bea.id)).toEqual({ state: "busy" });
    const booking = { contactIds: [bea.id], title: "Study", location: "", date, startMin: 660, duration: 30, deadline: "2026-10-06T12:00", share: false };
    expect(() => createGroupEvent(ana, booking)).toThrow(expect.objectContaining({ code: "taken" }));
  });
});

describe("the labs card", () => {
  it("does not list a class deleted in Google as skipped", () => {
    const lab = entry(course("Physics"), 2, 480, 600);
    getDb().insert(googleEventLinks).values({
      userId: ana.id, uid: `entry-${lab.id}`, googleId: "remote", base: {} as never, remote: { id: "remote", status: "cancelled" } as never,
    }).run();
    expect(practicalsInWeek(ana, "2026-10-05")).toMatchObject({ running: [], skipped: [] });
  });

  it("lists a lab moved into a break instead of saying there are no classes", () => {
    vi.setSystemTime(new Date("2026-12-21T08:00:00Z"));
    const lab = entry(course("Physics"), 2, 480, 600);
    const card = () => renderToStaticMarkup(jsx(LocaleProvider, {
      locale: "en", children: createElement(WeekLabs, { user: ana, date: "2026-12-21", locale: "en" }),
    }));
    const t = messages.en.study.labs;
    expect(card()).toContain("No classes this week (holiday)");
    expect(card()).not.toContain(t.notThisWeek);

    moveOnce(lab.id, "2026-12-15", "2026-12-22");
    const html = card();
    expect(html).not.toContain("No classes this week");
    expect(html).toContain(`>${t.thisWeek}</h3>`);
    expect(html).toContain("Physics");
    expect(html).not.toContain(t.notThisWeek);

    // The chat says the same: it lists the lab and does not claim the week has no classes.
    const reply = askLocal("Do I have lab this week?", { user: ana, location: null, changed: false });
    expect(reply).toContain("No regular classes that week.");
    expect(reply).toContain("Physics (lab)");
    expect(reply).not.toContain("There are no classes that week.");
  });
});

describe("attendance", () => {
  it("finds a group meeting the student marked in the calendar", () => {
    const date = "2026-10-05";
    const bea = account("bea");
    getDb().insert(groupEvents).values({
      id: "meet", creatorId: ana.id, title: "Project", location: "Library", date, startMin: 480, endMin: 540,
      deadline: Date.parse("2026-10-04"), status: "confirmed",
    }).run();
    getDb().insert(eventParticipants).values([ana.id, bea.id].map((userId) => ({ eventId: "meet", userId, response: "accepted" as const }))).run();
    const [meeting] = eventsBetween(ana, date, date);
    expect(markAttendance(ana, { eventId: meeting.id, date, status: "attended" }, date).ok).toBe(true);
    const { series } = summarizeAttendance(attendanceRecords(ana.id));
    expect(seriesDetails(ana, series).get(series[0].key)).toMatchObject({ source: "timetable", note: null, room: "Library", place: null });
  });

  // Tuesday 19 January 2027, the last teaching week, before the 16:00 lab.
  const now = { date: "2027-01-19", minutes: 600 };
  function labGoal() {
    vi.setSystemTime(new Date("2027-01-19T08:00:00Z"));
    const physics = course("Physics");
    const lab = entry(physics, 2, 960, 1080);
    expect(setAttendanceGoal(ana, attendanceActivityId({ courseKey: `c:${physics.key}`, kind: "lab" }), 5)).toBeNull();
    return lab;
  }
  const goal = () => attendanceGoalOverview(ana, currentSemester(), "en", now).goals[0];

  it("counts a session moved into the exam session as still to come", () => {
    const lab = labGoal();
    moveOnce(lab.id, "2027-01-19", "2027-01-26", 960, 1080);
    expect(goal()).toMatchObject({ sessionsToCome: 1 });
  });

  it("does not count a session already marked as still to come", () => {
    labGoal();
    expect(goal()).toMatchObject({ attended: 0, sessionsToCome: 1 });
    const [event] = eventsBetween(ana, now.date, now.date);
    expect(markAttendance(ana, { eventId: event.id, date: now.date, status: "attended" }, now.date).ok).toBe(true);
    expect(goal()).toMatchObject({ attended: 1, sessionsToCome: 0 });
  });
});

describe("exam texts", () => {
  it("says the exams are over, not that none was published", async () => {
    exam("2026-10-01", 600, 720);
    vi.mocked(requireOnboardedUser).mockResolvedValue(ana);
    const html = renderToStaticMarkup(await ExamsPage({ searchParams: Promise.resolve({}) } as never));
    expect(html).toContain(messages.en.exams.page.noneUpcoming);
    expect(html).not.toContain(messages.en.exams.page.noneBooked);
  });

  it("does not call an exam later this week \"next week\"", () => {
    const input = { course: "Mechanics", daysLeft: 4, minutesUntil: 4 * 1440, startTime: "09:00", room: null, building: null };
    expect(examHeadline(input, "en")).toBe("Mechanics exam in 4 days.");
    expect(examHeadline(input, "ro")).toBe("Examen la Mechanics în 4 zile.");
  });

  it("agrees Romanian nouns and verbs with their numbers", () => {
    const { short } = messages.ro.study.plan.card;
    expect(short(1, 3)).toBe("Doar 1 din 3 reprize încape înainte de acest examen.");
    expect(short(2, 3)).toBe("Doar 2 din 3 reprize încap înainte de acest examen.");
    const { progress } = messages.ro.attendance.goals;
    expect(progress(0, 1)).toBe("0 din 1 prezență necesară");
    expect(progress(3, 8)).toBe("3 din 8 prezențe necesare");
    expect(progress(3, 20)).toBe("3 din 20 de prezențe necesare");
  });
});
