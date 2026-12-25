// The keyword assistant, which answers when no AI engine is configured. One block per audit finding.
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import { courses, entries, entryGroups, exams, examSpecializations, faculties, groups, personalEvents, semesters, specializations, userOverrides, users } from "@/db/schema";
import { messages } from "@/i18n/messages";
import { askLocal } from "@/lib/assistant/local";
import type { ToolContext } from "@/lib/assistant/tools";
import type { User } from "@/lib/auth";

// 10:00 on Monday 23 November 2026, teaching week 9.
const monday = "2026-11-23T08:00:00Z";
let user: User;

beforeAll(() => {
  vi.stubEnv("DATABASE_PATH", ":memory:");
  vi.useFakeTimers({ toFake: ["Date"] });
  const db = getDb();
  const semester = db.select().from(semesters).where(eq(semesters.isCurrent, true)).get()!;
  const faculty = db.insert(faculties).values({ slug: "ac", name: "Automatică și Calculatoare", shortName: "AC", lat: 45.747, lng: 21.226, address: "Bd. V. Parvan 2" }).returning().get();
  const spec = db.insert(specializations).values({ facultyId: faculty.id, degree: "bachelor", name: "Tehnologia Informației", slug: "ti", code: "TI" }).returning().get();
  const group = db.insert(groups).values({ specializationId: spec.id, year: 3, name: "3.1" }).returning().get();
  db.insert(groups).values({ specializationId: spec.id, year: 3, name: "3.2" }).run();
  const add = (key: string, name: string, abbreviation: string, kind: "course" | "lab" | "seminar", day: number, hour: number, room: string) => {
    const course = db.select().from(courses).where(eq(courses.key, key)).get()
      ?? db.insert(courses).values({ key, semesterId: semester.id, facultyId: faculty.id, name, abbreviation, year: 3 }).returning().get();
    const entry = db.insert(entries).values({ key: `${key}-${kind}`, semesterId: semester.id, courseId: course.id, kind, day, startMin: hour * 60, endMin: (hour + 2) * 60, room, rawText: key }).returning().get();
    db.insert(entryGroups).values({ entryId: entry.id, groupId: group.id }).run();
  };
  add("pc", "Programarea calculatoarelor", "PC", "course", 2, 8, "A101");
  add("pc", "Programarea calculatoarelor", "PC", "lab", 4, 10, "B418");
  add("so", "Sisteme de operare", "SO", "course", 3, 12, "ASPC P1");
  add("so", "Sisteme de operare", "SO", "seminar", 5, 14, "A204");
  add("so", "Sisteme de operare", "SO", "lab", 5, 16, "B2");
  add("am", "Analiză matematică", "AM", "course", 1, 14, "SPM S17");
  user = db.insert(users).values({ id: "u", email: "u@example.org", name: "U", passwordHash: "x", feedToken: "t", facultyId: faculty.id, specializationId: spec.id, year: 3, groupId: group.id }).returning().get();
  for (const [date, title, abbr] of [["2026-12-08", "Programarea calculatoarelor", "PC"], ["2026-12-09", "Sisteme de operare", "SO"], ["2026-12-10", "Analiză matematică", "AM"], ["2026-12-11", "Programming", "PRG"]]) {
    const exam = db.insert(exams).values({ key: date, facultyId: faculty.id, year: 3, courseName: title, courseAbbr: abbr, date, startMin: 540, endMin: 660, room: "B419", audience: "3.1", rawText: title }).returning().get();
    db.insert(examSpecializations).values({ examId: exam.id, specializationId: spec.id }).run();
  }
});

