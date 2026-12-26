import { createHash, randomBytes } from "node:crypto";
import { load } from "cheerio";
import { eq } from "drizzle-orm";
import ExcelJS from "exceljs";
import nodemailer from "nodemailer";
import { createElement } from "react";
import { jsx } from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import HomePage from "@/app/(app)/page";
import { saveTimetableAction } from "@/app/(app)/timetable-settings/actions";
import { GET as googleCallback } from "@/app/api/google/callback/route";
import { saveProfileAction } from "@/app/onboarding/actions";
import { ProfilePicker } from "@/components/ProfilePicker";
import { getDb } from "@/db";
import {
  courses, entries, entryGroups, faculties, googleEventLinks, googleSyncState, groups, passwordResets, personalEvents,
  scrapeRuns, sources, specializations, users,
} from "@/db/schema";
import { LocaleProvider } from "@/i18n/client";
import { messages } from "@/i18n/messages";
import { auth } from "@/i18n/messages/auth";
import { timetableSettings } from "@/i18n/messages/timetable-settings";
import { getUser, requireOnboardedUser, requireUser, type User } from "@/lib/auth";
import type { GoogleSyncMode } from "@/lib/calendar-types";
import { pickerData } from "@/lib/catalog";
import { emailCalendar } from "@/lib/export-email";
import { connectGoogle, setGoogleSyncMode, syncToGoogle } from "@/lib/google";
import { groupsWithoutClasses } from "@/lib/group-classes";
import { resetPassword } from "@/lib/password-reset";
import { currentSemester, eventsBetween } from "@/lib/schedule";
import { Importer } from "@/scraper/apply";
import { runScrape } from "@/scraper/engine";
import type { NormalizedTimetable } from "@/scraper/types";
import { GoogleCalendarFixture } from "./fixtures/google-calendar";

vi.mock("@/lib/auth", { spy: true });
vi.mock("@/i18n/server", () => ({ getT: async () => messages.en, getLocale: async () => "en" }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "s" }), delete: () => {} }) }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`Redirect to ${path}`); }, useRouter: () => ({}) }));

process.env.DATABASE_PATH = ":memory:";

const db = getDb();
const DATE = "2026-11-23";
let user: User;

const sync = () => syncToGoogle(user);
const account = () => db.select().from(users).where(eq(users.id, user.id)).get()!;
const serve = (google: GoogleCalendarFixture) => vi.stubGlobal("fetch", google.fetch);
const titles = (google: GoogleCalendarFixture) => google.live().map((e) => e.summary).sort();
const rows = () => db.select().from(personalEvents).where(eq(personalEvents.userId, user.id)).orderBy(personalEvents.id).all()
  .map((e) => ({ id: e.id, title: e.title, date: e.date, startMin: e.startMin, endMin: e.endMin }));
const add = (title: string, startMin = 600) =>
  db.insert(personalEvents).values({ userId: user.id, title, date: DATE, startMin, endMin: startMin + 60 }).returning().get();
const rename = (from: string, to: string) => db.update(personalEvents).set({ title: to }).where(eq(personalEvents.title, from)).run();
const at = (hour: number) => ({ dateTime: `${DATE}T${hour}:00:00+02:00`, timeZone: "Europe/Bucharest" });

function reset() {
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  db.insert(passwordResets).values({ id: createHash("sha256").update(token).digest("hex"), userId: user.id,
    createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString() }).run();
  expect(resetPassword(token, "new-password-2")).toBe(true);
}

