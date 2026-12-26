import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/assistant/route";
import { getDb } from "@/db";
import {
  contacts, courses, entries, entryGroups, faculties, groups, groupEvents, personalEvents, savedContacts, semesters, specializations,
  userOverrides, users,
} from "@/db/schema";
import { messages } from "@/i18n/messages";
import { isYes } from "@/lib/assistant/confirm";
import { runTool, type ToolContext } from "@/lib/assistant/tools";
import { getUser } from "@/lib/auth";
import { studyBlocks } from "@/lib/study-plan";
import { yes } from "./fixtures/confirm";

vi.mock("@/lib/auth", async (load) => ({ ...(await load<typeof import("@/lib/auth")>()), getUser: vi.fn() }));
vi.mock("@/i18n/server", async (load) => ({
  ...(await load<typeof import("@/i18n/server")>()), getLocale: async () => "en", getT: async () => (await import("@/i18n/messages")).messages.en,
}));
const generate = vi.hoisted(() => vi.fn());
vi.mock("@google/genai", async (load) => ({
  ...(await load<typeof import("@google/genai")>()),
  GoogleGenAI: class { models = { generateContent: generate }; },
}));

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const ids = { group: 0, otherGroup: 0, entry: 0 };
const me = () => getDb().select().from(users).where(eq(users.id, "u1")).get()!;
const context = (): ToolContext => ({ user: me(), location: null, changed: false, locale: "en" });
/** Some tools answer at once and some later: always await. */
const run = async (name: string, input: Any, turn: ToolContext) => await runTool(name, input, turn) as Any;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-23T08:00:00Z")); // Monday of teaching week 9, 10:00 in Timisoara
  vi.stubEnv("DATABASE_PATH", ":memory:");
  vi.stubEnv("GEMINI_API_KEY", "test");
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  generate.mockReset();
  vi.mocked(getUser).mockImplementation(async () => me());

  // A database of its own for every test.
  delete (globalThis as { __uptDb?: unknown }).__uptDb;
  const db = getDb();
  const semester = db.select().from(semesters).where(eq(semesters.isCurrent, true)).get()!.id;
  const faculty = db.insert(faculties).values({ slug: "ac", name: "Automatică și Calculatoare", shortName: "AC" }).returning().get().id;
  const spec = db.insert(specializations)
    .values({ facultyId: faculty, degree: "bachelor", name: "Tehnologia Informației", slug: "ti", code: "TI" }).returning().get().id;
  const group = (name: string) => db.insert(groups).values({ specializationId: spec, year: 3, name }).returning().get().id;
  ids.group = group("3.1");
  ids.otherGroup = group("3.2");
  const profile = { passwordHash: "x", facultyId: faculty, specializationId: spec, year: 3, groupId: ids.group };
  db.insert(users).values([
    { ...profile, id: "u1", email: "student@example.org", name: "Radu Test", feedToken: "old-token", googleRefreshToken: "token" },
    { ...profile, id: "u2", email: "ana@example.org", name: "Ana Pop", feedToken: "u2" },
    { ...profile, id: "u3", email: "mihai@example.org", name: "Mihai Ionescu", feedToken: "u3" },
    { ...profile, id: "u4", email: "new@example.org", name: "Ioana New", feedToken: "u4" },
  ]).run();
  db.insert(contacts).values([
    { firstId: "u1", secondId: "u2", requestedBy: "u1", accepted: true },
    { firstId: "u1", secondId: "u3", requestedBy: "u3" },
  ]).run();
  db.insert(savedContacts).values({ userId: "u1", name: "Dan Rus", nameKey: "dan rus", groupId: ids.otherGroup }).run();
  const course = db.insert(courses).values({ key: "pc", semesterId: semester, facultyId: faculty, name: "Programare", abbreviation: "PC", year: 3 }).returning().get().id;
  ids.entry = db.insert(entries).values({
    key: "pc-c", semesterId: semester, courseId: course, kind: "course", day: 2, startMin: 600, endMin: 720, room: "A115", rawText: "PC",
  }).returning().get().id;
  // A shared lecture, so that both groups have a published timetable.
  db.insert(entryGroups).values([ids.group, ids.otherGroup].map((groupId) => ({ entryId: ids.entry, groupId }))).run();
  db.insert(userOverrides).values({ userId: "u1", entryId: ids.entry, hidden: true }).run();
  db.insert(personalEvents).values({ userId: "u1", title: "Dentist", date: "2026-11-25", startMin: 600, endMin: 660 }).run();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** Everything a gated action could change, apart from mail. */
