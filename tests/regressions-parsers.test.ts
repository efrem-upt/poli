import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { acAdapter } from "@/scraper/adapters/ac";
import { etcAdapter, fscAdapter } from "@/scraper/adapters/others";
import { classifyLink, safeDecode } from "@/scraper/discover";
import { loadHtmlTables, loadWorkbook } from "@/scraper/grid";
import { civilActivities, civilCell, civilDiagonal, electricalActivities, electricalCell } from "@/scraper/printed";
import { parseTimetable } from "@/scraper/timetable";
import type { DiscoveredSource } from "@/scraper/types";

const fixture = (name: string) => fs.readFileSync(path.join(__dirname, "fixtures", name));
const hm = (h: number, m = 0) => h * 60 + m;
const source = (over: Partial<DiscoveredSource>) => ({ url: "https://example.org/x", label: "x", context: "", kind: "timetable",
  format: "xlsx", academicYear: "2026-2027", semester: 1, ...over }) as DiscoveredSource;

describe("AC exam audiences", () => {
  it("maps every booking of the session workbook to a programme, Informatics and \"TI an 3\" included", async () => {
    const exams = acAdapter.parseExams!(await loadWorkbook(fixture("ac-exams-summer-2026.xlsx")), source({ kind: "exams" }));
    expect(exams.filter((e) => !e.specs.length)).toEqual([]);
    const codes = (audience: RegExp) => [...new Set(exams.filter((e) => audience.test(e.audience)).flatMap((e) => e.specs.map((s) => s.code)))].sort();
    expect(codes(/^INFO /)).toEqual(["INFO"]);
    expect(codes(/^TI an 3/)).toEqual(["CTI", "TI"]);
  });
});

describe("Civil Engineering cells", () => {
  it("splits a shared language cell into the two classes, and nothing else at a slash", () => {
    expect(civilActivities("Limba engleză M.Miuțescu A309 / Limba Franceză\nM.Popescu A310").map(civilCell)).toMatchObject([
      { name: "Limba engleză M.Miuțescu", room: "A309" },
      { name: "Limba Franceză M.Popescu", room: "A310" },
    ]);
    expect(civilActivities("CĂI DE COMUNICAŢIE Prof.Belc/Conf.Florut")).toHaveLength(1);
    expect(civilActivities("Limba engleză P.Grigoraș A309")).toEqual(["Limba engleză P.Grigoraș A309"]);
  });

  it("reads a diagonal cell as one class or as two that take turns", () => {
    expect(civilDiagonal("Hidr. L Geol.LG", ["Hidr. L", "Geol.LG", ""])).toEqual(["Hidr. L", "Geol.LG"]);
    expect(civilDiagonal("Matem.as.de calc. A326", [])).toEqual(["Matem.as.de calc. A326"]);
    // The same lab on both sides, for the two semigroups, is one class in the room written below.
    expect(civilDiagonal("Chimie\nChimie\nLab.CHIMIE ET.1", ["Chimie", "Chimie", "Lab.CHIMIE ET.1"]).map(civilCell))
      .toMatchObject([{ name: "Chimie", kind: "lab", room: "Lab.CHIMIE ET.1" }]);
    // A side that only names the room is not a class of its own.
    expect(civilDiagonal("Matem.\nLab Mate.", ["Matem.", "Lab Mate.", ""]).map(civilCell)).toMatchObject([{ name: "Matem.", room: "Lab Mate." }]);
    expect(civilCell("Matem. Lab Mate.")).toMatchObject({ name: "Matem.", room: "Lab Mate." });
    expect(civilDiagonal("Sport\nA325", ["Sport", "A325", ""])).toEqual(["Sport\nA325"]);
  });

  it("keeps the hours a cell states out of the course name, and uses them", () => {
    expect(civilCell("Rezistenţa Materialelor 8-11\nA308 Funariu"))
      .toMatchObject({ name: "Rezistenţa Materialelor", room: "A308", teacher: "Funariu", time: { startMin: hm(8), endMin: hm(11) } });
    expect(civilCell("TUTORIERE 14-15 A211")).toMatchObject({ name: "TUTORIERE", room: "A211", time: { startMin: hm(14), endMin: hm(15) } });
    expect(civilCell("Matematică 1-2")).toMatchObject({ name: "Matematică 1-2" });
  });
});