/** A weekly class of the student's group, published to Google like everything else. */
function timetable() {
  const semester = currentSemester()!;
  const faculty = db.insert(faculties).values({ slug: `reset-${randomBytes(4).toString("hex")}`, name: "Engineering" }).returning().get();
  const spec = db.insert(specializations).values({ facultyId: faculty.id, degree: "bachelor", slug: "reset", name: "Test" }).returning().get();
  const group = db.insert(groups).values({ specializationId: spec.id, year: 1, name: "1" }).returning().get();
  const course = db.insert(courses).values({ key: `reset:${faculty.id}`, semesterId: semester.id, facultyId: faculty.id, name: "Design", year: 1 }).returning().get();
  const entry = db.insert(entries).values({ key: `reset:${faculty.id}`, courseId: course.id, semesterId: semester.id, rawText: "Design",
    kind: "course", day: 1, startMin: 480, endMin: 540, weeks: "all" }).returning().get();
  db.insert(entryGroups).values({ entryId: entry.id, groupId: group.id }).run();
  user = db.update(users).set({ facultyId: faculty.id, specializationId: spec.id, groupId: group.id, year: 1 })
    .where(eq(users.id, user.id)).returning().get();
}
const classes = () => {
  const semester = currentSemester()!;
  return eventsBetween(user, semester.startDate, semester.endDate).filter((e) => e.entryId).length;
};

beforeEach(() => {
  db.delete(users).run();
  db.delete(faculties).run();
  user = db.insert(users).values({ id: "student", email: "student@test.invalid", name: "Student", passwordHash: "x", feedToken: "feed" })
    .returning().get();
});
afterEach(() => { vi.unstubAllGlobals(); });

/** The student's own account: two events made in Poli and one made in Google, in two-way mode. */
async function studentConnects() {
  const mine = new GoogleCalendarFixture("student-calendar");
  serve(mine);
  connectGoogle(user.id, "student-grant");
  setGoogleSyncMode(user.id, "two_way");
  add("Gym");
  add("Seminar prep", 720);
  mine.put({ id: "lunch", summary: "Lunch", start: at(13), end: at(14) });
  await sync();
  expect(titles(mine)).toContain("Lunch");
  expect(rows().map((r) => r.title)).toEqual(["Gym", "Seminar prep", "Lunch"]);
  return mine;
}