const snapshot = () => {
  const db = getDb();
  return JSON.stringify({
    me: me(), contacts: db.select().from(contacts).all(), saved: db.select().from(savedContacts).all(),
    overrides: db.select().from(userOverrides).all(), events: db.select().from(personalEvents).all(), group: db.select().from(groupEvents).all(),
  });
};

describe("what counts as a yes", () => {
  it("takes a yes in English or Romanian, with or without diacritics", () => {
    for (const message of ["yes", "Yes!", "yes please", "ok", "Sure, go ahead", "confirm", "yes, do it", "da", "Da.", "da, te rog", "confirmă", "confirma",
      "Sigur", "bine", "da, fă-o", "da, fa-o"]) expect(isYes(message), message).toBe(true);
    expect(isYes("yes, send it", "send")).toBe(true);
    expect(isYes("trimite-o", "send")).toBe(true);
    expect(isYes("trimite-o")).toBe(false);
    expect(isYes("da, trimite", "send")).toBe(true);
    expect(isYes("da, șterge-l", "remove")).toBe(true);
    expect(isYes("delete it", "remove")).toBe(true);
  });

  it("takes nothing else", () => {
    for (const message of ["", "no", "nu", "yes?", "da?", "yes, but at 5", "da, mâine", "not yet", "no, yes", "ok, thanks", "bine, mulțumesc",
      "what did you say yes to", "cancel", "maybe", "don't", "yes " + "please ".repeat(20)]) expect(isYes(message, "remove"), message).toBe(false);
    // The words of one action do not approve another.
    expect(isYes("send it", "remove")).toBe(false);
  });

  it("knows the natural answers to each question", () => {
    for (const [message, verb] of [["yes, confirm it", "send"], ["yes, email it", "send"], ["yes, invite them", "create"], ["yes, book it", "create"],
      ["yes, cancel it", "cancel"], ["da, anulează", "cancel"], ["yes, withdraw it", "cancel"], ["da, anulează-le", "restore"],
      ["yes, delete the blocks", "remove"], ["da, treci", "change"]] as const) expect(isYes(message, verb), message).toBe(true);
    // Alone, or about something else, "cancel" means never mind.
    for (const [message, verb] of [["cancel", "cancel"], ["cancel it", "cancel"], ["anulează", "restore"], ["ok, cancel", "restore"],
      ["yes, cancel it", "restore"], ["yes, cancel", "remove"], ["da, anulează", "send"]] as const) expect(isYes(message, verb), message).toBe(false);
  });
});

/** Every tool that shares, sends, deletes or replaces, with what the question has to name. */
const GATED: Array<[string, Any, string]> = [
  ["invite_contact", { email: "new@example.org" }, "new@example.org"],
  ["answer_contact_request", { person: "Mihai", accept: true }, "mihai@example.org"],
  ["remove_contact", { person: "Ana Pop" }, "Ana Pop"],
  ["remove_contact", { person: "Dan Rus" }, "Dan Rus"],
  ["create_group_event", { title: "Project", date: "2026-11-27", start: "16:00", people: ["Ana"] }, "Project"],
  ["set_group", { programme_id: 0, year: 3, group_id: 0 }, "3.2"],
  ["renew_calendar_link", {}, "calendar link"],
  ["google_calendar", { action: "disconnect" }, "Google"],
  ["restore_class", {}, "Weekly changes: 1"],
  ["remove_personal_event", { title: "Dentist" }, "Dentist"],
  ["plan_exam_study", { extra_exams: [{ course: "Algebră", date: "2026-12-10" }] }, "Algebră"],
];