beforeEach(() => {
  vi.setSystemTime(new Date(monday));
  const db = getDb();
  db.delete(personalEvents).run();
  db.delete(userOverrides).run();
  db.insert(personalEvents).values([
    { userId: user.id, title: "Dentist", date: "2026-11-23", startMin: 960, endMin: 1020 },
    { userId: user.id, title: "Tenis", date: "2026-11-24", startMin: 840, endMin: 900 },
    { userId: user.id, title: "Cantina", date: "2027-01-11", startMin: 600, endMin: 660 },
    { userId: user.id, title: "Study: Programarea calculatoarelor (1/6)", date: "2026-11-25", startMin: 840, endMin: 900 },
    { userId: user.id, title: "Tuns", day: 2, startMin: 1080, endMin: 1140 },
  ]).run();
});

function ask(message: string) {
  const ctx: ToolContext = { user, location: null, changed: false, locale: "en" };
  const reply = askLocal(message, ctx);
  return { reply, preview: ctx.preview && `${ctx.preview.date} ${ctx.preview.start}`, choices: ctx.choices };
}
const hidden = () => getDb().select().from(userOverrides).all().length;
const clearHidden = () => getDb().delete(userOverrides).run();
const COURSES = ["Programarea calculatoarelor", "Sisteme de operare", "Analiză matematică", "Programming"];
const coursesIn = (reply: string) => COURSES.filter((title) => reply.includes(title));

describe("moving an event to a named date (28, 111)", () => {
  it.each([
    ["move Dentist to 10 December", "2026-12-10 16:00"],
    ["move Dentist to December 10", "2026-12-10 16:00"],
    ["mută Dentist pe 10 decembrie", "2026-12-10 16:00"],
    ["muta Dentist pe 10.12", "2026-12-10 16:00"],
    ["mută Dentist pe 10 decembrie la 18:30", "2026-12-10 18:30"],
    ["muta Dentist pe 10 decembrie la 18.30", "2026-12-10 18:30"],
    ["move Dentist to December 9 at 6pm", "2026-12-09 18:00"],
    ["move Dentist to the 11th of January at 6pm", "2027-01-11 18:00"],
    ["move Dentist to January 14, 2027 at 5:30 pm", "2027-01-14 17:30"],
    ["mută Dentist pe 14.01.2027 de la 17:30", "2027-01-14 17:30"],
    ["move Dentist to 2026-12-10 at 6pm", "2026-12-10 18:00"],
    ["mută Dentist pe vineri la 17.30", "2026-11-27 17:30"],
    ["mută Dentist pe 16 la 18", "2026-11-23 18:00"],
  ])("%s", (message, expected) => {
    expect(ask(message).preview).toBe(expected);
  });

  it("does not take a lone day of the month for an hour", () => {
    expect(ask("mută Dentist pe 15").preview).toBeUndefined();
  });
});

describe("naming the current date of what is moved (113)", () => {
  it.each([
    "mută Cantina din 11 ianuarie pe 12 ianuarie la 18",
    "muta Cantina de pe 11 ianuarie pe 12 ianuarie la 18",
    "mută Cantina de la 11 ianuarie la 12 ianuarie la ora 18",
    "move my Cantina on January 11 to January 12 at 6pm",
    "move Cantina from 11.01 to 12.01 at 18:00",
  ])("%s", (message) => {
    expect(ask(message).preview).toBe("2027-01-12 18:00");
  });

  it.each([
    "mută laboratorul de PC din 10 decembrie pe 11 decembrie la 18",
    "move my PC lab on December 10 to December 11 at 6pm",
    "move PC lab from 10.12 to 11.12 at 18:00",
  ])("finds the lab of that day: %s", (message) => {
    const { reply } = ask(message);
    expect(reply).toMatch(/10 [Dd]ec/);
    expect(reply).not.toMatch(/26 [Nn]o[vi]|3 [Dd]ec/);
  });
});

describe("the old time and the new one (34)", () => {
  it.each([
    "Mută Tenis de la 10 la 16",
    "Mută Tenis de la 14 la 16",
    "muta Tenis de la ora 14 la ora 16",
    "move Tenis from 14 to 16",
    "move Tenis from 2pm to 4pm",
  ])("%s", (message) => {
    expect(ask(message).preview).toBe("2026-11-24 16:00");
  });
});