describe("a password reset and Google Calendar", () => {
  it("disconnects Google and clears the export address, keeping what a reconnect needs", async () => {
    await studentConnects();
    db.update(users).set({ exportEmail: "intruder@test.invalid" }).where(eq(users.id, user.id)).run();
    const links = db.select().from(googleEventLinks).all();
    reset();
    expect(account()).toMatchObject({ googleRefreshToken: null, googleSyncedAt: null, exportEmail: null, googleCalendarId: "student-calendar" });
    expect(db.select().from(googleEventLinks).all()).toEqual(links);
    await expect(sync()).rejects.toThrow();
  });

  it("does not let an e-mail still being sent save its address again", async () => {
    add("Gym");
    let release!: () => void;
    let reached!: () => void;
    const waiting = new Promise<void>((r) => { reached = r; });
    const resume = new Promise<void>((r) => { release = r; });
    const transport = nodemailer.createTransport({ jsonTransport: true });
    vi.spyOn(transport, "sendMail").mockImplementation(async () => { reached(); await resume; });
    const sending = emailCalendar(user, "intruder@test.invalid", transport);
    await waiting;
    reset();
    release();
    expect((await sending).ok).toBe(true);
    expect(account().exportEmail).toBeNull();
  });

  it("stops a synchronization that is downloading an intruder's deletion", async () => {
    await studentConnects();
    const theirs = new GoogleCalendarFixture("intruder-calendar");
    serve(theirs);
    connectGoogle(user.id, "intruder-grant");
    await sync();
    theirs.remove(theirs.live().find((e) => e.summary === "Gym")!.id);
    let release!: () => void;
    let reached!: () => void;
    const waiting = new Promise<void>((r) => { reached = r; });
    const resume = new Promise<void>((r) => { release = r; });
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const response = await theirs.fetch(input, init);
      if (String(input).includes("/events?")) { reached(); await resume; }
      return response;
    });
    const before = rows();
    const running = sync();
    await waiting;
    reset();
    release();
    await expect(running).rejects.toThrow();
    expect(rows()).toEqual(before);
  });

  it("does not connect an account whose consent was still being exchanged during the reset", async () => {
    vi.mocked(getUser).mockImplementation(async () => user);
    const theirs = new GoogleCalendarFixture("intruder-calendar");
    let exchanged = false;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if (!exchanged) reset();
      exchanged = true;
      return theirs.fetch(input, init);
    });
    const response = await googleCallback(new Request("https://poli.test/api/google/callback?state=s&code=c"));
    expect(response.headers.get("location")).toContain("google=failed");
    expect(account().googleRefreshToken).toBeNull();
  });

  const modes: GoogleSyncMode[] = ["one_way", "two_way"];

  // Poli cannot tell the accounts apart: either one is asked for a calendar it cannot see.
  describe.each(["the student's own account", "another account"])("after an intruder connected theirs, reconnecting %s", (who) => {
    it.each(modes)("in %s mode publishes everything once and applies nothing left behind", async (mode) => {
      timetable();
      const weekly = () => classes();
      const mine = await studentConnects();
      const all = weekly();
      expect(all).toBeGreaterThan(1);

      const theirs = new GoogleCalendarFixture("intruder-calendar");
      serve(theirs);
      connectGoogle(user.id, "intruder-grant");
      await sync();
      expect(titles(theirs)).toHaveLength(4);
      // Already applied while they were connected: the class counts as deleted by the student.
      theirs.remove(theirs.live().find((e) => e.summary!.startsWith("Design"))!.id);
      await sync();
      expect(weekly()).toBe(0);
      // Left pending: an edit whose answer was lost, and changes Poli has not downloaded yet.
      rename("Lunch", "Lunch with Ana");
      theirs.losePatchResponse = true;
      await expect(sync()).rejects.toThrow("Lost PATCH");
      expect(db.select().from(googleEventLinks).all().some((l) => l.pending)).toBe(true);
      theirs.remove(theirs.live().find((e) => e.summary === "Gym")!.id);
      theirs.put({ ...theirs.live().find((e) => e.summary === "Seminar prep")!, summary: "Overwritten", start: at(20), end: at(21) });

      reset();
      const before = rows();
      const theirWrites = [...theirs.writes];
      const myWrites = [...mine.writes];
      const next = new GoogleCalendarFixture(who === "another account" ? "second-calendar" : "student-new-calendar");
      serve(next);
      connectGoogle(user.id, "fresh-grant");
      setGoogleSyncMode(user.id, mode);
      await sync();
      await sync();

      expect(rows()).toEqual(before);
      expect(weekly()).toBe(all);
      const published = titles(next);
      // What came from Google is only sent back there in two-way mode.
      expect(published.filter((t) => !t!.startsWith("Design"))).toEqual(
        mode === "two_way" ? ["Gym", "Lunch with Ana", "Seminar prep"] : ["Gym", "Seminar prep"]);
      expect(published.filter((t) => t!.startsWith("Design"))).toHaveLength(1);
      expect(next.writes.every((w) => w === "POST")).toBe(true);
      expect(next.writes).toHaveLength(published.length);
      expect(theirs.writes).toEqual(theirWrites);
      expect(mine.writes).toEqual(myWrites);
    });
  });

  it("keeps the newer title when one-way mode lost an answer and the student reconnects two-way", async () => {
    const mine = new GoogleCalendarFixture("student-calendar");
    serve(mine);
    connectGoogle(user.id, "student-grant");
    add("Gym");
    // The first insert never reaches Google. The second does, and its answer is lost.
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST" && String(input).endsWith("/events")) throw new Error("Network down");
      return mine.fetch(input, init);
    });
    await expect(sync()).rejects.toThrow("Network down");
    serve(mine);
    rename("Gym", "Run");
    mine.loseInsertResponse = true;
    await expect(sync()).rejects.toThrow("Connection closed");
    reset();
    rename("Run", "Swim");
    connectGoogle(user.id, "student-grant");
    setGoogleSyncMode(user.id, "two_way");
    await sync();
    expect([rows().map((r) => r.title), titles(mine)]).toEqual([["Swim"], ["Swim"]]);

    // The same for a change to an event Google already has.
    setGoogleSyncMode(user.id, "one_way");
    rename("Swim", "Set by an intruder");
    mine.losePatchResponse = true;
    await expect(sync()).rejects.toThrow("Lost PATCH");
    reset();
    rename("Set by an intruder", "Gym");
    connectGoogle(user.id, "student-grant");
    setGoogleSyncMode(user.id, "two_way");
    await sync();
    expect([rows().map((r) => r.title), titles(mine)]).toEqual([["Gym"], ["Gym"]]);
  });

  it.each(modes)("reconnecting the same account in %s mode neither duplicates nor deletes, unfinished writes included", async (mode) => {
    const mine = await studentConnects();
    // An insert and an edit reach Google, but their answers are lost.
    add("Dentist", 900);
    mine.loseInsertResponse = true;
    await expect(sync()).rejects.toThrow("Connection closed");
    rename("Gym", "Climbing");
    mine.losePatchResponse = true;
    await expect(sync()).rejects.toThrow("Lost PATCH");
    setGoogleSyncMode(user.id, mode);
    reset();
    // Changed again in Poli before reconnecting: the newer title must win over the unfinished write.
    rename("Climbing", "Bouldering");
    const before = rows();
    const writes = mine.writes.length;
    connectGoogle(user.id, "student-grant");
    expect(db.select().from(googleSyncState).get()?.mode).toBe(mode);
    await sync();
    await sync();
    expect(rows()).toEqual(before);
    expect(titles(mine)).toEqual(["Bouldering", "Dentist", "Lunch", "Seminar prep"]);
    expect(mine.writes.slice(writes)).toEqual(["PATCH"]);
  });
});