/** Fills in the ids only the database knows. */
const inputOf = (name: string, input: Any) => name === "set_group"
  ? { ...input, programme_id: me().specializationId, group_id: ids.otherGroup } : input;

describe("a tool never acts on the model's word", () => {
  it.each(GATED)("%s waits for the student's yes and then runs once", async (name, given, named) => {
    const input = inputOf(name, given);
    const turn = context();
    const before = snapshot();
    // `confirmed` from the model, as often as it likes, changes nothing.
    for (let i = 0; i < 2; i++) expect((await run(name, { ...input, confirmed: true }, turn)).needs_confirmation).toContain(named);
    expect(snapshot()).toBe(before);
    expect(turn.changed).toBe(false);
    yes(turn);
    const done = await run(name, { ...input, confirmed: true }, turn);
    expect(done).not.toHaveProperty("needs_confirmation");
    expect(done).not.toHaveProperty("error");
    const after = snapshot();
    expect(after).not.toBe(before);
    // The same yes is not good for a second run.
    await run(name, { ...input, confirmed: true }, turn);
    expect(snapshot()).toBe(after);
  });

  it("holds Google sync and mail to a new address", async () => {
    const turn = context();
    expect((await run("google_calendar", { action: "sync", confirmed: true }, turn)).needs_confirmation).toContain("Google");
    const sent = await run("email_calendar", { to: "stranger@example.org", confirmed: true }, turn);
    expect(sent.needs_confirmation).toContain("stranger@example.org");
    expect(me().calendarEmailedAt).toBeNull();
  });

  it("does not let a yes to one thing approve another", async () => {
    const turn = context();
    await run("renew_calendar_link", {}, turn);
    yes(turn);
    expect(await run("remove_contact", { person: "Ana Pop", confirmed: true }, turn)).toHaveProperty("needs_confirmation");
    expect(getDb().select().from(contacts).all()).toHaveLength(2);
    // Nor to other details of the same thing.
    const invite = context();
    await run("invite_contact", { email: "new@example.org" }, invite);
    yes(invite);
    expect(await run("invite_contact", { email: "other@example.org", confirmed: true }, invite)).toHaveProperty("needs_confirmation");
    expect(getDb().select().from(contacts).all()).toHaveLength(2);
  });

  it("never wipes a saved study plan with an empty one", async () => {
    const turn = context();
    const args = { extra_exams: [{ course: "Algebră", date: "2026-12-10" }] };
    await run("plan_exam_study", args, turn);
    yes(turn);
    const saved = (await run("plan_exam_study", args, turn)).saved_blocks;
    expect(saved).toBeGreaterThan(0);
    const later = context();
    expect(await run("plan_exam_study", { extra_exams: [{ course: "Algebră", date: "2026-11-23" }], confirmed: true }, later)).not.toHaveProperty("saved_blocks");
    expect(studyBlocks("u1")).toHaveLength(saved);
  });
});

/** A second changed class, of another course. */
function hideAnother() {
  const db = getDb();
  const { semesterId, facultyId } = db.select().from(courses).get()!;
  const course = db.insert(courses).values({ key: "poo", semesterId, facultyId, name: "Programare orientată pe obiecte", abbreviation: "POO", year: 3 }).returning().get().id;
  const entry = db.insert(entries).values({ key: "poo-c", semesterId, courseId: course, kind: "course", day: 3, startMin: 600, endMin: 720, room: "A115", rawText: "POO" })
    .returning().get().id;
  db.insert(entryGroups).values({ entryId: entry, groupId: ids.group }).run();
  db.insert(userOverrides).values({ userId: "u1", entryId: entry, hidden: true }).run();
}
const hidden = () => getDb().select().from(userOverrides).all().length;