describe("group names and clock times are not dates (29)", () => {
  it.each(["When is group TI 3.2 free?", "Când e liberă grupa TI 3.2?", "cand e libera grupa 3.2"])("%s", (message) => {
    const { reply } = ask(message);
    expect(reply).toContain("3.2");
    expect(reply).not.toMatch(/February|februarie/);
    expect(reply).toMatch(/23 (November|noiembrie)/);
  });

  it.each(["Ce am la 12.30?", "Sunt liber la 8.15?", "What do I have at 9.10?"])("%s", (message) => {
    const { reply } = ask(message);
    expect(reply).not.toContain(messages.ro.assistant.basic.invalidDate);
    expect(reply).not.toContain(messages.en.assistant.basic.invalidDate);
    expect(reply).not.toMatch(/October|octombrie|December|decembrie/);
  });

  it.each(["ce am pe 25.11?", "Ce am pe 25/11?"])("a numeric date still is one: %s", (message) => {
    expect(ask(message).reply).toContain("25 noiembrie");
  });

  it("an impossible date is still reported", () => {
    expect(ask("mută Dentist pe 31.02").reply).toBe(messages.ro.assistant.basic.invalidDate);
  });
});

describe("which exam is asked about (30)", () => {
  it.each([
    ["Când am examenul la matematică?", "Analiză matematică"],
    ["cand am examenul la matematica", "Analiză matematică"],
    ["Când e examenul de programare?", "Programarea calculatoarelor"],
    ["cand dau partialul la programare", "Programarea calculatoarelor"],
    ["la ce data e examenul de SO", "Sisteme de operare"],
    ["cand am examen la so?", "Sisteme de operare"],
    ["So when is my PC exam?", "Programarea calculatoarelor"],
    ["When is my exam for Programming?", "Programming"],
  ])("%s", (message, course) => {
    expect(coursesIn(ask(message).reply)).toEqual([course]);
  });

  it.each([
    "so when are my exams?", "So, when are my exams?", "OK so when are my exams", "When is my exam session?", "cand sunt examenele de iarna",
    "exams in December", "la ce oră e examenul?", "ce examene am", "ce examene mai am de dat", "when is my exam scheduled?", "când are loc examenul",
    "cat dureaza examenul", "am examen la am?",
  ])("lists them all: %s", (message) => {
    expect(coursesIn(ask(message).reply)).toEqual(COURSES);
  });

  it("says so when the course named has no exam", () => {
    expect(ask("cand e examenul la fizica").reply).toContain("Nu am găsit");
  });
});

describe("removing an event is not hiding its course (32)", () => {
  it.each([
    ["remove the event Study: Programarea calculatoarelor", "en"],
    ["remove Study: Programarea calculatoarelor", "en"],
    ["scoate evenimentul Dentist", "en"],
    ["șterge evenimentul de studiu la PC", "ro"],
    ["ascunde Study: Programarea calculatoarelor", "ro"],
  ] as const)("%s", (message, locale) => {
    expect(ask(message).reply).toBe(messages[locale].assistant.basic.deleteEvent);
    expect(hidden()).toBe(0);
  });
});

