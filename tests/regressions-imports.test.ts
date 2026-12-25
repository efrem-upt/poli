import fs from "node:fs";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import ExcelJS from "exceljs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import {
  attendance, entries, entryGroups, exams, faculties, googleEventLinks, occurrenceOverrides, personalEvents, scrapeRuns, semesters,
  sources, specializations, userCourses, userOverrides, users,
} from "@/db/schema";
import { importDiagnostic } from "@/i18n/messages/import-diagnostics";
import { markAttendance } from "@/lib/attendance";
import { eventsBetween } from "@/lib/schedule";
import { acAdapter } from "@/scraper/adapters/ac";
import { applyCatalog, Importer } from "@/scraper/apply";
import type { Catalog } from "@/scraper/catalog";
import { runScrape, shownRun } from "@/scraper/engine";
import { loadWorkbook } from "@/scraper/grid";
import { parseTimetable } from "@/scraper/timetable";
import type { DiscoveredSource, NormalizedEntry, NormalizedTimetable } from "@/scraper/types";

/** Students' data across timetable imports: a corrected, moved or partly unreadable publication. */

const MONDAY = "2026-10-05";

beforeEach(() => {
  vi.stubEnv("DATABASE_PATH", ":memory:");
  vi.stubGlobal("__uptDb", undefined);
  const db = getDb();
  db.update(semesters).set({ isCurrent: false }).run();
  db.update(semesters).set({ isCurrent: true }).where(and(eq(semesters.academicYear, "2026-2027"), eq(semesters.number, 1))).run();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const semester = () => getDb().select().from(semesters).where(eq(semesters.isCurrent, true)).get()!;

/* ───────────────────────────── Importer ───────────────────────────── */

/** A faculty with one imported document, and a way to publish other rows in it. */
function published(rows: Array<Partial<NormalizedEntry>>, groupNames = ["1.1", "1.2", "1.3"]) {
  const db = getDb();
  const faculty = db.insert(faculties).values({ slug: "test", name: "Test" }).returning().get();
  const source = db.insert(sources).values({ facultyId: faculty.id, url: "https://f.upt.ro/orar.xlsx", label: "Orar",
    kind: "timetable", format: "xlsx" }).returning().get();
  const spec = { name: "Calculatoare", degree: "bachelor" as const };
  const table = (list: Array<Partial<NormalizedEntry>>, names = groupNames): NormalizedTimetable => ({
    groups: names.map((name) => ({ spec, year: 2, series: "", name })),
    warnings: [],
    entries: list.map((row) => ({ sheet: "An 2", day: 1, startMin: 480, endMin: 600, kind: "lab", courseName: "Programare",
      courseAbbr: "P", room: "A101", teacher: null, weeks: "all", rawText: "P", isSlotOption: false, groups: [0], ...row })),
  });
  const publish = (list: Array<Partial<NormalizedEntry>>, names = groupNames) =>
    new Importer(db, faculty.id, semester().id).importTimetable(source.id, [table(list, names)]);
  publish(rows);
  return { faculty, source, publish };
}

/** A student of one of the imported groups. */
function student(group: string, id = group) {
  const db = getDb();
  const spec = db.select().from(specializations).get()!;
  const row = db.all<{ id: number }>(`SELECT id FROM groups WHERE name = '${group}'`)[0];
  return db.insert(users).values({ id, name: id, email: `${id}@example.org`, passwordHash: "", feedToken: id,
    facultyId: spec.facultyId, specializationId: spec.id, year: 2, groupId: row.id, onboardedAt: "2026-09-01" }).returning().get();
}

const entryAt = (room: string) => getDb().select().from(entries).where(eq(entries.room, room)).get()!;
const note = (userId: string, entryId: number, text: string) =>
  getDb().insert(userOverrides).values({ userId, entryId, note: text }).run();
/** Each note a student wrote, with the room of the class it is on now. */
const notes = () => getDb().select({ note: userOverrides.note, room: entries.room, entry: entries.id }).from(userOverrides)
  .innerJoin(entries, eq(entries.id, userOverrides.entryId)).orderBy(userOverrides.note).all();
const groupsOf = (entryId: number) => getDb().all<{ name: string }>(
  `SELECT g.name FROM entry_groups eg JOIN groups g ON g.id = eg.group_id WHERE eg.entry_id = ${entryId} ORDER BY g.name`).map((g) => g.name);

describe("a corrected row of the same document", () => {
  const lecture = { kind: "course" as const, groups: [0, 1], room: "A101" };
  const slots = [{ room: "B1", day: 2, isSlotOption: true }, { room: "B2", day: 2, isSlotOption: true }];

  it("keeps marks, the chosen slot and calendar links when the room changes", () => {
    const { publish } = published([lecture, ...slots]);
    const ana = student("1.1", "ana");
    const before = { lecture: entryAt("A101"), slot: entryAt("B1") };
    const db = getDb();
    db.insert(userCourses).values({ userId: ana.id, courseId: before.slot.courseId, slotEntryId: before.slot.id }).run();
    note(ana.id, before.lecture.id, "bring laptop");
    db.insert(occurrenceOverrides).values({ userId: ana.id, entryId: before.lecture.id, date: "2026-10-12",
      newDate: "2026-10-14", startMin: 600, endMin: 720 }).run();
    db.insert(googleEventLinks).values({ userId: ana.id, uid: `entry-${before.slot.id}`, googleId: "g1", base: {} as never }).run();
    const marked = eventsBetween(ana, MONDAY, "2026-10-06");
    expect(marked).toHaveLength(2);
    for (const event of marked) expect(markAttendance(ana, { eventId: event.id, date: event.date, status: "attended" }, "2026-10-20").ok).toBe(true);

    publish([{ ...lecture, room: "A205" }, { ...slots[0], room: "B9" }, slots[1]]);

    expect(entryAt("A205").id).toBe(before.lecture.id);
    expect(entryAt("B9").id).toBe(before.slot.id);
    expect(db.select().from(userCourses).get()!.slotEntryId).toBe(before.slot.id);
    expect(db.select().from(occurrenceOverrides).all()).toHaveLength(1);
    expect(db.select().from(googleEventLinks).get()!.uid).toBe(`entry-${before.slot.id}`);
    expect(eventsBetween(ana, MONDAY, "2026-10-06").map((e) => [e.room, e.attendance])).toEqual([["A205", "attended"], ["B9", "attended"]]);
    expect(db.select().from(attendance).all()).toHaveLength(2);
  });

  it("does not guess which of two parallel rooms became which", () => {
    const { publish } = published(slots);
    const ana = student("1.1", "ana");
    note(ana.id, entryAt("B1").id, "mine");
    publish([{ ...slots[0], room: "C1" }, { ...slots[1], room: "C2" }]);
    expect(notes()).toEqual([]);
  });

  it("keeps a hidden lecture and notes when a group joins or leaves it", () => {
    const { publish } = published([lecture]);
    const ana = student("1.1", "ana");
    const before = entryAt("A101").id;
    note(ana.id, before, "mine");
    publish([{ ...lecture, groups: [0, 1, 2] }]);
    expect(notes()).toEqual([{ note: "mine", room: "A101", entry: before }]);
    expect(groupsOf(before)).toEqual(["1.1", "1.2", "1.3"]);
    publish([{ ...lecture, groups: [0] }]);
    expect(notes()).toEqual([{ note: "mine", room: "A101", entry: before }]);
  });

  it("keeps rows that differ only by group apart", () => {
    const rows = [{ groups: [0] }, { groups: [1] }];
    const { publish } = published(rows);
    const [first, second] = getDb().select().from(entries).all();
    note(student("1.1", "ana").id, first.id, "first");
    note(student("1.2", "bogdan").id, second.id, "second");
    publish([rows[0], { groups: [1, 2] }]);
    expect(notes()).toEqual([{ note: "first", room: "A101", entry: first.id }, { note: "second", room: "A101", entry: second.id }]);
    expect(groupsOf(second.id)).toEqual(["1.2", "1.3"]);
  });

  it("moves both rows' notes onto the row they merge into", () => {
    const { publish } = published([{ groups: [0] }, { groups: [1] }]);
    const [first, second] = getDb().select().from(entries).all();
    note(student("1.1", "ana").id, first.id, "first");
    note(student("1.2", "bogdan").id, second.id, "second");
    publish([{ groups: [0, 1] }]);
    const all = getDb().select().from(entries).all();
    expect(all).toHaveLength(1);
    expect(notes().map((n) => [n.note, n.entry])).toEqual([["first", all[0].id], ["second", all[0].id]]);
  });

  it("follows a relabelled group and a corrected week pattern, but not a meeting to another date", () => {
    const { publish } = published([{ groups: [0], weeks: "odd" }, { groups: [0], weeks: "2026-10-05", day: 3 }], ["1"]);
    const ana = student("1", "ana");
    const [weekly, dated] = getDb().select().from(entries).all();
    note(ana.id, weekly.id, "weekly");
    note(ana.id, dated.id, "dated");
    publish([{ groups: [0], weeks: "even" }, { groups: [0], weeks: "2026-10-12", day: 3 }], ["1"]);
    expect(notes().map((n) => [n.note, n.entry])).toEqual([["weekly", weekly.id]]);
    publish([{ groups: [0], weeks: "even" }], ["1.1"]);
    expect(notes().map((n) => [n.note, n.entry])).toEqual([["weekly", weekly.id]]);
  });

  it("keeps notes and marks when the same printed cell is read under another course name", () => {
    const clipped = { courseName: "Fiz", courseAbbr: "Fiz", kind: "course" as const, rawText: "Fiz(c) A. Palcu, A101" };
    const { publish } = published([clipped]);
    const ana = student("1.1", "ana");
    const before = entryAt("A101").id;
    note(ana.id, before, "mine");
    const [event] = eventsBetween(ana, MONDAY, MONDAY);
    expect(markAttendance(ana, { eventId: event.id, date: event.date, status: "attended" }, "2026-10-20").ok).toBe(true);

    publish([{ ...clipped, courseName: "Fizică" }]);
    expect(notes()).toEqual([{ note: "mine", room: "A101", entry: before }]);
    expect(eventsBetween(ana, MONDAY, MONDAY).map((e) => [e.title, e.attendance])).toEqual([["Fizică", "attended"]]);

    // Another cell in the same place is another class.
    publish([{ ...clipped, courseName: "Chimie", rawText: "Chimie(c) N. Pop, A101" }]);
    expect(notes()).toEqual([]);
  });

  it("does not carry last semester's notes to the next one's class of the same cell", () => {
    const row = { courseName: "Fiz", rawText: "Fiz A101" };
    const { publish } = published([row]);
    note(student("1.1", "ana").id, entryAt("A101").id, "autumn");
    const db = getDb();
    db.update(semesters).set({ isCurrent: false }).run();
    db.update(semesters).set({ isCurrent: true }).where(and(eq(semesters.academicYear, "2026-2027"), eq(semesters.number, 2))).run();
    publish([{ ...row, courseName: "Fizică" }]);
    expect(notes()).toEqual([]);
  });

  it("keeps an exam's marks and study blocks when its room changes", () => {
    const { faculty, source } = published([]);
    const db = getDb();
    const exam = { date: "2027-01-28", startMin: 600, endMin: 720, room: "A101", courseName: "P", courseAbbr: "P", teacher: null,
      audience: "C 2", year: 2, specs: [], rawText: "P C 2" };
    const publish = (room: string) => new Importer(db, faculty.id, semester().id).importExams(source.id, "Iarnă", [{ ...exam, room }]);
    publish("A101");
    const before = db.select().from(exams).get()!;
    db.insert(users).values({ id: "ana", name: "Ana", email: "a@example.org", passwordHash: "", feedToken: "ana" }).run();
    db.insert(personalEvents).values({ userId: "ana", title: "Study", date: "2027-01-27", startMin: 600, endMin: 660, plan: `study:${before.key}` }).run();
    db.insert(attendance).values({ userId: "ana", seriesKey: `x:${before.key}`, courseKey: `x:${before.key}`, date: exam.date,
      status: "attended", title: "P", kind: "exam", startMin: 600, endMin: 720 }).run();
    publish("B202");
    const after = db.select().from(exams).get()!;
    expect(after).toMatchObject({ id: before.id, room: "B202" });
    expect(db.select().from(personalEvents).get()!.plan).toBe(`study:${after.key}`);
    expect(db.select().from(attendance).get()).toMatchObject({ seriesKey: `x:${after.key}`, courseKey: `x:${after.key}` });
  });

  it("leaves a re-import of the real AC workbook unchanged, and carries every class to a new URL", async () => {
    const db = getDb();
    const faculty = db.insert(faculties).values({ slug: acAdapter.slug, name: "AC", shortName: "AC" }).returning().get();
    const publication: DiscoveredSource = { url: "https://ac.upt.ro/a.xlsx", label: "CTI", context: "", kind: "timetable",
      format: "xlsx", academicYear: "2026-2027", semester: 1 };
    const grids = await loadWorkbook(fs.readFileSync(path.join(__dirname, "fixtures", "ac-cti-2026-27-sem1.xlsx")));
    const tables = grids.flatMap((grid) => acAdapter.normalize!(parseTimetable(grid), publication, grid) ?? [])
      .filter((table) => table.entries.length);
    const source = (url: string) => db.insert(sources).values({ facultyId: faculty.id, url, label: "CTI", kind: "timetable",
      format: "xlsx", academicYear: "2026-2027", semester: 1 }).returning().get().id;
    const importer = () => new Importer(db, faculty.id, semester().id);
    const snapshot = () => ({
      entries: db.select().from(entries).orderBy(entries.id).all(),
      groups: db.select().from(entryGroups).orderBy(entryGroups.entryId, entryGroups.groupId).all(),
    });

    const first = source(publication.url);
    importer().importTimetable(first, tables);
    const imported = snapshot();
    expect(imported.entries.length).toBeGreaterThan(100);
    importer().importTimetable(first, tables);
    expect(snapshot()).toEqual(imported);

    // One note on every class: after a move to a new URL each is on the same class as before.
    db.insert(users).values({ id: "ana", name: "Ana", email: "a@example.org", passwordHash: "", feedToken: "ana" }).run();
    for (const e of imported.entries) note("ana", e.id, `${e.id}`);
    const identity = (e: typeof entries.$inferSelect) => JSON.stringify([e.courseId, e.kind, e.day, e.startMin, e.endMin, e.weeks, e.room,
      db.select().from(entryGroups).where(eq(entryGroups.entryId, e.id)).all().map((g) => g.groupId).sort()]);
    const was = new Map(imported.entries.map((e) => [`${e.id}`, identity(e)]));
    const second = source("https://ac.upt.ro/b.xlsx");
    importer().importTimetable(second, tables);
    importer().retire("timetable", semester(), ["https://ac.upt.ro/b.xlsx"], [second], true);
    const after = db.select({ note: userOverrides.note, entry: entries }).from(userOverrides)
      .innerJoin(entries, eq(entries.id, userOverrides.entryId)).all();
    expect(after).toHaveLength(imported.entries.length);
    expect(after.filter((row) => identity(row.entry) !== was.get(row.note!))).toEqual([]);
    expect(db.select().from(sources).all().map((s) => s.id)).toEqual([second]);
  });
});

/* ───────────────────────────── Whole runs ───────────────────────────── */

const site = new Map<string, string | Buffer>();
function serve() {
  site.clear();
  vi.stubGlobal("fetch", async (url: string) => {
    const body = site.get(String(url));
    return body === undefined ? new Response("", { status: 404 }) : new Response(new Uint8Array(Buffer.from(body)));
  });
}

interface Sheet { name: string; year?: string; course?: string; room?: string; hours?: string[] }

/** A workbook in the grid layout the generic parser reads; a sheet without a course is blank. */
async function workbook(...sheets: Sheet[]) {
  const book = new ExcelJS.Workbook();
  for (const s of sheets) {
    const sheet = book.addWorksheet(s.name);
    if (!s.course) continue;
    sheet.getCell("C1").value = `ANUL ${s.year ?? "I"} - SEM. I 2026/2027`;
    sheet.getCell("C2").value = "CALCULATOARE (C)";
    sheet.getCell("C3").value = "1.1";
    (s.hours ?? ["08-09", "09-10", "10-11", "11-12"]).forEach((hour, i) => (sheet.getCell(`B${4 + i}`).value = hour));
    sheet.getCell("C4").value = `${s.course} (c) A. Pop sala ${s.room ?? "A101"}`;
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}

const PAGE = "https://f.upt.ro/orar/";
const FILE = (name: string) => `https://f.upt.ro/${name}.xlsx`;
function page(...links: string[]) {
  site.set(PAGE, `<main><h2>Semestrul I, an universitar 2026-2027</h2>${links.map((url) =>
    `<a href="${url.startsWith("http") ? url : FILE(url)}">Orar</a>`).join(" ")}</main>`);
}

function genericFaculty() {
  serve();
  return getDb().insert(faculties).values({ slug: "generic", name: "Generic", shortName: "GEN", scheduleUrl: PAGE }).returning().get();
}

const scrape = (facultyId: number, what: { timetables?: boolean; exams?: boolean } = { timetables: true }) =>
  runScrape({ catalog: false, timetables: false, exams: false, ...what, facultyIds: [facultyId] });

const held = () => getDb().select({ room: entries.room }).from(entries).all().map((e) => e.room).sort();

/** A student of a year's imported group 1.1, who noted and attended the class in `room`. */
function attending(room: string) {
  const db = getDb();
  const entry = entryAt(room);
  const groupId = db.select().from(entryGroups).where(eq(entryGroups.entryId, entry.id)).get()!.groupId;
  const spec = db.select().from(specializations).get()!;
  const year = db.all<{ year: number }>(`SELECT year FROM groups WHERE id = ${groupId}`)[0].year;
  const user = db.insert(users).values({ id: room, name: room, email: `${room}@example.org`, passwordHash: "", feedToken: room,
    facultyId: spec.facultyId, specializationId: spec.id, year, groupId, onboardedAt: "2026-09-01" }).returning().get();
  note(user.id, entry.id, room);
  const event = eventsBetween(user, MONDAY, MONDAY)[0];
  markAttendance(user, { eventId: event.id, date: event.date, status: "attended" }, "2026-10-20");
  return user;
}

const seen = (user: ReturnType<typeof attending>) => eventsBetween(user, MONDAY, MONDAY).map((e) => [e.room, e.attendance]);

describe("a timetable published again", () => {
  it("under a new URL carries notes and marks to the new document", async () => {
    const faculty = genericFaculty();
    page("v1");
    site.set(FILE("v1"), await workbook({ name: "An 1", course: "Matematica" }));
    expect((await scrape(faculty.id)).status).toBe("success");
    const ana = attending("A101");

    page("v2");
    site.set(FILE("v2"), await workbook({ name: "An 1", course: "Matematica" }));
    expect((await scrape(faculty.id)).status).toBe("success");

    expect(getDb().select().from(sources).all().map((s) => s.url)).toEqual([FILE("v2")]);
    expect(notes()).toMatchObject([{ note: "A101", room: "A101" }]);
    expect(seen(ana)).toEqual([["A101", "attended"]]);
    expect(getDb().select().from(attendance).all()).toHaveLength(1);
  });

  it("keeps the classes of a tab that stops parsing, and says so", async () => {
    const faculty = genericFaculty();
    page("v1");
    const first = { name: "An 1", course: "Matematica" };
    const second = { name: "An 2", year: "II", course: "Fizica", room: "B201" };
    site.set(FILE("v1"), await workbook(first, second));
    await scrape(faculty.id);
    attending("B201");

    site.set(FILE("v1"), await workbook({ ...first, room: "A105" }, { ...second, hours: ["ora 8", "ora 9", "ora 10", "ora 11"] }));
    expect((await scrape(faculty.id)).status).toBe("partial");

    expect(held()).toEqual(["A105", "B201"]);
    expect(notes()).toMatchObject([{ note: "B201" }]);
    const source = getDb().select().from(sources).get()!;
    expect(source).toMatchObject({ status: "partial", itemCount: 2 });
    expect(source.message).toContain("Earlier activities kept for groups that could not be read: 1.");
    expect(importDiagnostic(source.message, "ro")).toContain("Activități anterioare păstrate pentru grupele care nu au putut fi citite: 1");
  });

  it("with a blank tab replaces the old document", async () => {
    const faculty = genericFaculty();
    page("v1");
    site.set(FILE("v1"), await workbook({ name: "An 1", course: "Matematica" }));
    await scrape(faculty.id);
    page("v2");
    site.set(FILE("v2"), await workbook({ name: "An 1", course: "Matematica", room: "A105" }, { name: "Sheet2" }));
    expect((await scrape(faculty.id)).status).toBe("success");
    expect(held()).toEqual(["A105"]);
  });

  it("does not take a tab holding only a picture for a blank one", async () => {
    const faculty = genericFaculty();
    page("v1");
    site.set(FILE("v1"), await workbook({ name: "An 1", course: "Matematica" }, { name: "An 2", year: "II", course: "Fizica", room: "B201" }));
    await scrape(faculty.id);

    // The second year's timetable is now a pasted scan.
    const book = new ExcelJS.Workbook();
    await book.xlsx.load((await workbook({ name: "An 1", course: "Matematica", room: "A105" }, { name: "An 2" })) as never);
    const scan = book.addImage({ base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==", extension: "png" });
    book.getWorksheet("An 2")!.addImage(scan, "A1:D10");
    page("v2");
    site.set(FILE("v2"), Buffer.from(await book.xlsx.writeBuffer()));
    expect((await scrape(faculty.id)).status).toBe("partial");
    expect(held()).toEqual(["A105", "B201"]);
  });

  it("keeps the classes of a published Google Sheets tab that returns no table, and says so", async () => {
    const faculty = genericFaculty();
    const base = "https://docs.google.com/spreadsheets/d/e/orar";
    page(`${base}/pubhtml`);
    site.set(`${base}/pubhtml`, `<a href="?gid=1">An 1</a> <a href="?gid=2">An 2</a>`);
    const tab = (gid: number, body: string) => site.set(`${base}/pubhtml/sheet?headers=false&gid=${gid}`, body);
    const table = (rows: string[][]) =>
      `<table>${rows.map((cells) => `<tr>${cells.map((text) => `<td>${text}</td>`).join("")}</tr>`).join("")}</table>`;
    const timetable = (year: string, course: string, room: string) => table([
      ["", "", `ANUL ${year} - SEM. I 2026/2027`], ["", "", "CALCULATOARE (C)"], ["", "", "1.1"],
      ["", "08-09", `${course} (c) A. Pop sala ${room}`], ["", "09-10", ""], ["", "10-11", ""], ["", "11-12", ""],
    ]);
    tab(1, timetable("I", "Matematica", "A101"));
    tab(2, timetable("II", "Fizica", "B201"));
    expect((await scrape(faculty.id)).status).toBe("success");
    attending("B201");

    // The second year's tab answers with a notice and no table.
    tab(1, timetable("I", "Matematica", "A105"));
    tab(2, "<html><body>Sorry, the file cannot be opened at this time.</body></html>");
    expect((await scrape(faculty.id)).status).toBe("partial");
    expect(held()).toEqual(["A105", "B201"]);
    expect(notes()).toMatchObject([{ note: "B201" }]);
    const source = getDb().select().from(sources).get()!;
    expect(source).toMatchObject({ status: "partial", itemCount: 2 });
    expect(source.message).toContain('Sheet "gid 2" returned no table.');
    expect(importDiagnostic(source.message, "ro")).toContain("Foaia „gid 2” nu a returnat niciun tabel.");

    // A tab that is merely blank publishes nothing, as before.
    tab(2, table([["", ""]]));
    expect((await scrape(faculty.id)).status).toBe("success");
    expect(held()).toEqual(["A105"]);
  });

  it("beside a document that cannot be imported replaces only what it publishes again", async () => {
    const faculty = genericFaculty();
    page("v1", "labs");
    site.set(FILE("v1"), await workbook({ name: "An 1", course: "Matematica" }));
    site.set(FILE("labs"), await workbook({ name: "An 1", course: "Chimie", room: "C301" }));
    await scrape(faculty.id);
    const ana = attending("A101");

    // The second document's replacement is broken: its classes stay.
    page("v2", "labs2");
    site.set(FILE("v2"), await workbook({ name: "An 1", course: "Matematica", room: "A105" }));
    expect((await scrape(faculty.id)).status).toBe("partial");

    expect(held()).toEqual(["A105", "C301"]);
    expect(notes()).toMatchObject([{ note: "A101", room: "A105" }]);
    expect(seen(ana).filter(([, mark]) => mark)).toEqual([["A105", "attended"]]);
    expect(getDb().select().from(sources).all().map((s) => s.url).sort()).toEqual([FILE("labs"), FILE("labs2"), FILE("v2")].sort());
  });
});

describe("an empty answer", () => {
  it("keeps the exams of a workbook that no longer reads, here or at a new URL", async () => {
    serve();
    const faculty = getDb().insert(faculties).values({ slug: acAdapter.slug, name: "AC", shortName: "AC" }).returning().get();
    const link = (url: string) => site.set("https://ac.upt.ro/examene/", `<main><a href="${url}">Sesiunea de iarnă</a></main>`);
    const real = fs.readFileSync(path.join(__dirname, "fixtures", "ac-exams-summer-2026.xlsx"));
    link("https://ac.upt.ro/iarna.xlsx");
    site.set("https://ac.upt.ro/iarna.xlsx", real);
    expect((await scrape(faculty.id, { exams: true })).status).toBe("success");
    const db = getDb();
    const count = db.select().from(exams).all().length;
    expect(count).toBeGreaterThan(60);
    const before = db.select().from(exams).orderBy(exams.id).get()!;
    db.insert(users).values({ id: "ana", name: "Ana", email: "a@example.org", passwordHash: "", feedToken: "ana" }).run();
    db.insert(personalEvents).values({ userId: "ana", title: "Study", date: "2026-06-01", startMin: 600, endMin: 660, plan: `study:${before.key}` }).run();

    const unreadable = await workbook({ name: "Sheet1", course: "Nothing to book" });
    for (const url of ["https://ac.upt.ro/iarna.xlsx", "https://ac.upt.ro/iarna-v2.xlsx"]) {
      link(url);
      site.set(url, unreadable);
      expect((await scrape(faculty.id, { exams: true })).status).not.toBe("success");
      expect(db.select().from(exams).all()).toHaveLength(count);
    }

    // The same bookings at a third URL replace them, and the study blocks follow.
    link("https://ac.upt.ro/iarna-v3.xlsx");
    site.set("https://ac.upt.ro/iarna-v3.xlsx", real);
    expect((await scrape(faculty.id, { exams: true })).status).toBe("success");
    expect(db.select().from(exams).all()).toHaveLength(count);
    expect(db.select().from(sources).all()).toHaveLength(1);
    const plan = db.select().from(personalEvents).get()!.plan!;
    expect(plan).not.toBe(`study:${before.key}`);
    expect(db.select().from(exams).where(eq(exams.key, plan.slice("study:".length))).get())
      .toMatchObject({ date: before.date, startMin: before.startMin, courseAbbr: before.courseAbbr, room: before.room });
  });

  it("keeps distance-learning classes and exams when the calendar comes back empty", async () => {
    serve();
    const faculty = getDb().insert(faculties).values({ slug: "fsc-test", name: "Comunicare", shortName: "FSC" }).returning().get();
    const meeting = (eventname: string, date: string) => ({ shortname: "S1-ID-CRP1-SOC", fullname: "Sociologie", eventname, date, description: "Sala A105" });
    const calendar = (months: Record<string, unknown[]>) => {
      for (const month of ["2026-9", "2026-10", "2026-11", "2026-12", "2027-1", "2027-2"]) {
        site.set(`https://cv.upt.ro/local/calext/index2.php?luna=${month}`, `(${JSON.stringify({ ...(months[month] ?? []) })})`);
      }
    };
    const both = { timetables: true, exams: true };
    calendar({ "2026-11": [meeting("Curs_SOC", "2026-11-14 10:00:00")], "2027-1": [meeting("ED_SOC_P1", "2027-01-30 10:00:00")] });
    await scrape(faculty.id, both);
    expect([held(), getDb().select().from(exams).all().length]).toEqual([["A105"], 1]);

    calendar({});
    await scrape(faculty.id, both);
    expect([held(), getDb().select().from(exams).all().length]).toEqual([["A105"], 1]);
    for (const source of getDb().select().from(sources).all()) {
      expect(source).toMatchObject({ status: "failed", itemCount: 1 });
      expect(importDiagnostic(source.message, "ro")).toContain("Calendarul Campus Virtual nu a afișat");
    }
  });
});

describe("the catalogue and the run log", () => {
  it("keeps a faculty's details when a page of upt.ro cannot be read", () => {
    const stored = { slug: "etc", name: "Electronică", shortName: "ETcTI", website: "https://etc.upt.ro",
      scheduleUrl: "https://etc.upt.ro/orar", address: "Bd. Pârvan 2", lat: 45.7, lng: 21.2 };
    const read = (values: Partial<Record<keyof typeof stored, string | number | null>>) =>
      applyCatalog(getDb(), { faculties: [{ ...stored, ...values, specializations: [] } as Catalog["faculties"][number]], warnings: [] });
    read({});
    read({ name: "Electronică nouă", shortName: null, website: null, scheduleUrl: null, address: null, lat: null, lng: null });
    expect(getDb().select().from(faculties).get()).toMatchObject({ ...stored, name: "Electronică nouă" });
  });

  it("stamps log lines with the clock of Timișoara", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-25T21:24:34Z"));
    const { runId } = await runScrape({ catalog: false, timetables: false, exams: false });
    expect(getDb().select().from(scrapeRuns).where(eq(scrapeRuns.id, runId)).get()!.log).toMatch(/^\[23:24:34\] Finished/);
  });

  it("shows a run cut off by a restart as failed, but not one still executing", async () => {
    const row = { id: 999, status: "running", startedAt: new Date(Date.now() - 3_600_000).toISOString(), log: "[10:00:00] Reading" };
    expect(shownRun(row).status).toBe("failed");
    expect(importDiagnostic(shownRun(row).log, "ro")).toContain("Rularea a fost întreruptă");
    expect(shownRun({ ...row, startedAt: new Date().toISOString() }).status).toBe("running");
    expect(shownRun({ ...row, status: "success" }).status).toBe("success");

    const faculty = genericFaculty();
    vi.useFakeTimers({ toFake: ["Date"] });
    let during: string | undefined;
    vi.stubGlobal("fetch", async () => {
      vi.advanceTimersByTime(3_600_000);
      during = shownRun(getDb().select().from(scrapeRuns).get()!).status;
      return new Response("", { status: 404 });
    });
    await scrape(faculty.id);
    expect(during).toBe("running");
  });
});
