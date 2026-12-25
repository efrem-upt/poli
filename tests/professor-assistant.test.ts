import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import {
  courses, entries, entryGroups, faculties, groups, personalEvents, semesters, specializations, userOverrides, users,
} from "@/db/schema";
import type { Locale } from "@/i18n/config";
import { messages } from "@/i18n/messages";
import { getUser, type User } from "@/lib/auth";
import { askLocal } from "@/lib/assistant/local";
import type { ToolContext } from "@/lib/assistant/tools";
import { eventsBetween } from "@/lib/schedule";
import { assignClass, changeSession, classesOf } from "@/lib/teaching";
import { POST as schedule } from "@/app/api/schedule/route";

vi.mock("@/lib/auth", { spy: true });
let apiLocale: Locale = "en";
vi.mock("@/i18n/server", () => ({ getT: () => messages[apiLocale], getLocale: () => apiLocale }));

// Friday of teaching week 8, 2026–2027.
const NOW = "2026-11-20T08:00:00Z";
const TUE = "2026-11-24";
const THU = "2026-11-26";

let professor: User;
let ana: User;
let groupId: number;
let labId: number;
let testingLabId: number;

beforeAll(() => {
  vi.stubEnv("DATABASE_PATH", ":memory:");
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterAll(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

beforeEach(() => {
  vi.setSystemTime(new Date(NOW));
  vi.stubGlobal("__uptDb", undefined);
  apiLocale = "en";
  const db = getDb();
  const semester = db.select().from(semesters).where(and(eq(semesters.academicYear, "2026-2027"), eq(semesters.number, 1))).get()!;
  db.update(semesters).set({ isCurrent: false }).run();
  db.update(semesters).set({ isCurrent: true }).where(eq(semesters.id, semester.id)).run();
  const faculty = db.insert(faculties).values({ slug: "ac", name: "Automation", shortName: "AC" }).returning().get();
  const spec = db.insert(specializations).values({ facultyId: faculty.id, degree: "bachelor", name: "Computers", slug: "computers" }).returning().get();
  groupId = db.insert(groups).values({ specializationId: spec.id, year: 1, name: "1.1" }).returning().get().id;
  const lab = (key: string, name: string, abbreviation: string, day: number) => {
    const course = db.insert(courses)
      .values({ key, semesterId: semester.id, facultyId: faculty.id, name, abbreviation, year: 1 })
      .returning().get();
    const row = db.insert(entries)
      .values({ key: `${key}-lab`, semesterId: semester.id, courseId: course.id, kind: "lab", day, startMin: 720, endMin: 840, room: "B1", rawText: key })
      .returning().get();
    db.insert(entryGroups).values({ entryId: row.id, groupId }).run();
    return row.id;
  };
  labId = lab("ac-programming", "Programming", "PC", 2);
  testingLabId = lab("ac-test-automation", "Test automation", "TA", 3);

  const account = (id: string, values: Partial<typeof users.$inferInsert> = {}) => db.insert(users)
    .values({ id, name: id, email: `${id}@example.org`, passwordHash: "x", feedToken: id, facultyId: faculty.id,
      specializationId: spec.id, year: 1, groupId, onboardedAt: "2026-09-01", ...values })
    .returning().get();
  professor = account("ada", { role: "professor", groupId: null, onboardedAt: null });
  ana = account("ana");
  vi.mocked(getUser).mockResolvedValue(ana);
});

const ask = (message: string, locale: Locale = "en") => {
  const ctx: ToolContext = { user: ana, location: null, changed: false, locale };
  return { reply: askLocal(message, ctx), ctx };
};
const personal = (title: string) => getDb().insert(personalEvents)
  .values({ userId: ana.id, title, date: TUE, startMin: 600, endMin: 660 }).run();
/** The professor moves the lab of one course from its usual day to Thursday. */
function professorMoves(course: string, date: string, studentIds: string[] | null = null, to: string | null = THU) {
  assignClass(professor.id, course, groupId, "lab");
  const id = classesOf(professor).find((c) => c.courseKey === course)!.id;
  changeSession(professor, id, { date, startMin: 720, studentIds, to: to ? { date: to, startMin: 960, endMin: 1080, room: "C3" } : null });
}

describe("moving an event that is called a test", () => {
  it.each([
    ["Blood test", "move my blood test to thursday"],
    ["Testul de sânge", "mută testul de sânge pe joi"],
    ["Testul de sânge", "muta testul de sange de pe marti pe joi"],
  ])("previews the move of the student's own “%s” (%s)", (title, message) => {
    personal(title);
    const { ctx } = ask(message);
    expect(ctx.preview).toMatchObject({ title, date: THU });
  });

  it("finds the student's own test when the article differs", () => {
    personal("Test de sânge");
    expect(ask("mută testul de sânge pe joi", "ro").ctx.preview).toMatchObject({ title: "Test de sânge" });
  });

  it("asks which event when the student's own test is further ahead than the search", () => {
    getDb().insert(personalEvents).values({ userId: ana.id, title: "Blood test", date: "2026-12-15", startMin: 600, endMin: 660 }).run();
    expect(ask("move my blood test to friday").reply).toBe(messages.en.assistant.basic.noMove);
  });

  it.each([["Ședință cămin", "mută ședința din cămin pe joi"], ["Meeting echipa", "muta meeting de echipa pe joi"]])(
    "finds %s when the request puts a small word inside the name", (title, request) => {
      personal(title);
      expect(ask(request, "ro").ctx.preview).toMatchObject({ title });
    });

  it("says the date is fixed when there is nothing of that name to move", () => {
    expect(ask("move my programming test to thursday").reply).toBe(messages.en.assistant.basic.fixedExam);
    expect(ask("mută testul pe joi").reply).toBe(messages.ro.assistant.basic.fixedExam);
  });

  it("keeps refusing to move an exam outright", () => {
    personal("Exam preparation");
    const { reply, ctx } = ask("move my exam preparation to thursday");
    expect(reply).toBe(messages.en.assistant.basic.fixedExam);
    expect(ctx.preview).toBeUndefined();
  });

  it("names the professor when what matches is a session they moved", () => {
    professorMoves("ac-test-automation", "2026-11-25");
    expect(ask("move my test automation lab from thursday to friday").reply).toBe(messages.en.assistant.professor.set("ada"));
  });
});

describe("the reply's language", () => {
  it("answers an English question about a partial exam in English", () => {
    expect(ask("When is my partial exam?").reply).toMatch(/^I couldn't find/);
    expect(ask("cand e partialul?").reply).toMatch(/^Nu am găsit/);
  });
});

describe("hiding a weekly class through the API", () => {
  const hide = (entryId: number) => schedule(new Request("http://localhost/api/schedule", {
    method: "POST", body: JSON.stringify({ action: "hide", entryId }),
  }));
  const hidden = () => getDb().select().from(userOverrides).where(eq(userOverrides.userId, ana.id)).all();
  const moved = () => eventsBetween(ana, THU, THU).filter((e) => e.setByProfessor);

  it.each(["en", "ro"] as const)("refuses while a session moved for the group is ahead (%s)", async (locale) => {
    apiLocale = locale;
    professorMoves("ac-programming", TUE);
    const res = await hide(labId);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: messages[locale].calendar.api.movedByProfessor("ada") });
    expect(hidden()).toEqual([]);
    expect(moved()).toHaveLength(1);
    // Another class is not held by it.
    expect((await hide(testingLabId)).status).toBe(200);
  });

  it("hides it once the moved session has passed", async () => {
    professorMoves("ac-programming", TUE);
    vi.setSystemTime(new Date("2026-11-27T08:00:00Z"));
    expect((await hide(labId)).status).toBe(200);
    expect(hidden()).toEqual([expect.objectContaining({ entryId: labId, hidden: true })]);
  });

  it("hides a class with a cancelled date", async () => {
    professorMoves("ac-programming", TUE, null, null);
    expect((await hide(labId)).status).toBe(200);
  });

  it("hides a class moved for this student alone, whose session stays", async () => {
    professorMoves("ac-programming", TUE, ["ana"]);
    expect((await hide(labId)).status).toBe(200);
    expect(moved()).toHaveLength(1);
  });
});