describe("ways around the question", () => {
  it("does not let courses named one at a time, or all at once, restore everything", async () => {
    hideAnother();
    const together = context();
    const all = await run("restore_class", { course: "Programare, Programare orientată pe obiecte" }, together);
    expect(all.needs_confirmation).toContain("Programare orientată pe obiecte");
    expect(hidden()).toBe(2);

    const turn = context();
    expect(await run("restore_class", { course: "PC" }, turn)).toEqual({ restored: 1 });
    const second = await run("restore_class", { course: "POO", confirmed: true }, turn);
    expect(second.needs_confirmation).toContain("Undo your changes to Programare orientată pe obiecte?");
    expect(hidden()).toBe(1);
    yes(turn);
    expect(await run("restore_class", { course: "POO", confirmed: true }, turn)).toEqual({ restored: 1 });
  });

  it("asks once for a study plan even when today's blocks start later by the time of the yes", async () => {
    vi.setSystemTime(new Date("2026-11-23T08:01:00Z")); // 10:01
    const args = { extra_exams: [{ course: "Algebră", date: "2026-11-25" }] };
    const turn = context();
    await run("plan_exam_study", args, turn);
    yes(turn);
    vi.setSystemTime(new Date("2026-11-23T08:31:00Z"));
    expect((await run("plan_exam_study", args, turn)).saved_blocks).toBeGreaterThan(0);
  });

  it("asks again when the plan's other times change between the question and the yes", async () => {
    const args = { extra_exams: [{ course: "Algebră", date: "2026-12-10" }] };
    const turn = context();
    await run("plan_exam_study", args, turn);
    yes(turn);
    expect(await run("plan_exam_study", { ...args, earliest: "06:00", confirmed: true }, turn)).toHaveProperty("needs_confirmation");
    expect(studyBlocks("u1")).toHaveLength(0);
  });
});

/** One Gemini turn: it calls a tool, then says something vague. */
function model(name: string, args: Any, text = "Shall I?") {
  const turn = (parts: unknown[]) => ({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] });
  generate.mockResolvedValueOnce(turn([{ functionCall: { id: "1", name, args } }])).mockResolvedValueOnce(turn([{ text }]));
}
const says = (text: string) => generate.mockResolvedValueOnce({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }] });

async function ask(message: string, spoken = false) {
  const res = await POST(new Request("http://localhost/api/assistant", { method: "POST", body: JSON.stringify({ message, spoken }) }));
  expect(res.status).toBe(200);
  const chunks = (await res.text()).trim().split("\n").map((line) => JSON.parse(line));
  return { done: chunks.at(-1), text: chunks.filter((c) => c.type === "text").map((c) => c.text).join("\n\n") };
}

/** What the model was told its last tool call did. */
const toolResult = () => {
  const { response } = generate.mock.calls.at(-1)![0].contents.at(-1).parts[0].functionResponse;
  return response.output ?? response.error;
};
const token = () => me().feedToken;
const renew = () => model("renew_calendar_link", { confirmed: true });
const question = messages.en.assistant.confirm.calendarLink;