describe("what the screens say", () => {
  it("tells every student to set Google and the export address up again after a reset", () => {
    expect(auth.en.login.resetDone).toMatch(/disconnects Google Calendar.*export e-mail.*if you used them/i);
    expect(auth.ro.login.resetDone).toMatch(/deconectează și Google Calendar.*dacă le foloseai/i);
  });

  it("says published exams stay when a course is unticked", () => {
    expect(timetableSettings.en.review.hint).toContain("Published exams stay, with their reminders.");
    expect(timetableSettings.ro.review.hint).toContain("Examenele publicate rămân, cu tot cu notificările lor.");
  });
});

/* ───────────────────────────── A group missing from a publication ───────────────────────────── */

const PAGE = "https://f.upt.ro/orar/";
const FILE = "https://f.upt.ro/orar.xlsx";

/** A first-year workbook with one column, and one lab, for each group. */
async function workbook(...names: string[]) {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("An 1");
  sheet.getCell("C1").value = "ANUL I - SEM. I 2026/2027";
  sheet.getCell("C2").value = "CALCULATOARE (C)";
  ["08-09", "09-10", "10-11", "11-12"].forEach((hour, i) => (sheet.getCell(`B${4 + i}`).value = hour));
  names.forEach((name, i) => {
    sheet.getCell(3, 3 + i).value = name;
    sheet.getCell(4, 3 + i).value = `Fizica (l) A. Pop sala B${name.replace(".", "0")}`;
  });
  return Buffer.from(await book.xlsx.writeBuffer());
}

/** Every link on the calendar page. */
function links(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(links);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const props = (node as { props: { href?: unknown; children?: unknown } }).props;
  return [...(typeof props.href === "string" ? [props.href] : []), ...links(props.children)];
}
const noticed = async () => links(await HomePage({ params: Promise.resolve({}), searchParams: Promise.resolve({}) }))
  .includes("/settings#profile");