describe("asking how to hide is not asking to hide", () => {
  it.each([
    ["how do I hide PC?", "en"],
    ["How can I hide the PC lab?", "en"],
    ["how to remove PC from my timetable", "en"],
    ["can I drop the PC lecture?", "en"],
    ["where do I hide a class?", "en"],
    ["what happens if I hide PC?", "en"],
    ["am I allowed to drop PC?", "en"],
    ["can you show me how I can hide PC?", "en"],
    ["cum ascund PC?", "ro"],
    ["cum pot ascunde PC?", "ro"],
    ["cum să șterg laboratorul de PC?", "ro"],
    ["cum se ascunde o materie?", "ro"],
    ["pot să ascund PC?", "ro"],
  ] as const)("%s", (message, locale) => {
    expect(ask(message).reply).toBe(messages[locale].assistant.basic.howToHide);
    expect(hidden()).toBe(0);
  });

  it("says where events are deleted when the question is about one", () => {
    expect(ask("cum șterg evenimentul Dentist?").reply).toBe(messages.ro.assistant.basic.deleteEvent);
    expect(ask("how do I remove Study: Programarea calculatoarelor?").reply).toBe(messages.en.assistant.basic.deleteEvent);
    expect(hidden()).toBe(0);
  });

  it.each([
    "hide PC", "can you hide PC?", "could you please hide PC?", "ascunde PC", "poti ascunde PC?", "poti sa ascunzi PC?",
    "poți să-mi ascunzi PC?", "vreau să ascunzi PC", "ascunde PC, cum ți-am zis",
  ])("still hides: %s", (message) => {
    ask(message);
    expect(hidden()).toBe(2);
  });

  it.each(["să nu ascunzi PC", "nu vreau să ascunzi PC", "de ce vrei să ascunzi PC?"])("does not hide: %s", (message) => {
    ask(message);
    expect(hidden()).toBe(0);
  });
});

describe("hiding and restoring one activity (33)", () => {
  it.each([
    ["Hide PC lab", "(lab)"],
    ["ascunde laboratorul de PC", "(laborator)"],
    ["drop the PC lab", "(lab)"],
    ["ascunde laboratorul de la cursul de PC", "(laborator)"],
    ["hide the PC lecture", "(course)"],
    ["ascunde cursul de PC", "(curs)"],
    ["ascunde seminarul de so", "(seminar)"],
    ["hide so lab", "(lab)"],
  ])("%s", (message, kind) => {
    const { reply } = ask(message);
    expect(reply).toContain(kind);
    expect(hidden()).toBe(1);
  });

  it.each(["hide PC", "ascunde materia PC", "hide the PC course", "hide the PC lecture and the lab", "ascunde cursul și laboratorul de PC"])(
    "hides both: %s", (message) => {
      ask(message);
      expect(hidden()).toBe(2);
    });

  it.each(["restore PC lab", "restaurează laboratorul de PC"])("%s", (message) => {
    ask("hide PC lab");
    expect(ask(message).reply).toMatch(/restored 1|Am anulat 1/);
    expect(hidden()).toBe(0);
  });
});

describe("restoring everything, and only when asked (44)", () => {
  it.each([
    "restore my classes", "restore my timetable", "restore all", "undo the changes",
    "restaurează orarul", "restaureaza orele", "restabilește orarul", "anulează modificările", "anulează toate modificările", "anulează tot",
  ])("%s asks first", (message) => {
    ask("hide SO lab");
    ask("hide PC lab");
    expect(ask(message).choices).toHaveLength(2);
    expect(hidden()).toBe(2);
  });

  it.each(["anulează cursul de SO", "anuleaza laboratorul de SO", "anulează cursul de SO de mâine"])("%s restores nothing", (message) => {
    ask("hide SO lab");
    ask(message);
    expect(hidden()).toBe(1);
    clearHidden();
  });
});

describe("relative days (35)", () => {
  it.each([
    ["What do I have next Monday?", "30 November"],
    ["Ce am lunea viitoare?", "30 noiembrie"],
    ["What do I have on Friday next week?", "4 December"],
    ["Ce am vineri săptămâna viitoare?", "4 decembrie"],
    ["What do I have day after tomorrow?", "25 November"],
    ["Ce am poimâine?", "25 noiembrie"],
    ["ce am poimaine", "25 noiembrie"],
    ["What do I have tomorrow?", "24 November"],
  ])("%s", (message, day) => {
    expect(ask(message).reply).toContain(day);
  });

  it.each([
    ["move Dentist to next Monday at 9am", "2026-11-30 09:00"],
    ["mută Dentist pe lunea viitoare la 11", "2026-11-30 11:00"],
    ["mută Dentist pe poimâine la 13", "2026-11-25 13:00"],
  ])("%s", (message, expected) => {
    expect(ask(message).preview).toBe(expected);
  });
});