describe("Electrical Engineering cells", () => {
  it("splits two seminars written one under the other, each with its room", () => {
    const parts = electricalActivities("A 216 Lb.Engleză (S) Patricia GRIGORAȘ\nC 002 Lb.Franceză (S) Mihaela POPESCU");
    expect(parts.map(electricalCell)).toMatchObject([
      { name: "Lb.Engleză", kind: "seminar", room: "A 216", teacher: "Patricia GRIGORAȘ" },
      { name: "Lb.Franceză", kind: "seminar", room: "C 002", teacher: "Mihaela POPESCU" },
    ]);
    expect(electricalActivities("A 101, Analiză Matematică (AM),\nProf.dr.mat. Cristian LĂZUREANU, (C)")).toHaveLength(1);
    expect(electricalActivities("A 215 Limba\nEngleză (S)")).toHaveLength(1);
  });

  it("reads the kind written before the course", () => {
    expect(electricalCell("A 216 (S) Fizică\nsăpt. impare")).toMatchObject({ name: "Fizică", kind: "seminar", room: "A 216", teacher: null, weeks: "odd" });
    expect(electricalCell("A 216 (S) Fizică, Prof.dr.fiz. Nicolina POP")).toMatchObject({ name: "Fizică", teacher: "Prof.dr.fiz. Nicolina POP" });
    expect(electricalCell("A 216 (S) AM Drd. J CHO")).toMatchObject({ name: "AM", teacher: "Drd. J CHO" });
    expect(electricalCell("(L) Fizică C303")).toMatchObject({ name: "Fizică", kind: "lab", room: "C303" });
  });
});

describe("FSC projects that follow one another", () => {
  it("imports the two projects of a \"Posibil … + …\" cell under their own names", async () => {
    const grids = await loadWorkbook(fixture("fsc-crp-2026-27-sem1.xlsx"));
    const table = fscAdapter.parseGrid!(grids.find((g) => g.name === "CRP ANUL III")!,
      source({ url: "https://sc.upt.ro/ORAR_CRP_sem1.xlsx", label: "Comunicare și relații publice" }))!;
    expect(table.entries.filter((e) => e.kind === "project")).toMatchObject([
      { courseName: "Comunicare internă", teacher: "Palea", weeks: "9-11", day: 5, startMin: hm(12) },
      { courseName: "Campanii de PR", teacher: "Dragomir", weeks: "12-14", day: 5, startMin: hm(12) },
    ]);
  });
});

describe("clipped course names", () => {
  it("files the \"Fiz\" lectures with the labs and seminars, however those spell Fizica", () => {
    const [grid] = loadHtmlTables(fixture("etc-an1-2026-27-sem1.html").toString("utf8"));
    const table = etcAdapter.normalize!(parseTimetable(grid), source({ label: "Licență an I" }), grid)!;
    const physics = table.entries.filter((e) => /^Fiz/.test(e.courseName));
    expect(new Set(physics.map((e) => e.courseName.normalize("NFD").replace(/\p{M}/gu, "")))).toEqual(new Set(["Fizica"]));
    expect(physics.filter((e) => e.kind === "course")).toHaveLength(2);
  });
});

describe("links with a file name that is not UTF-8", () => {
  it("decodes what it can and never throws", () => {
    expect(safeDecode("burs%E3%20sem%201.pdf")).toBe("burs%E3 sem 1.pdf");
    expect(safeDecode("s%C4%83li.pdf")).toBe("săli.pdf");
    const url = "https://example.org/Regulament%20burs%E3.pdf";
    expect(() => classifyLink({ url, label: "", context: "" }, "timetable")).not.toThrow();
    expect(classifyLink({ url, label: "", context: "" }, "timetable")?.label).toBe("Regulament burs%E3.pdf");
    expect(() => fscAdapter.classify!({ url, label: "Regulament", context: "" }, source({ url }), { academicYear: "2026-2027", number: 1 }, "timetable")).not.toThrow();
  });
});
