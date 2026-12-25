import { eq } from "drizzle-orm";
import nodemailer from "nodemailer";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rsvpAction } from "@/app/(app)/contacts/actions";
import { publishSponsoredEvent } from "@/app/admin/sponsored-events/actions";
import { GET as googleCallback } from "@/app/api/google/callback/route";
import { GET as notificationsApi } from "@/app/api/notifications/route";
import { POST as schedule } from "@/app/api/schedule/route";
import { publicRsvp } from "@/app/join/[token]/actions";
import { getDb } from "@/db";
import { courses, entries, entryGroups, faculties, googleEventLinks, groups, personalEvents, specializations, sponsoredEvents, users } from "@/db/schema";
import { messages } from "@/i18n/messages";
import { runTool, type ToolContext } from "@/lib/assistant/tools";
import { authenticate, createUser, getUser, loginClientAddress, requireAdmin, requireOnboardedUser, type User } from "@/lib/auth";
import { calendarSlices, editedInterval } from "@/lib/calendar-timing";
import type { CalendarTiming, GoogleEvent } from "@/lib/calendar-types";
import { answerContact, inviteContact } from "@/lib/contacts";
import { exportItems } from "@/lib/export";
import { disconnectGoogle, setGoogleSyncMode, syncToGoogle } from "@/lib/google";
import { memberEvent } from "@/lib/group-events";
import { createGroupEvent } from "@/lib/group-planning";
import { alertKey, historyKeys, noticeCountdown } from "@/lib/notification-timing";
import type { NotificationFeed } from "@/lib/notifications";
import { requestPasswordReset, resetPassword } from "@/lib/password-reset";
import { currentSemester, eventsBetween } from "@/lib/schedule";
import { config, proxy } from "@/proxy";
import { GoogleCalendarFixture } from "./fixtures/google-calendar";

const jar = vi.hoisted(() => {
  const values = new Map<string, string>();
  const set: { name: string; value: string; path?: string }[] = [];
  return {
    values, set,
    store: {
      get: (name: string) => (values.has(name) ? { name, value: values.get(name)! } : undefined),
      set: (cookie: { name: string; value: string; path?: string }) => { set.push(cookie); values.set(cookie.name, cookie.value); },
      delete: (name: string) => { values.delete(name); },
    },
  };
});