describe("a group missing from one publication", () => {
  beforeEach(() => {
    vi.mocked(requireUser).mockImplementation(async () => account());
    vi.mocked(requireOnboardedUser).mockImplementation(async () => account());
  });

  it("keeps its students, reports them without failing the run, and tells them on the calendar", async () => {
    const site = new Map<string, string | Buffer>([[PAGE,
      `<main><h2>Semestrul I, an universitar 2026-2027</h2><a href="${FILE}">Orar</a></main>`]]);
    vi.stubGlobal("fetch", async (url: string) => {
      const body = site.get(String(url));
      return body === undefined ? new Response("", { status: 404 }) : new Response(new Uint8Array(Buffer.from(body)));
    });
    const faculty = db.insert(faculties).values({ slug: "generic", name: "Generic", shortName: "GEN", scheduleUrl: PAGE }).returning().get();
    const scrape = () => runScrape({ catalog: false, timetables: true, exams: false, facultyIds: [faculty.id] });
    const log = (id: number) => db.select().from(scrapeRuns).where(eq(scrapeRuns.id, id)).get()!.log;
    site.set(FILE, await workbook("1.1", "1.2"));
    expect((await scrape()).status).toBe("success");

    const group = db.select().from(groups).where(eq(groups.name, "1.2")).get()!;
    const profile = { facultyId: faculty.id, specializationId: group.specializationId, year: group.year, groupId: group.id };
    user = db.update(users).set({ ...profile, onboardedAt: "2026-09-01" }).where(eq(users.id, user.id)).returning().get();
    db.insert(users).values({ ...profile, id: "colleague", name: "C", email: "c@test.invalid", passwordHash: "x", feedToken: "c" }).run();
    expect(classes()).toBeGreaterThan(0);
    expect(await noticed()).toBe(false);

    site.set(FILE, await workbook("1.1"));
    const run = await scrape();
    expect(run.status).toBe("success");
    expect(run.stats).toMatchObject({ sourcesImported: 1, sourcesFailed: 0, warnings: 1 });
    expect(log(run.runId)).toMatch(/⚠ GEN: group 1\.2 \(.+, year 1\) has no classes.*2 student\(s\) stay on it\./);
    expect(db.select().from(sources).get()).toMatchObject({ status: "imported" });
    expect(account().groupId).toBe(group.id);
    expect(classes()).toBe(0);
    expect(await noticed()).toBe(true);

    // Settings does not list the group, so it cannot be saved over without picking another.
    const form = load(renderToStaticMarkup(jsx(LocaleProvider, { locale: "en", children:
      createElement(ProfilePicker, { data: pickerData(), initial: profile, action: saveProfileAction }) })));
    expect(form("button.btn-primary").attr("disabled")).toBeDefined();
    const submitted = new FormData();
    for (const [key, value] of Object.entries(profile)) submitted.set(key, String(value));
    expect(await saveProfileAction({}, submitted)).toEqual({ error: messages.en.onboarding.profile.errors.group });
    const review = new FormData();
    review.set("confirm", "1");
    await expect(saveTimetableAction(review)).rejects.toThrow("Redirect to /timetable-settings?saved=confirmed#courses");
    expect(account().groupId).toBe(group.id);

    site.set(FILE, await workbook("1.1", "1.2"));
    expect((await scrape()).stats.warnings).toBe(0);
    expect(account().groupId).toBe(group.id);
    expect(classes()).toBeGreaterThan(0);
    expect(await noticed()).toBe(false);
  });

  it("still follows the same group under another label, and says nothing when no group has classes", () => {
    const semester = currentSemester()!;
    const faculty = db.insert(faculties).values({ slug: "relabel", name: "Relabel" }).returning().get();
    const source = db.insert(sources).values({ facultyId: faculty.id, url: FILE, label: "Orar", kind: "timetable", format: "xlsx" }).returning().get();
    const spec = { name: "Calculatoare", degree: "bachelor" as const };
    const publish = (...names: string[]) => {
      const table: NormalizedTimetable = { warnings: [], groups: names.map((name) => ({ spec, year: 1, series: "", name })),
        entries: names.map((_, i) => ({ sheet: "An 1", day: 1, startMin: 480, endMin: 600, kind: "lab", courseName: "Fizica",
          courseAbbr: "F", room: `A10${i}`, teacher: null, weeks: "all", rawText: "F", isSlotOption: false, groups: [i] })) };
      const importer = new Importer(db, faculty.id, semester.id);
      importer.importTimetable(source.id, [table]);
      return importer.prune();
    };
    publish("1.1", "1.2");
    const second = db.select().from(groups).where(eq(groups.name, "1.2")).get()!;
    db.update(users).set({ groupId: second.id }).where(eq(users.id, user.id)).run();
    // Nothing published at all: there is nothing to compare the group with.
    expect(publish()).toEqual([]);
    expect(groupsWithoutClasses(db, semester.id, { groupId: second.id })).toEqual([]);
    // The two semigroups are published as one group "1".
    expect(publish("1")).toEqual([]);
    expect(account().groupId).toBe(db.select().from(groups).where(eq(groups.name, "1")).get()!.id);
  });
});
