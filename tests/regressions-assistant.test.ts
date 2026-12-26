import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const { generate, claudeStream, claudeSend, getUser } = vi.hoisted(() => ({
  generate: vi.fn(), claudeStream: vi.fn(), claudeSend: vi.fn(), getUser: vi.fn(),
}));
vi.mock("@/lib/auth", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/auth")>()), getUser }));
vi.mock("@/i18n/server", async () => {
  const { messages } = await import("@/i18n/messages");
  return { getLocale: async () => "en", getT: async () => messages.en };
});
vi.mock("@google/genai", () => ({
  ApiError: class extends Error { status = 500; },
  FunctionCallingConfigMode: { NONE: "NONE" },
  ThinkingLevel: { LOW: "LOW" },
  GoogleGenAI: class { models = { generateContent: generate }; },
}));
vi.mock("@anthropic-ai/sdk", () => {
  class APIError extends Error { status?: number; }
  return {
    default: class {
      static APIError = APIError;
      static AuthenticationError = class extends APIError {};
      static RateLimitError = class extends APIError {};
      static APIConnectionError = class extends APIError {};
      beta = {
        environments: { create: async () => ({ id: "env-1" }) },
        agents: { create: async () => ({ id: "agent-1", version: 1 }) },
        sessions: { create: async () => ({ id: "session-1" }), events: { stream: claudeStream, send: claudeSend } },
      };
    },
  };
});

import { asc, eq } from "drizzle-orm";
import { POST } from "@/app/api/assistant/route";
import { getDb } from "@/db";
import {
  chatMessages, contacts, courses, entries, entryGroups, exams, faculties, googleEventLinks, groups, personalEvents,
  savedContacts, semesters, specializations, userOverrides, users,
} from "@/db/schema";
import { courseMatcher } from "@/lib/assistant/course-match";
import { doneSoFar } from "@/lib/assistant/toolkit";
import { runTool, type ToolContext } from "@/lib/assistant/tools";
import { slotTaken } from "@/lib/assistant/selection";
import { matchPeople, type Person } from "@/lib/people";
import { eventsBetween, type CalEvent } from "@/lib/schedule";
import { yes } from "./fixtures/confirm";

const ids = { group: 0, otherGroup: 0, semester: 0, faculty: 0, pc: 0, am: 0 };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-23T08:00:00Z")); // Monday of teaching week 9, 10:00 in Timisoara
  vi.stubEnv("DATABASE_PATH", ":memory:");
  vi.stubEnv("ASSISTANT_MODE", "claude");
  vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
  vi.stubEnv("GEMINI_API_KEY", "");
  vi.stubEnv("RESEND_API_KEY", "");
  generate.mockReset();
  claudeStream.mockReset();
  claudeSend.mockReset().mockResolvedValue({});
  getUser.mockReset().mockImplementation(async () => user());

  // A database of its own for every test.
  delete (globalThis as { __uptDb?: unknown }).__uptDb;
  const db = getDb();
  ids.semester = db.select().from(semesters).where(eq(semesters.isCurrent, true)).get()!.id;
  ids.faculty = db.insert(faculties).values({ slug: "ac", name: "Automatică și Calculatoare", shortName: "AC" }).returning().get().id;
  const spec = db.insert(specializations)
    .values({ facultyId: ids.faculty, degree: "bachelor", name: "Tehnologia Informației", slug: "ti", code: "TI" }).returning().get();
  const group = (name: string) => db.insert(groups).values({ specializationId: spec.id, year: 3, name }).returning().get().id;
  ids.group = group("3.1");
  ids.otherGroup = group("3.2");
  const profile = { passwordHash: "x", facultyId: ids.faculty, specializationId: spec.id, year: 3 };
  db.insert(users).values([
    { ...profile, id: "u1", email: "student@example.org", name: "Radu Test", feedToken: "u1", groupId: ids.group },
    { ...profile, id: "u2", email: "ana.pop@example.org", name: "Ana Pop", feedToken: "u2", groupId: ids.otherGroup },
    { ...profile, id: "u3", email: "mariana@example.org", name: "Mariana Ionescu", feedToken: "u3", groupId: ids.otherGroup },
  ]).run();
  // "Programarea calculatoarelor" contains "am", the acronym of the other course.
  ids.pc = course("Programarea calculatoarelor", "PC");
  ids.am = course("Analiză matematică", "AM");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const course = (name: string, abbreviation: string) => getDb().insert(courses)
  .values({ key: abbreviation, semesterId: ids.semester, facultyId: ids.faculty, name, abbreviation, year: 3 }).returning().get().id;
const user = () => getDb().select().from(users).where(eq(users.id, "u1")).get()!;
const context = (over: Partial<ToolContext> = {}): ToolContext => ({ user: user(), location: null, changed: false, locale: "en", ...over });
const run = (name: string, input: object, ctx = context()) => runTool(name, input, ctx) as Record<string, unknown>;

/** A weekly two-hour class of one group. */
function weekly(courseId: number, day: number, startMin: number, groupId = ids.group) {
  const entry = getDb().insert(entries).values({
    key: `${courseId}-${day}-${startMin}`, semesterId: ids.semester, courseId, kind: "course", day, startMin,
    endMin: startMin + 120, room: "A115", rawText: "test",
  }).returning().get();
  getDb().insert(entryGroups).values({ entryId: entry.id, groupId }).run();
  return entry.id;
}

const hide = (...entryIds: number[]) =>
  getDb().insert(userOverrides).values(entryIds.map((entryId) => ({ userId: "u1", entryId, hidden: true }))).run();
const overrides = () => getDb().select().from(userOverrides).all().map((o) => o.entryId);

describe("a course named by its acronym or in full", () => {
  it("never reaches another course whose name merely contains it, even when the meant one is not there", () => {
    weekly(ids.pc, 1, 720);
    hide(weekly(ids.am, 2, 720));
    const before = overrides();

    expect(run("move_class", { course: "AM", weekday: 4, start: "08:00" })).toHaveProperty("error");
    expect(run("hide_class", { course: "AM" })).toHaveProperty("error");
    expect(overrides()).toEqual(before);
  });

  it("still takes part of a name when nothing is called exactly that", () => {
    const known = [{ title: "Programarea calculatoarelor", abbr: "PC" }, { title: "Analiză matematică", abbr: "AM" }];
    const meant = (query: string) => known.filter(courseMatcher(query, known)).map((c) => c.abbr);
    expect(meant("AM")).toEqual(["AM"]);
    expect(meant("analiza")).toEqual(["AM"]);
    expect(meant("calculatoare")).toEqual(["PC"]);
    expect(meant("mat")).toEqual(["AM"]);
    const numbered = [{ title: "Sisteme de operare 2", abbr: "SO2" }, { title: "Software", abbr: "SW" }];
    expect(numbered.filter(courseMatcher("SO", numbered)).map((c) => c.abbr)).toEqual(["SO2"]);
  });

  it("still offers the student's own entry that names the course when asked to move it", () => {
    weekly(ids.pc, 1, 720);
    weekly(ids.am, 2, 720);
    run("add_personal_event", { title: "AM tutoring", date: "2026-11-25", start: "18:00", end: "19:00", confirmed: true, allow_overlap: true });
    const offered = run("choose_event_to_move", { title: "AM" }) as { events: Array<{ title: string }> };
    expect([...new Set(offered.events.map((e) => e.title))].sort()).toEqual(["AM tutoring", "Analiză matematică"]);
  });

  it("does not take a short acronym nobody has from the middle of a word", () => {
    weekly(ids.pc, 1, 720);
    getDb().delete(courses).where(eq(courses.id, ids.am)).run();
    expect(run("hide_class", { course: "AM" })).toHaveProperty("error");
    expect(overrides()).toEqual([]);
  });

  it("finds an exam listed with its part after the course's name", () => {
    weekly(ids.am, 2, 720);
    const sitting = { facultyId: ids.faculty, year: 3, date: "2027-02-01", startMin: 540, endMin: 660, rawText: "x" };
    getDb().insert(exams).values([
      { ...sitting, key: "a", courseName: "Analiză matematică I" },
      { ...sitting, key: "b", courseName: "Analiză matematică pentru ingineri" },
    ]).run();
    const found = run("find_exams", { course: "Analiza matematica" }) as { exams: Array<{ course: string }> };
    expect(found.exams.map((x) => x.course)).toEqual(["Analiză matematică I"]);
  });

  it("restores a hidden class by the course's name, leaving other courses as they are", () => {
    const pc = weekly(ids.pc, 1, 720);
    hide(pc, weekly(ids.am, 2, 720));
    run("restore_class", { course: "AM" });
    expect(overrides()).toEqual([pc]);
  });

  it("restores a hidden class of a course followed with another group", () => {
    hide(weekly(course("Astronomie", "AST"), 3, 960, ids.otherGroup));
    expect(run("restore_class", { course: "Astronomie" })).not.toHaveProperty("error");
    expect(overrides()).toEqual([]);
  });
});

describe("the student's own entry named after a course", () => {
  const own = (title: string) => run("add_personal_event", { title, date: "2026-11-23", start: "18:00", end: "19:00", confirmed: true, allow_overlap: true });
  const offered = (title: string) => (run("choose_event_to_move", { title }) as { events: Array<{ title: string }> }).events.map((e) => e.title);

  it("is offered for a course's full name of several words", () => {
    own("Study: Analiză matematică (1/6)");
    expect(offered("Analiza matematica")).toEqual(["Study: Analiză matematică (1/6)"]);
  });

  it("is not offered for an acronym found only inside a word", () => {
    weekly(ids.am, 4, 720);
    own("Programarea frizerului");
    expect(offered("AM")).not.toContain("Programarea frizerului");
  });

  it("is offered for the acronym of the course it is named after", () => {
    weekly(ids.am, 4, 720);
    own("Study: Analiză matematică (1/6)");
    expect(offered("AM")).toContain("Study: Analiză matematică (1/6)");
  });

  it.each(["Analiza matematica", "AM"])("is marked attended when no class of that course is meant that day: %s", (course) => {
    weekly(ids.am, 4, 720);
    own("Study: Analiză matematică (1/6)");
    expect(run("mark_attendance", { course, date: "2026-11-23", status: "attended" }))
      .toMatchObject({ events: [expect.stringContaining("Study: Analiză matematică")] });
    expect(run("get_attendance", { course })).toMatchObject({ marked: 1, attended: 1 });
  });
});

describe("the walk to the next class", () => {
  it("is looked for past a long break", async () => {
    // A class with no room published answers before the walkthrough service is asked.
    getDb().update(entries).set({ room: "" }).where(eq(entries.id, weekly(ids.pc, 1, 720))).run();
    vi.setSystemTime(new Date("2026-12-25T08:00:00Z"));
    expect(await runTool("campus_route", { to: "next" }, context())).toMatchObject({ for_class: { date: "2027-01-11" } });
  });
});

describe("directions to what comes next", () => {
  const next = () => run("get_directions", { destination: "next" }) as { event?: { date: string }; not_today?: string; none_coming_up?: boolean };
  beforeEach(() => { weekly(ids.pc, 1, 720); });

  it("names no day for a class of today", () => {
    expect(next()).toMatchObject({ event: { date: "2026-11-23" } });
    expect(next().not_today).toBeUndefined();
  });

  it("finds the class after a long break and says which day it is", () => {
    vi.setSystemTime(new Date("2026-12-25T08:00:00Z"));
    expect(next()).toMatchObject({ event: { date: "2027-01-11" }, not_today: expect.stringContaining("Monday 2027-01-11") });
  });

  it("says when nothing is coming up", () => {
    vi.setSystemTime(new Date("2028-12-25T08:00:00Z"));
    expect(next()).toMatchObject({ none_coming_up: true });
  });
});

describe("classes deleted or changed in Google Calendar", () => {
  const base = {
    summary: "Class", location: "A115", description: "", reminders: { useDefault: true },
    timing: { start: { dateTime: "2026-11-23T12:00:00+02:00" }, end: { dateTime: "2026-11-23T14:00:00+02:00" } },
  };
  const link = (entryId: number, change: Partial<typeof googleEventLinks.$inferInsert>) => getDb().insert(googleEventLinks)
    .values({ userId: "u1", uid: `entry-${entryId}`, googleId: `g${entryId}`, base, ...change }).run();
  const deleted = (entryId: number) => link(entryId, { remote: { id: `g${entryId}`, status: "cancelled" } });
  const relocated = (entryId: number) => link(entryId, { overrides: { location: "Home" } });
  const shown = () => eventsBetween(user(), "2026-11-23", "2026-11-29").filter((e) => e.type === "class").map((e) => `${e.abbr} ${e.room}`);

  it("are restored by the course's name, as the calendar's reset button does", () => {
    deleted(weekly(ids.am, 2, 720));
    relocated(weekly(ids.pc, 1, 720));
    expect(shown()).toEqual(["PC Home"]);

    expect(run("restore_class", { course: "AM" })).toEqual({ restored: 1 });
    expect(shown()).toEqual(["PC Home", "AM A115"]);

    const ctx = context();
    expect(run("restore_class", { course: "PC" }, ctx)).toEqual({ restored: 1 });
    expect(ctx.changed).toBe(true);
    expect(shown()).toEqual(["PC A115", "AM A115"]);
  });

  it("count among everything to restore, once when the class was also changed in Poli", () => {
    const am = weekly(ids.am, 2, 720);
    const pc = weekly(ids.pc, 1, 720);
    deleted(am);
    relocated(pc);
    getDb().insert(userOverrides).values({ userId: "u1", entryId: pc, day: 4 }).run();
    // A reminder the student chose in Google changes nothing in the timetable.
    const other = weekly(ids.pc, 3, 720);
    link(other, { overrides: { reminders: { useDefault: false } } });

    const turn = context();
    expect(run("restore_class", {}, turn)).toMatchObject({ weekly_changes: 2, one_off_moves: 0 });
    expect(shown()).toEqual(["PC A115", "PC Home"]);
    yes(turn);
    expect(run("restore_class", { confirmed: true }, turn)).toEqual({ restored: 2 });
    expect(shown()).toEqual(["PC A115", "AM A115", "PC A115"]);
    expect(getDb().select().from(googleEventLinks).all().map((l) => l.uid).sort()).toEqual([`entry-${pc}`, `entry-${other}`].sort());
  });
});

describe("free times at a weekend", () => {
  const dates = (input: object) => (run("find_free_slots", input).free as Array<{ date?: string }>).map((slot) => JSON.stringify(slot));

  it("offers Saturday when Saturday is what was asked about", () => {
    expect(dates({ from: "2026-11-28" }).join()).toContain("2026-11-28");
    expect(dates({ from: "2026-11-28", to: "2026-11-29" }).join()).toContain("2026-11-29");
  });

  it("still leaves the weekend out of a longer range", () => {
    const days = dates({ from: "2026-11-27", to: "2026-11-30" }).join();
    expect(days).toContain("2026-11-27");
    expect(days).not.toContain("2026-11-28");
  });
});

describe("something weekly that meets a class only after a break", () => {
  it("is checked against the next teaching dates, not only the next two weeks", () => {
    vi.setSystemTime(new Date("2026-12-22T08:00:00Z")); // in the winter holiday
    weekly(ids.am, 2, 720);
    const result = run("add_personal_event", { title: "Gym", weekday: 2, start: "12:00", end: "13:00" });
    expect(JSON.stringify(result)).toContain("Analiză matematică");
    expect(getDb().select().from(personalEvents).all()).toEqual([]);
  });
});

describe("two previews proposed in one reply", () => {
  it("tells the model the first one was dropped", () => {
    const ctx = context({ confirmPreview: () => undefined });
    const first = run("add_personal_event", { title: "Gym", date: "2026-11-24", start: "18:00", end: "19:00" }, ctx);
    expect(first).not.toHaveProperty("not_saved_earlier_preview");
    const second = run("add_personal_event", { title: "Swim", date: "2026-11-25", start: "18:00", end: "19:00" }, ctx);
    expect(second.not_saved_earlier_preview).toContain("Gym");
    expect(ctx.preview?.title).toBe("Swim");
  });

  it("tells the model when a confirmed call saved nothing", () => {
    const ctx = context({ confirmPreview: () => undefined });
    const result = run("add_personal_event", { title: "Gym", date: "2026-11-24", start: "18:00", end: "19:00", confirmed: true }, ctx);
    expect(result.not_saved).toBe(true);
    expect(ctx.changed).toBe(false);
  });
});

const person = (name: string, id: number): Person => ({ kind: "saved", id, name, groupId: null });
const saved = () => getDb().select().from(savedContacts).all().map((c) => c.name);

describe("contacts", () => {
  it("matches a person by the start of the words of their name", () => {
    const people = ["Ana Pop", "Mariana Ionescu", "Ana-Maria Rus"].map(person);
    const names = (query: string) => matchPeople(people, query).map((p) => p.name);
    expect(names("ana")).toEqual(["Ana Pop", "Ana-Maria Rus"]);
    expect(names("ana p")).toEqual(["Ana Pop"]);
    expect(names("maria")).toEqual(["Mariana Ionescu", "Ana-Maria Rus"]);
    expect(matchPeople([person("Ana", 1)], "Mariana Ionescu")).toEqual([]);
  });

  it("removes nobody whose name only contains the one asked for", () => {
    run("save_contact", { name: "Mariana Ionescu", group: "TI 3.2" });
    run("save_contact", { name: "Ana", group: "TI 3.2" });
    const turn = context();
    expect(run("remove_contact", { person: "Ana" }, turn)).toHaveProperty("needs_confirmation");
    yes(turn);
    run("remove_contact", { person: "Ana" }, turn);
    expect(saved()).toEqual(["Mariana Ionescu"]);
    expect(run("remove_contact", { person: "ana" })).toHaveProperty("error");
    expect(run("remove_contact", { person: "Mariana Ionescu Popa" })).toHaveProperty("error");
    expect(saved()).toEqual(["Mariana Ionescu"]);
  });

  it("does not list the e-mail of someone asked from the directory", () => {
    getDb().insert(contacts).values({ firstId: "u1", secondId: "u2", requestedBy: "u1" }).run();
    const listed = run("list_contacts", {});
    expect(listed.requests_sent).toEqual([{ name: "Ana Pop" }]);
    expect(JSON.stringify(listed)).not.toContain("ana.pop@");
  });

  it("does not offer to invite someone already linked or waiting", () => {
    getDb().insert(contacts).values([
      { firstId: "u1", secondId: "u2", requestedBy: "u1", accepted: true },
      { firstId: "u1", secondId: "u3", requestedBy: "u3" },
    ]).run();
    for (const email of ["ana.pop@example.org", "mariana@example.org"]) {
      const result = run("invite_contact", { email });
      expect(result).toHaveProperty("error");
      expect(result).not.toHaveProperty("needs_confirmation");
    }
  });
});

describe("planning from a free-time card", () => {
  const event = (type: string, startMin: number, endMin: number) => ({ type, startMin, endMin }) as CalEvent;

  it("is not blocked by a university event, which gives way to the student's plans", () => {
    expect(slotTaken([event("upt", 600, 720)], 600, 660)).toBe(false);
    expect(slotTaken([event("class", 600, 720)], 600, 660)).toBe(true);
    expect(slotTaken([event("exam", 600, 600)], 660, 720)).toBe(true);
  });
});

const events = (...list: object[]) => (async function* () { yield* list; })();
const idle = (type = "end_turn") => ({ type: "session.status_idle", stop_reason: { type } });
const says = (text: string) => ({ type: "agent.message", content: [{ type: "text", text }] });
const uses = (name: string, input: object) => ({ type: "agent.custom_tool_use", id: "call-1", name, input });

async function ask(message: string) {
  const response = await POST(new Request("http://localhost/api/assistant", { method: "POST", body: JSON.stringify({ message }) }));
  const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
  return {
    text: lines.filter((l) => l.type === "text").map((l) => l.text).join(""),
    done: lines.find((l) => l.type === "done") as { engine: string; notice?: string },
  };
}
const stored = () => getDb().select().from(chatMessages).orderBy(asc(chatMessages.id)).all();
/** The text of the last message sent to the Claude session. */
const sent = () => claudeSend.mock.calls.at(-1)![1].events[0].content[0].text as string;

describe("Claude ending a turn without a word", () => {
  it.each([
    ["an error", [{ type: "session.error", error: { type: "overloaded_error" } }, idle("retries_exhausted")]],
    ["a refusal", [idle("refusal")]],
    ["a lost stream", []],
  ])("after %s hands the question to the built-in assistant and says so", async (_, list) => {
    claudeStream.mockResolvedValue(events(...list));
    const reply = await ask("what do I have today?");
    expect(reply.done.engine).toBe("basic");
    expect(reply.done.notice).toContain("Claude did not answer");
    expect(reply.text).not.toBe("");
    expect(stored().at(-1)).toMatchObject({ role: "assistant", content: reply.text });
  });

  it("is not needed when it recovered from an error and answered", async () => {
    claudeStream.mockResolvedValue(events({ type: "session.error", error: { type: "overloaded_error" } }, says("Free."), idle()));
    const reply = await ask("am I free?");
    expect(reply).toMatchObject({ text: "Free.", done: { engine: "claude" } });
  });

  it("after a tool changed something says that instead of answering afresh", async () => {
    claudeStream.mockResolvedValue(events(uses("save_contact", { name: "Dan Rus", group: "TI 3.2" }), { type: "session.status_terminated" }));
    const reply = await ask("save my classmate Dan Rus");
    expect(saved()).toEqual(["Dan Rus"]);
    expect(reply.text).toContain("Some changes were made");
  });
});

describe("what happened outside the Claude session", () => {
  it("is told to it with the next question, once", async () => {
    claudeStream.mockImplementation(async () => events(says("Sure."), idle()));
    await ask("when is AM?");
    expect(sent()).not.toContain("did not see");

    // Accepted with the button, so the session never heard of it.
    getDb().insert(chatMessages).values([
      { userId: "u1", role: "user", content: "yes, add it" },
      { userId: "u1", role: "assistant", content: "Saved Gym on Tuesday." },
    ]).run();
    await ask("thanks, anything else?");
    expect(sent()).toContain("did not see");
    expect(sent()).toContain('student: "yes, add it"');
    expect(sent()).toContain('Poli: "Saved Gym on Tuesday."');
    expect(sent()).not.toContain('"Sure."');
    expect(sent().endsWith("\nthanks, anything else?")).toBe(true);

    await ask("and tomorrow?");
    expect(sent()).not.toContain("did not see");
  });
});

describe("an answer cut off after the calendar was e-mailed", () => {
  it("says where it went, and nothing when nothing happened", () => {
    expect(doneSoFar(context())).toBeUndefined();
    expect(doneSoFar(context({ emailedTo: "me@example.org" }))).toContain("sent to me@example.org");
  });
});

describe("Gemini giving up after its tools acted", () => {
  it("still says that something changed", async () => {
    vi.stubEnv("ASSISTANT_MODE", "auto");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    generate
      .mockResolvedValueOnce({ candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "1", name: "save_contact", args: { name: "Dan Rus", group: "TI 3.2" } } }] }, finishReason: "STOP" }] })
      .mockResolvedValueOnce({ candidates: [{ finishReason: "SAFETY" }] });
    const reply = await ask("save my classmate Dan Rus");
    expect(reply.text).toContain("Some changes were made");
    expect(reply.text).toContain("safety");
  });
});