vi.mock("next/headers", () => ({ cookies: async () => jar.store }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/i18n/server", () => ({ getT: async () => messages.en, getLocale: async () => "en" }));
vi.mock("@/lib/auth", async (load) => ({ ...(await load<typeof import("@/lib/auth")>()), getUser: vi.fn(), requireAdmin: vi.fn(), requireOnboardedUser: vi.fn() }));
process.env.DATABASE_PATH = ":memory:";

const db = getDb();
let user: User;
let google: GoogleCalendarFixture;
const monday = "2026-11-23";
const zone = "Europe/Bucharest";
const at = (day: string, time: string) => ({ dateTime: `${day}T${time}:00+02:00`, timeZone: zone });
const local = (day: string, time: string) => ({ dateTime: `${day}T${time}:00`, timeZone: zone });

function signIn(account: User) {
  user = account;
  vi.mocked(getUser).mockResolvedValue(account);
  vi.mocked(requireOnboardedUser).mockResolvedValue(account);
}
const account = (id: string, values: Partial<typeof users.$inferInsert> = {}) => db.insert(users)
  .values({ id, name: id, email: `${id}@example.org`, passwordHash: "x", feedToken: id, ...values }).returning().get();
const change = (action: string, data: Record<string, unknown>) =>
  schedule(new Request("http://localhost/api/schedule", { method: "POST", body: JSON.stringify({ action, ...data }) }));
const sync = () => syncToGoogle(user);
const personalRows = () => db.select().from(personalEvents).where(eq(personalEvents.userId, user.id)).all();
const shown = (from: string, to: string) => eventsBetween(user, from, to).map((e) => [e.date, e.startMin, e.title]);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-16T09:00:00Z"));
  db.delete(users).run();
  db.delete(faculties).run();
  jar.values.clear();
  jar.set.length = 0;
  signIn(account("student", { googleRefreshToken: "fixture-refresh" }));
  google = new GoogleCalendarFixture();
  vi.stubGlobal("fetch", google.fetch);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
afterAll(() => { vi.useRealTimers(); });

/** A Monday 10:00 lab of the student's group. */
function addClass() {
  const semester = currentSemester()!;
  const faculty = db.insert(faculties).values({ slug: "reg", name: "Engineering" }).returning().get();
  const spec = db.insert(specializations).values({ facultyId: faculty.id, degree: "bachelor", slug: "reg", name: "Test" }).returning().get();
  const group = db.insert(groups).values({ specializationId: spec.id, year: 1, name: "1" }).returning().get();
  const course = db.insert(courses).values({ key: "design", semesterId: semester.id, facultyId: faculty.id, name: "Design", abbreviation: "DSG", year: 1 }).returning().get();
  const entry = db.insert(entries).values({ key: "design-lab", courseId: course.id, semesterId: semester.id, rawText: "Design",
    kind: "lab", day: 1, startMin: 600, endMin: 660, weeks: "all", room: "A101" }).returning().get();
  db.insert(entryGroups).values({ entryId: entry.id, groupId: group.id }).run();
  signIn(db.update(users).set({ facultyId: faculty.id, specializationId: spec.id, groupId: group.id, year: 1 })
    .where(eq(users.id, user.id)).returning().get());
  return entry;
}
const published = (entryId: number) => google.live().find((e) => e.extendedProperties?.private?.uptOrar === "entry-" + entryId)!;

describe("moving a repeating event to another day", () => {
  async function imported(recurrence: string[]) {
    setGoogleSyncMode(user.id, "two_way");
    google.put({ id: "series", summary: "Workout", start: at(monday, "10:00"), end: at(monday, "11:00"), recurrence });
    await sync();
    return personalRows()[0];
  }
  const update = (id: number, date: string, title = "Workout", startMin = 600) =>
    change("updatePersonal", { id, title, date, endDate: date, startMin, endMin: startMin + 60 });

  it("moves the weekly day with the date, keeping the cancelled week, and tells Google", async () => {
    const row = await imported(["RRULE:FREQ=WEEKLY;UNTIL=20261214T215959Z;BYDAY=MO", "EXDATE;TZID=Europe/Bucharest:20261130T100000"]);
    expect((await update(row.id, "2026-11-24")).status).toBe(200);
    expect(shown(monday, "2026-12-31").map(([date]) => date)).toEqual(["2026-11-24", "2026-12-08", "2026-12-15"]);
    await sync();
    expect(google.events.get("series")?.recurrence).toEqual([
      "RRULE:FREQ=WEEKLY;UNTIL=20261215T215959Z;BYDAY=TU", "EXDATE;TZID=Europe/Bucharest:20261201T100000",
    ]);
  });

  it("keeps a cancelled date cancelled at a new time, and leaves an unchanged series as it was", async () => {
    const rules = ["RRULE:FREQ=WEEKLY;COUNT=3;BYDAY=MO", "EXDATE:20261130T080000Z"];
    const row = await imported(rules);
    expect((await update(row.id, monday, "Gym")).status).toBe(200);
    expect(personalRows()[0].calendarTiming?.recurrence).toEqual(rules);
    expect((await update(row.id, monday, "Gym", 720)).status).toBe(200);
    expect(shown(monday, "2026-12-31")).toEqual([[monday, 720, "Gym"], ["2026-12-07", 720, "Gym"]]);
  });

  it("refuses a date a monthly rule or an ended series cannot have, and changes nothing", async () => {
    const row = await imported(["RRULE:FREQ=MONTHLY;BYMONTHDAY=23"]);
    const refused = await update(row.id, "2026-11-24", "Renamed");
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toBe(messages.en.calendar.api.repeatDate);
    expect(personalRows()[0]).toEqual(row);
    expect((await update(row.id, "2026-12-23")).status).toBe(200);
    const weekly: CalendarTiming = { start: at(monday, "10:00"), end: at(monday, "11:00"), recurrence: ["RRULE:FREQ=WEEKLY;UNTIL=20261214T215959Z"] };
    expect(editedInterval("2027-01-04", "2027-01-04", 600, 660, false, weekly)).toBeNull();
  });

  it("only starts a rule of several days later when the new date is one of its days", () => {
    const prior: CalendarTiming = { start: at(monday, "10:00"), end: at(monday, "11:00"),
      recurrence: ["RRULE:FREQ=WEEKLY;UNTIL=20261204T215959Z;BYDAY=MO,TU,WE,TH,FR", "EXDATE;TZID=Europe/Bucharest:20261126T100000"] };
    const edited = editedInterval("2026-11-24", "2026-11-24", 600, 660, false, prior)!;
    // No Saturday appears, and the cancelled Thursday stays cancelled.
    expect(calendarSlices(edited, monday, "2026-12-31").map((s) => s.date))
      .toEqual(["2026-11-24", "2026-11-25", "2026-11-27", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]);
  });

  it("moves every day of a rule together, also every second week, and keeps the last day at a later hour", () => {
    const prior: CalendarTiming = { start: at(monday, "10:00"), end: at(monday, "11:00"),
      recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=MO,WE"] };
    const dates = (timing: CalendarTiming) => calendarSlices(timing, monday, "2027-01-31").map((s) => s.date);
    expect(dates(prior)).toEqual(["2026-11-23", "2026-11-25", "2026-12-07", "2026-12-09"]);
    expect(dates(editedInterval("2026-11-28", "2026-11-28", 600, 660, false, prior)!))
      .toEqual(["2026-11-28", "2026-11-30", "2026-12-12", "2026-12-14"]);
    const ending: CalendarTiming = { ...prior, recurrence: ["RRULE:FREQ=WEEKLY;UNTIL=20261130T080000Z;BYDAY=MO"] };
    expect(dates(editedInterval(monday, monday, 840, 900, false, ending)!)).toEqual([monday, "2026-11-30"]);
    const allDay: CalendarTiming = { start: { date: monday }, end: { date: "2026-11-24" },
      recurrence: ["RRULE:FREQ=WEEKLY;UNTIL=20261207;BYDAY=MO", "EXDATE;VALUE=DATE:20261130"] };
    expect(dates(editedInterval("2026-11-26", "2026-11-26", 0, 1440, true, allDay)!)).toEqual(["2026-11-26", "2026-12-10"]);
  });
});

describe("a timetable class edited in Google", () => {
  const move = (entryId: number, day: number, startMin: number, room = "A101") =>
    change("move", { entryId, day, startMin, endMin: startMin + 60, room });

  async function draggedSeries() {
    const entry = addClass();
    setGoogleSyncMode(user.id, "two_way");
    await sync();
    const master = published(entry.id);
    const first = master.start!.dateTime!.slice(0, 10);
    google.put({ ...master, start: local(first, "14:00"), end: local(first, "15:00") });
    await sync();
    expect(shown(monday, monday)).toEqual([[monday, 840, "Design"]]);
    return entry;
  }

  it("gives way to a later Poli move, also while disconnected, and Google gets it after reconnecting", async () => {
    const entry = await draggedSeries();
    disconnectGoogle(user.id);
    expect((await move(entry.id, 1, 720)).status).toBe(200);
    expect(shown(monday, monday).map(([, start]) => start)).toEqual([720]);
    expect(exportItems(user).find((item) => item.uid === "entry-" + entry.id)?.startMin).toBe(720);
    db.update(users).set({ googleRefreshToken: "fixture-refresh" }).where(eq(users.id, user.id)).run();
    await sync();
    expect(published(entry.id).start?.dateTime).toContain("T12:00");
    expect(shown(monday, monday).map(([, start]) => start)).toEqual([720]);
  });

  it("keeps the newest Poli move when the answer to an earlier write was lost", async () => {
    const entry = addClass();
    setGoogleSyncMode(user.id, "two_way");
    await sync();
    google.put({ ...published(entry.id), location: "Typed in Google" });
    await sync();
    await move(entry.id, 1, 720, "Typed in Google");
    google.losePatchResponse = true;
    await expect(sync()).rejects.toThrow();
    await move(entry.id, 1, 840, "B2");
    await sync();
    await sync();
    expect(shown(monday, monday).map(([, start]) => start)).toEqual([840]);
    expect(published(entry.id).start?.dateTime).toContain("T14:00");
  });

  it("stays reset when the answer to an earlier write was lost", async () => {
    const entry = addClass();
    setGoogleSyncMode(user.id, "two_way");
    await sync();
    google.put({ ...published(entry.id), location: "Typed in Google" });
    await sync();
    await move(entry.id, 1, 720, "Typed in Google");
    google.losePatchResponse = true;
    await expect(sync()).rejects.toThrow();
    await change("reset", { entryId: entry.id });
    await sync();
    await sync();
    expect(shown(monday, monday).map(([, start]) => start)).toEqual([600]);
    expect(published(entry.id).start?.dateTime).toContain("T10:00");
  });

  it("keeps the Google time when the chat only changes the room", async () => {
    await draggedSeries();
    disconnectGoogle(user.id);
    const ctx: ToolContext = { user, location: null, changed: false };
    runTool("move_class", { course: "Design", room: "B2", confirmed: true }, ctx);
    expect(ctx.changed).toBe(true);
    expect(shown(monday, monday).map(([, start]) => start)).toEqual([840]);
    runTool("move_class", { course: "Design", start: "16:00", confirmed: true, allow_overlap: true }, ctx);
    expect(shown(monday, monday).map(([, start]) => start)).toEqual([960]);
  });

  async function draggedDate(patch: Partial<GoogleEvent> = {}) {
    const entry = addClass();
    setGoogleSyncMode(user.id, "two_way");
    await sync();
    const master = published(entry.id);
    google.put({ id: "one-date", recurringEventId: master.id, originalStartTime: local(monday, "10:00"),
      summary: master.summary, location: master.location, description: master.description,
      start: local("2026-11-25", "14:00"), end: local("2026-11-25", "15:00"), ...patch });
    await sync();
    return entry;
  }

  it("keeps the class name and room on a date that was only dragged", async () => {
    await draggedDate();
    const [event] = eventsBetween(user, "2026-11-25", "2026-11-25");
    expect(event).toMatchObject({ title: "Design", abbr: "DSG", room: "A101", startMin: 840 });
    expect(event.note).not.toBe(published(event.entryId!).description);
  });

  it("applies what was changed on that date, and only that", async () => {
    await draggedDate({ summary: "Recovery lab" });
    expect(eventsBetween(user, "2026-11-25", "2026-11-25")[0]).toMatchObject({ title: "Recovery lab", room: "A101" });
    expect(exportItems(user).find((item) => item.uid === "instance-one-date")).toMatchObject({ title: "Recovery lab" });
  });

  it("does not show the dragged date beside the class after the series moves, and brings it back", async () => {
    const entry = await draggedDate();
    const week = () => eventsBetween(user, monday, "2026-11-29").map((e) => e.date);
    const instances = () => exportItems(user).filter((item) => item.uid === "instance-one-date");
    expect(week()).toEqual(["2026-11-25"]);
    disconnectGoogle(user.id);
    await move(entry.id, 4, 600);
    expect(week()).toEqual(["2026-11-26"]);
    expect(instances()).toEqual([]);
    await move(entry.id, 1, 600);
    expect(week()).toEqual(["2026-11-25"]);
    expect(instances()).toHaveLength(1);
  });

  it("still shows edited dates of a series that came from Google, also all day or in another zone", async () => {
    setGoogleSyncMode(user.id, "two_way");
    const york = (day: string, time: string) => ({ dateTime: `${day}T${time}:00`, timeZone: "America/New_York" });
    google.put({ id: "call", summary: "Call", start: york(monday, "20:00"), end: york(monday, "21:00"), recurrence: ["RRULE:FREQ=WEEKLY;COUNT=2"] });
    google.put({ id: "call-edit", recurringEventId: "call", originalStartTime: york("2026-11-30", "20:00"), summary: "Call",
      start: york("2026-12-02", "20:00"), end: york("2026-12-02", "21:00") });
    google.put({ id: "off", summary: "Day off", start: { date: monday }, end: { date: "2026-11-24" }, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=2"] });
    google.put({ id: "off-edit", recurringEventId: "off", originalStartTime: { date: "2026-11-30" }, summary: "Day off",
      start: { date: "2026-12-01" }, end: { date: "2026-12-02" } });
    await sync();
    expect(shown(monday, "2026-12-13").map(([date, , title]) => [date, title]))
      .toEqual([[monday, "Day off"], ["2026-11-24", "Call"], ["2026-12-01", "Day off"], ["2026-12-03", "Call"]]);
    expect(exportItems(user).filter((item) => item.uid.startsWith("instance-")).map((item) => item.uid).sort())
      .toEqual(["instance-call-edit", "instance-off-edit"]);
  });

  it("leaves a description typed in Google on a weekly Poli event", async () => {
    setGoogleSyncMode(user.id, "two_way");
    await change("addPersonal", { title: "Gym", day: 3, startMin: 480, endMin: 540 });
    await sync();
    const event = google.live()[0];
    google.put({ ...event, description: "Bring towel and card" });
    await sync();
    await sync();
    expect(google.events.get(event.id)?.description).toBe("Bring towel and card");
    expect(personalRows()[0].description).toBe("Bring towel and card");
    expect(db.select().from(googleEventLinks).all()).toHaveLength(1);
  });
});

describe("connecting Google Calendar", () => {
  async function callback(fetch: GoogleCalendarFixture["fetch"]) {
    vi.stubGlobal("fetch", fetch);
    vi.spyOn(console, "error").mockImplementation(() => {});
    jar.values.set("upt_google_state", "state");
    signIn(db.update(users).set({ googleRefreshToken: null }).where(eq(users.id, user.id)).returning().get());
    const response = await googleCallback(new Request("http://localhost/api/google/callback?state=state&code=code"));
    return new URL(response.headers.get("location")!).searchParams.get("google");
  }
  const stored = () => db.select().from(users).where(eq(users.id, user.id)).get()!.googleRefreshToken;

  it("says it is connected when only the first sync fails", async () => {
    expect(await callback(async (input, init) => String(input).includes("/calendar/v3/")
      ? Response.json({ error: { message: "unavailable" } }, { status: 503 }) : google.fetch(input, init))).toBe("synced");
    expect(stored()).toBe("fixture-refresh");
  });

  it("says it failed when the grant was revoked and the account disconnected", async () => {
    expect(await callback(async (input, init) => String(init?.body).includes("grant_type=refresh_token")
      ? Response.json({ error: "invalid_grant" }, { status: 400 }) : google.fetch(input, init))).toBe("failed");
    expect(stored()).toBeNull();
  });
});

describe("sign-in limits", () => {
  it("lets the new password in right after a reset", async () => {
    const email = "locked@example.org";
    createUser({ email, name: "Locked Out", password: "old-password-1" });
    for (let i = 0; i < 5; i++) authenticate(email, "wrong-password", "192.0.2.1");
    expect(authenticate(email, "old-password-1", "192.0.2.1").status).toBe("limited");
    const transport = nodemailer.createTransport({ jsonTransport: true });
    const send = vi.spyOn(transport, "sendMail");
    let job!: () => Promise<void>;
    requestPasswordReset(email, "https://poli.example.org", "en", (work) => { job = work; }, transport);
    await job();
    const token = /\/reset\/([A-Za-z0-9_-]+)/.exec(String(send.mock.calls[0][0].text))![1];
    expect(resetPassword(token, "new-password-2")).toBe(true);
    expect(authenticate(email.toUpperCase(), "new-password-2", "192.0.2.1").status).toBe("signed-in");
  });

  it("warns once in production when no client address header is trusted", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("RAILWAY_ENVIRONMENT_ID", "");
    vi.stubEnv("TRUSTED_CLIENT_IP_HEADER", "x-real-ip");
    loginClientAddress(new Headers());
    expect(warn).not.toHaveBeenCalled();
    vi.stubEnv("TRUSTED_CLIENT_IP_HEADER", "");
    for (let i = 0; i < 2; i++) expect(loginClientAddress(new Headers({ "x-real-ip": "192.0.2.5" }))).toBe("unidentified");
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("TRUSTED_CLIENT_IP_HEADER"));
  });
});

describe("requests from another site", () => {
  const request = (path: string, method: string, site?: string) =>
    proxy(new NextRequest("https://poli.upt.ro" + path, { method, headers: site ? { "sec-fetch-site": site } : {} }));

  it("refuses changes asked for by a sibling or foreign site", () => {
    for (const path of ["/api/export/email", "/api/schedule", "/api/google/sync"]) {
      for (const site of ["same-site", "cross-site"]) {
        for (const method of ["POST", "PATCH", "DELETE"]) expect(request(path, method, site).status).toBe(403);
      }
    }
  });

  it("lets the app, the OAuth return, the calendar feed and other programs through, never to the welcome page", () => {
    for (const [path, method, site] of [["/api/schedule", "POST", "same-origin"], ["/api/admin/scrape", "POST"],
      ["/api/google/callback", "GET", "cross-site"], ["/api/ics/token", "GET"], ["/api/schedule", "OPTIONS", "cross-site"]] as const) {
      const response = request(path, method, site);
      expect(response.status).toBe(200);
      expect(response.headers.get("x-middleware-next")).toBe("1");
    }
    expect(request("/", "GET").headers.get("x-middleware-rewrite")).toContain("/welcome");
  });

  it("runs on the home page and the API only", () => {
    const runs = (url: string) => unstable_doesMiddlewareMatch({ config, url });
    expect(["/", "/api/schedule", "/api/export/email"].map(runs)).toEqual([true, true, true]);
    expect(["/login", "/join/abc", "/_next/static/a.js"].map(runs)).toEqual([false, false, false]);
  });
});

it("keeps one seat for someone who joined as a guest and then answers in Contacts", async () => {
  const host = account("host");
  const bea = account("bea");
  inviteContact(host.id, bea.email);
  answerContact(bea.id, host.id, true);
  vi.setSystemTime(new Date("2026-11-16T09:00:00Z"));
  const id = createGroupEvent(host, { contactIds: [bea.id], title: "Football", location: "Pitch", date: "2026-11-20",
    startMin: 1080, duration: 60, deadline: "2026-11-19T12:00", share: true });
  const token = memberEvent(host.id, id)!.shareToken!;
  vi.mocked(getUser).mockResolvedValue(null);
  const form = (response: string) => { const data = new FormData(); data.set("name", "Bea"); data.set("response", response); return data; };
  expect(await publicRsvp(token, "K".repeat(43), {}, form("accepted"))).toEqual({});
  expect(jar.set.map((c) => [c.name, c.path])).toEqual([["upt_guest", `/join/${token}`], [`upt_guest_${id}`, "/"]]);
  expect(memberEvent(host.id, id)?.going).toBe(2);
  signIn(bea);
  expect(await rsvpAction(id, {}, form("declined"))).toEqual({});
  expect(memberEvent(host.id, id)).toMatchObject({ going: 1 });
  expect(memberEvent(host.id, id)?.roster.map((r) => [r.name, r.response])).toEqual([["host", "accepted"], ["bea", "declined"]]);
});

it("counts a line break of a sponsored description as one character", async () => {
  vi.mocked(requireAdmin).mockResolvedValue(account("admin", { role: "admin" }));
  const submit = (description: string) => {
    const data = new FormData();
    for (const [key, value] of Object.entries({ draftId: "3f0e6f2e-8d1a-4f6b-9a2b-2c6f4a1d9e10", title: "Talk", sponsor: "Partner",
      location: "", description, date: "2026-11-25", start: "12:00", end: "13:00" })) data.set(key, value);
    return publishSponsoredEvent(null, data);
  };
  const lines = Array.from({ length: 9 }, (_, i) => "x".repeat(i < 8 ? 65 : 72));
  await expect(submit(lines.join("\r\n"))).rejects.toThrow("NEXT_REDIRECT");
  expect(db.select().from(sponsoredEvents).get()?.description).toBe(lines.join("\n"));
  expect(await submit("x".repeat(601))).toEqual({ error: "details" });
});

it("announces an all-day event without a time of day or a countdown to midnight", async () => {
  await change("addPersonal", { title: "Trip", date: "2026-11-17", allDay: true, startMin: 0, endMin: 1440 });
  const evening = new Date("2026-11-16T21:45:00Z"); // 23:45 on campus, a quarter of an hour before it begins.
  vi.setSystemTime(evening);
  const feed: NotificationFeed = await (await notificationsApi()).json();
  const [notice] = feed.upcoming;
  expect(notice).toMatchObject({ title: "Trip", allDay: true, detail: "Tue 17 Nov · All day" });
  expect(noticeCountdown(notice, evening.getTime(), "en")).toBe("tomorrow");
  expect(alertKey(notice, evening.getTime())).toBeNull();
  expect(historyKeys(notice)).toEqual([]);
});