describe("directions go where they were asked (38)", () => {
  it.each([
    ["Where is SPM S17?", "Clădirea SPM"],
    ["unde e spm s17", "Clădirea SPM"],
    ["How do I get to ASPC?", "ASPC"],
    ["Cum ajung la ASPC?", "ASPC"],
    ["How do I get to room A204?", "Electro"],
    ["Cum ajung la sala A204?", "Electro"],
    ["Where is B2?", "Automatică și Calculatoare"],
    ["sala B2, cum ajung?", "Automatică și Calculatoare"],
    ["Where is the PC lecture?", "Electro"],
  ])("%s", (message, place) => {
    const { reply } = ask(message);
    expect(reply).toContain(place);
    // The next class is in SPM, so naming it would answer another question.
    if (place !== "Clădirea SPM") expect(reply).not.toContain("SPM");
  });

  it.each(["Where is the library?", "Unde e biblioteca?", "Unde e cantina?"])("admits it does not know: %s", (message) => {
    expect(ask(message).reply).toMatch(/I don't know where that is|Nu știu unde este/);
  });

  it.each(["where is my next class", "Where is my class?", "how do I get there?", "Unde e următorul curs?", "Cum ajung la ora următoare?", "cum ajung acolo?", "Cum ajung la curs?"])(
    "means the next class: %s", (message) => {
      expect(ask(message).reply).toMatch(/^Analiză matematică, 14:00.*SPM/);
    });
});

describe("what else the fixes have to keep working", () => {
  it.each([
    "cand e testul de laborator", "cand am examen de la seminar", "cand e examenul la proiect", "cand am examen de marire", "exam for my lab",
    "what exams do I have at the moment?", "what exams do I have for the rest of the month", "exam at school", "ce examene am de recuperat",
    "ce examene am la toate materiile",
  ])("does not take an ordinary word for a course: %s", (message) => {
    expect(coursesIn(ask(message).reply)).toEqual(COURSES);
  });

  it.each(["cand am examenul meu la fizica", "exam for physics", "cand e testul de chimie"])("still finds none for a course that has none: %s", (message) => {
    expect(coursesIn(ask(message).reply)).toEqual([]);
  });

  it.each([
    ["where is room B418 for PC?", "Electro"],
    ["where is AC?", "Electro"],
    ["How do I get to the AC building?", "Electro"],
    ["how do I get to my faculty?", "Automatică și Calculatoare"],
    ["cum ajung la facultate", "Automatică și Calculatoare"],
    ["how do I get there on time", "SPM"],
    ["where is my lecture hall", "SPM"],
    ["drumul spre sala de curs", "SPM"],
    ["cum ajung la curs maine", "Programarea calculatoarelor, Marți 08:00"],
    ["how do I get to my class on Wednesday?", "Sisteme de operare, Wednesday 12:00"],
  ])("goes to the place meant: %s", (message, place) => {
    const { reply } = ask(message);
    expect(reply).toContain(place);
    expect(reply).not.toContain("MPT");
  });

  it("does not take a building letter for an article", () => {
    expect(ask("unde este corpul A").reply).toMatch(/Nu știu unde este/);
  });

  it.each([
    ["hide SO lab, not the seminar", ["lab"]],
    ["ascunde laboratorul de SO, nu și seminarul", ["lab"]],
    ["hide SO except the lab", ["course", "seminar"]],
    ["ascunde SO fără laborator", ["course", "seminar"]],
    ["don't hide SO", []],
    ["do not hide the SO lab", []],
    ["nu ascunde laboratorul de SO", []],
    ["hide the SO events", ["course", "seminar", "lab"]],
  ] as const)("leaves alone what was excepted: %s", (message, kinds) => {
    const { reply } = ask(message);
    expect(hidden()).toBe(kinds.length);
    const romanian = { course: "curs", seminar: "seminar", lab: "laborator" };
    for (const kind of kinds) expect(reply).toContain(`(${reply.startsWith("Am ") ? romanian[kind] : kind})`);
  });

  it.each(["restore the hidden classes", "restore hidden classes", "restaurează orele ascunse"])("restores everything: %s", (message) => {
    ask("hide SO lab");
    expect(ask(message).choices).toHaveLength(2);
  });

  it.each(["move Dentist to the 27th at 5pm", "move Dentist to 27 at 5pm", "mută Dentist pe 27 la 18"])(
    "does not move today's event when the day named has no month: %s", (message) => {
      expect(ask(message).preview).toBeUndefined();
    });
});

describe("dates near the turn of the year (47)", () => {
  beforeEach(() => vi.setSystemTime(new Date("2027-01-10T08:00:00Z")));

  it.each(["Ce am avut pe 22 decembrie?", "What did I have on December 22?", "ce am pe 22.12"])("%s is last month", (message) => {
    // 22 December 2026 is a Tuesday; a year later it is a Wednesday.
    expect(ask(message).reply).toMatch(/Tuesday|marți/);
  });

  it("keeps a year that was said", () => {
    expect(ask("ce am pe 22 decembrie 2027").reply).toContain("miercuri");
  });

  it("does not read 'noi 2' as November", () => {
    expect(ask("Când suntem noi 2 liberi?").reply).not.toContain("noiembrie:");
  });

  it("still reads '2 noi' as a date", () => {
    expect(ask("ce am pe 2 noi").reply).toContain("noiembrie");
  });
});

describe("a study block asked for by its course", () => {
  it.each([
    "move my Programarea calculatoarelor study block to Friday at 10",
    "move my study block for Programarea calculatoarelor to Friday at 10",
    "move Study: Programarea calculatoarelor to Friday at 10",
    "mută sesiunea de studiu de Programarea calculatoarelor pe vineri la 10",
    "move my PC study block to Friday at 10",
    "mută repriza de învățat de Programarea calculatoarelor pe vineri la 10",
    "mută repriza de învățat la Programarea calculatoarelor pe vineri la 10",
    "mută repriza de învățat de la PC pe vineri la 10",
    "mută învățatul pentru PC pe vineri la 10",
    "mută sesiunea de învățare de PC pe vineri la 10",
  ])("%s", (message) => {
    expect(ask(message).preview).toBe("2026-11-27 10:00");
  });

  it("still finds an entry whose own name says where the studying is", () => {
    getDb().insert(personalEvents).values({ userId: user.id, title: "Grup de studiu la bibliotecă", date: "2026-11-24", startMin: 960, endMin: 1020 }).run();
    expect(ask("mută grup de studiu la bibliotecă pe vineri la 10").preview).toBe("2026-11-27 10:00");
  });
});

describe("asking how to restore is not asking to restore", () => {
  it.each([
    ["how do I restore PC?", "en"],
    ["can I undo the changes?", "en"],
    ["how can I bring PC back?", "en"],
    ["cum restaurez PC?", "ro"],
    ["cum anulez modificările?", "ro"],
    ["pot să readuc PC?", "ro"],
    ["how do I get PC back?", "en"],
    ["how can I put it back?", "en"],
    ["how does restore work?", "en"],
    ["what does restore PC do?", "en"],
    ["cum aduc înapoi PC?", "ro"],
    ["cum pun la loc laboratorul de PC?", "ro"],
  ] as const)("%s", (message, locale) => {
    ask("hide PC lab");
    expect(ask(message).reply).toBe(messages[locale].assistant.basic.howToRestore);
    expect(hidden()).toBe(1);
  });

  it("still restores when asked to", () => {
    ask("hide PC lab");
    ask("can you restore PC?");
    expect(hidden()).toBe(0);
  });

  it.each(["how do I reset my password?", "cum resetez parola?", "did you restore PC?", "how do I get my bag back?"])("is not about hidden classes: %s", (message) => {
    ask("hide PC lab");
    const { reply } = ask(message);
    expect([messages.en.assistant.basic.howToRestore, messages.ro.assistant.basic.howToRestore]).not.toContain(reply);
    expect(reply).not.toMatch(/timetable change|din orar/);
    expect(hidden()).toBe(1);
  });
});

describe("adding an event is not a schedule question", () => {
  it.each([
    ["Add gym on 15 January 2027 at 18:00", "en"],
    ["how do I add an event?", "en"],
    ["schedule a meeting tomorrow at 5pm", "en"],
    ["adaugă sală vineri la 18", "ro"],
    ["pune în calendar sport mâine", "ro"],
    ["schedule gym on Friday at 5", "en"],
    ["I need to schedule a meeting tomorrow", "en"],
    ["set a reminder tomorrow at 8", "en"],
    ["add a meeting with my friends tomorrow", "en"],
    ["amintește-mi să sun mâine", "ro"],
    ["notează că am dentist mâine", "ro"],
  ] as const)("%s", (message, locale) => {
    expect(ask(message).reply).toBe(messages[locale].assistant.basic.cannotAdd);
  });

  it.each([
    "what is my schedule tomorrow?", "când se programează examenele?", "when am I free to add gym on Friday?", "schedule for Friday", "schedule changes this week",
    "amintește-mi ce am mâine", "add a friend", "adaugă un coleg", "add to Google Calendar", "add up my classes this week",
  ])("answers as before: %s", (message) => {
    const { reply } = ask(message);
    expect(reply).not.toContain("calendar de aici");
    expect(reply).not.toContain("to your calendar here");
  });
});

describe("the way to a next class that is not today", () => {
  it.each([
    ["where is my next class?", "Programarea calculatoarelor, Tuesday 08:00"],
    ["unde e următorul curs?", "Programarea calculatoarelor, Marți 08:00"],
  ])("names the day: %s", (message, start) => {
    vi.setSystemTime(new Date("2026-11-23T15:00:00Z"));
    expect(ask(message).reply.startsWith(start)).toBe(true);
  });

  it.each([
    ["where is my next class?", "Analiză matematică, Monday 11 January, 14:00"],
    ["where is my PC lecture?", "Programarea calculatoarelor, Tuesday 12 January, 08:00"],
    ["cum ajung la ora următoare?", "Analiză matematică, Luni, 11 ianuarie, 14:00"],
  ])("finds it past the winter break: %s", (message, start) => {
    vi.setSystemTime(new Date("2026-12-25T08:00:00Z"));
    expect(ask(message).reply.startsWith(start)).toBe(true);
  });

  it.each(["where is my next class?", "where is my PC lecture?"])("says there is none coming up: %s", (message) => {
    vi.setSystemTime(new Date("2028-12-25T08:00:00Z"));
    expect(ask(message).reply).toMatch(/^I don't see a class or exam/);
  });
});

describe("the hide reply speaks one language", () => {
  it.each(["en", "ro"] as const)("answers an English command naming a course with diacritics in English, on a %s interface", (locale) => {
    const reply = askLocal("Hide Analiză matematică", { user, location: null, changed: false, locale });
    expect(reply).toContain("Hidden from your timetable: Analiză matematică (course) Monday 14:00.");
  });

  it("says the day and the activity in Romanian", () => {
    expect(ask("ascunde Analiză matematică").reply).toContain("Analiză matematică (curs) Luni 14:00.");
  });

  it.each([
    ["scoate Analiză matematică", "en", "Am ascuns"],
    ["drop Analiză matematică", "ro", "Hidden"],
  ] as const)("goes by the words around the name: %s", (message, locale, start) => {
    expect(askLocal(message, { user, location: null, changed: false, locale }).startsWith(start)).toBe(true);
  });

  it("says in Romanian that there is no such class", () => {
    expect(ask("ascunde seminarul de AM").reply).toBe("Nu am găsit o asemenea oră în orarul tău.");
  });
});