describe("the chat", () => {
  it("shows what a yes would do, whatever the model wrote, and acts on the next one", async () => {
    model("invite_contact", { email: "new@example.org", confirmed: true }, "Is that all right?");
    const first = await ask("Invite new@example.org");
    expect(first.text).toContain("Is that all right?");
    expect(first.text).toContain("Send a contact request to new@example.org?");
    expect(first.done.choices).toEqual([{ label: "Yes", reply: "Yes" }, { label: "No", reply: "No" }]);
    expect(getDb().select().from(contacts).all()).toHaveLength(2);

    model("invite_contact", { email: "new@example.org", confirmed: true }, "Sent.");
    const second = await ask("yes");
    expect(toolResult()).toMatchObject({ request_sent_to: "new@example.org" });
    expect(second.text).toBe("Sent.");
    expect(second.done.choices).toBeUndefined();
    // The model is told what was waiting, so that it repeats exactly that.
    expect(JSON.stringify(generate.mock.calls.at(-1)![0].contents)).toContain("this message is that yes");
  });

  it("needs a yes: not a no, a change of mind or a question", async () => {
    for (const reply of ["no", "yes, but tomorrow", "what happens then?"]) {
      renew();
      await ask("Replace my calendar link");
      renew();
      await ask(reply);
      expect(toolResult().needs_confirmation, reply).toBe(question);
      expect(token()).toBe("old-token");
    }
  });

  it("shows only the question when the model adds nothing", async () => {
    generate.mockResolvedValueOnce({ candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "1", name: "renew_calendar_link", args: {} } }] } }] })
      .mockResolvedValueOnce({ candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }] });
    expect((await ask("Replace my calendar link")).text).toBe(`${question} ${messages.en.assistant.confirm.how}`);
  });

  it("asks about a name that fits two changed courses without AI, and restores both on a yes", async () => {
    vi.stubEnv("GEMINI_API_KEY", "");
    hideAnother();
    const first = await ask("restore program");
    expect(first.text).toContain("Undo your changes to Programare, Programare orientată pe obiecte?");
    expect(hidden()).toBe(2);
    await ask("yes");
    expect(hidden()).toBe(0);
  });

  it("forgets the question after any other message", async () => {
    renew();
    await ask("Replace my calendar link");
    says("Your next class is on Tuesday.");
    await ask("What is my next class?");
    renew();
    await ask("yes");
    expect(token()).toBe("old-token");
  });

  it("forgets a question left unanswered for a while", async () => {
    renew();
    await ask("Replace my calendar link");
    vi.setSystemTime(new Date("2026-11-23T08:16:00Z"));
    renew();
    const late = await ask("yes");
    expect(token()).toBe("old-token");
    expect(late.text).toContain(question);
  });

  it("takes one yes for one run", async () => {
    renew();
    await ask("Replace my calendar link");
    renew();
    await ask("yes");
    const replaced = token();
    expect(replaced).not.toBe("old-token");
    renew();
    await ask("yes");
    expect(token()).toBe(replaced);
  });

  it("accepts a spoken pick of the Yes button", async () => {
    renew();
    await ask("Replace my calendar link", true);
    renew();
    await ask("the first one", true);
    expect(token()).not.toBe("old-token");
  });

  it("keeps nothing waiting when the reply that asked failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    generate.mockResolvedValueOnce({ candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "1", name: "renew_calendar_link", args: {} } }] } }] })
      .mockRejectedValueOnce(new Error("offline"));
    await ask("Replace my calendar link");
    renew();
    await ask("yes");
    expect(token()).toBe("old-token");
    vi.restoreAllMocks();
  });

  it.each([["restore all my classes", "yes"], ["restaurează toate orele", "da"]])("works without AI: %s, then %s", async (request, answer) => {
    vi.stubEnv("GEMINI_API_KEY", "");
    const first = await ask(request);
    expect(first.done.choices).toHaveLength(2);
    expect(getDb().select().from(userOverrides).all()).toHaveLength(1);
    await ask(answer);
    expect(getDb().select().from(userOverrides).all()).toHaveLength(0);
  });

  it("asks again without AI when the yes comes too late", async () => {
    vi.stubEnv("GEMINI_API_KEY", "");
    await ask("restore all my classes");
    vi.setSystemTime(new Date("2026-11-23T08:16:00Z"));
    const late = await ask("yes");
    expect(late.text).toBe(messages.en.assistant.basic.restoreAll);
    expect(getDb().select().from(userOverrides).all()).toHaveLength(1);
    await ask("yes");
    expect(getDb().select().from(userOverrides).all()).toHaveLength(0);
  });
});
