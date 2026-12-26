import "server-only";
import { and, desc, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { chatMessages, exams, personalEvents } from "@/db/schema";
import type { Locale } from "@/i18n/config";
import { assistant } from "@/i18n/messages/assistant";
import type { User } from "../auth";
import type { PublicHoliday } from "../holidays";
import { examAudience } from "../exam-audience";
import { kindLabel } from "../kinds";
import { practicalsToShow } from "../labs";
import { currentSemester, eventsBetween, studentWeek } from "../schedule";
import { DAY_NAMES, addDays, capitalize, dayName, formatDate, formatDateRange, formatMinutes, mondayOf, nowLocal, weekday } from "../time";
import type { CourseName } from "./course-match";
import { runTool, type ToolContext } from "./tools";
import { isDate, parseClock, studentCourses } from "./toolkit";

/**
 * Built-in assistant used when no Claude credentials are configured. It recognises a
 * handful of common questions by keyword and answers from the same tools, so the chat
 * and voice features work out of the box — just far less flexibly than Claude.
 */

const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

const DAY_WORDS: Array<[RegExp, number]> = [
  [/\b(monday|luni|lunea)\b/, 1],
  [/\b(tuesday|marti|martea)\b/, 2],
  [/\b(wednesday|miercuri|miercurea)\b/, 3],
  [/\b(thursday|joi|joia)\b/, 4],
  [/\b(friday|vineri|vinerea)\b/, 5],
  [/\b(saturday|sambata)\b/, 6],
  [/\b(sunday|duminica)\b/, 7],
];
const NEXT_WEEK = /\b(?:next week|saptamana (?:viitoare|urmatoare))\b/;
/** The Romanian weekdays, with and without the article. */
const WEEKDAY = "luni|lunea|marti|martea|miercuri|miercurea|joi|joia|vineri|vinerea|sambata|duminica";

/** Short words of Romanian and English that are also course acronyms at UPT. */
const EVERYDAY_WORDS = new Set(["am", "an", "as", "at", "be", "ce", "de", "do", "et", "in", "is", "it", "la", "pe", "sa", "se", "si", "to", "or", "on", "ai", "ag", "me", "my"]);

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Exams and professors' tests, in both languages, without diacritics. */
const EXAM_WORDS = "exams?|examen(?:e|ul|ele)?|tests?|teste(?:le)?|testul|partial(?:e|ul|ele)?";
const ASKS_EXAM = new RegExp(`\\b(?:${EXAM_WORDS})\\b`);
/** Words that always mean a fixed date; a "test" can also be the student's own event, such as a blood test. */
const ASKS_TO_MOVE_EXAM = /\b(?:exam|exams|examenul|examen)\b/;
const ASKS_EXAM_OR_SESSION = new RegExp(`\\b(?:${EXAM_WORDS}|sesiune|sesiunea|colocviu)\\b`);

/** Month names and their short forms, Romanian and English, without diacritics. */
const MONTH = "ianuarie|january|ian|jan|februarie|february|feb|martie|march|mar|aprilie|april|apr|mai|may|iunie|june|iun|jun|iulie|july|iul|jul|august|aug|septembrie|september|sept|sep|octombrie|october|oct|noiembrie|november|noi|nov|decembrie|december|dec";
const MONTH_NUMBER: Array<[RegExp, number]> = [[/^(ian|jan)/, 1], [/^feb/, 2], [/^mar/, 3], [/^apr/, 4], [/^ma[iy]/, 5], [/^(iun|jun)/, 6],
  [/^(iul|jul)/, 7], [/^aug/, 8], [/^sep/, 9], [/^oct/, 10], [/^no[iv]/, 11], [/^dec/, 12]];

/** "noi 2" is "us two" and "mai 3" is "3 more": those months are only written after the day. */
const MONTH_FIRST = MONTH.replace("|mai|", "|").replace("|noi|", "|");
// The ways a date is written. A day is never the tail of a time such as "12.30 mai".
const ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/g;
const DAY_MONTH = new RegExp(`(?<![\\d.:])\\b(\\d{1,2})(?:st|nd|rd|th)?(?:\\s+of)?\\s+(${MONTH})\\b(?:\\s+(20\\d\\d)\\b)?`, "g");
const MONTH_DAY = new RegExp(`\\b(${MONTH_FIRST})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?![.:]\\d)(?:,?\\s+(20\\d\\d)\\b)?`, "g");
const NUMERIC_DATE = /(?<![\d.:])\b(\d{1,2})[./](0?[1-9]|1[0-2])(?:[./](\d{4}))?\b/g;
/** A study block's "(1/6)" and a group's "3.2" look like dates and are not. */
const NOT_DATES = /\(\d{1,2}\/\d{1,2}\)|\b(?:semi)?(?:groups?|grup|grupa|grupei|grupele|grupelor)\s+(?:(?!(?:on|pe|at|la|din|in|from|to)\b)[a-z]{1,20}\.?\s+){0,2}(?:(?:anul|an|year)\s+\d\s+)?\d\.\d{1,2}\b/g;

/** "la 9.10" and "at 10.05" are times; a date after those words reads otherwise ("la 14.01"). */
const isTimeNotDate = (before: string, second: string, year: string | undefined) => !year && /^(?:05|10)$/.test(second) && /\b(?:at|la|ora)\s+$/.test(before);

/** "30 noiembrie", "1 dec", "November 30", "30.11": that day, in the year that puts it nearest to now. */
function calendarDate(text: string, today: string): string | undefined {
  const named = [...text.matchAll(DAY_MONTH)][0];
  const english = named ? undefined : [...text.matchAll(MONTH_DAY)][0];
  const numeric = named || english ? undefined : [...text.matchAll(NUMERIC_DATE)].find((m) => !isTimeNotDate(text.slice(0, m.index), m[2], m[3]));
  const day = Number(named?.[1] ?? english?.[2] ?? numeric?.[1]);
  const month = numeric ? Number(numeric[2]) : MONTH_NUMBER.find(([re]) => re.test(named?.[2] ?? english?.[1] ?? ""))?.[1];
  if (!day || !month) return undefined;
  const at = (year: number) => `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const written = named?.[3] ?? english?.[3] ?? numeric?.[3];
  if (written) return at(Number(written));
  const year = Number(today.slice(0, 4));
  const recent = addDays(today, -31);
  // "22 decembrie" asked in January is last month's; "12 ianuarie" asked in November is next year's.
  if (at(year - 1) >= recent) return at(year - 1);
  return at(year) < recent ? at(year + 1) : at(year);
}

/** The text without its dates, so that a day number is read neither as a time nor as part of a title. */
function withoutDates(text: string): string {
  return text
    .replace(/\b(?:(?:the )?day after tomorrow|poimaine|next week|this week|saptamana (?:asta|aceasta|viitoare|urmatoare))\b/g, " ")
    .replace(new RegExp(`(?<=\\b(?:${WEEKDAY}) )(?:viitoare|urmatoare)\\b`, "g"), " ")
    .replace(ISO_DATE, " ")
    .replace(DAY_MONTH, " ")
    .replace(MONTH_DAY, " ")
    .replace(NUMERIC_DATE, (match, _day, second: string, year: string | undefined, offset: number, whole: string) =>
      (isTimeNotDate(whole.slice(0, offset), second, year) ? match : " "));
}

/** The words for one activity of a course. An English "course" is the whole subject, so it is not one. */
const KIND_WORDS: Array<[RegExp, "course" | "lab" | "seminar" | "project"]> = [
  [/\b(?:lecture|lectures|curs|cursul|cursuri|cursurile)\b/, "course"],
  [/\b(?:labs?|laborator\w*|laboratoare\w*)\b/, "lab"],
  [/\b(?:seminar|seminars|seminarul|seminare|seminarele|seminarii|seminariile)\b/, "seminar"],
  [/\b(?:project|proiect|proiectul|proiectele)\b/, "project"],
];

/** Where to look for a course's name in an exam question, and the words found there that are not one. */
const EXAM_HINT = /\b(exams?|examen(?:e|ul|ele)?|test(?:ul)?|partial(?:ul)?|la|for|at|de|pentru)\s+(?=(?:(?:for|la|de|pentru|the|my|a|an|materia|disciplina|cursul|course|subject)\s+)*([a-z][a-z0-9]*))/g;
/**
 * "examenul de …", "exam for …": the word after these is the course asked about, even one the student
 * does not have. Elsewhere ("am de recuperat", "at the moment") only a known course's name is one.
 */
const LEADS_TO_COURSE = /^(?:la|for|de|pentru)$/;
const AFTER_EXAM = new RegExp(`\\b(?:${EXAM_WORDS})(?:\\s+(?:meu|mea|mele|mei))?\\s+$`);
const NOT_A_COURSE = new RegExp(`^(?:${MONTH}|exams?|examen\\w*|tests?|teste(?:le)?|testul|partial(?:e|ul|ele)?|sesiune\\w*|session|lab|labs|laborator\\w*|laboratoare\\w*|seminar\\w*|proiect|proiectul|proiectele|project|lecture|lectures|final\\w*|marire|mariri|reexaminar\\w*|recuper\\w*|moment\\w*|toate|toti|tot|schedule|timetable|orar\\w*|date|dates|data|time|room|hall|sala|ora|orele|zi|ziua|day|week|month|saptaman\\w*|semester|semestr\\w*|summer|winter|vara|iarna|restant\\w*|group|grupa|grupei|semigrup\\w*|year|anul|an|faculty|facultate\\w*|university|universitate\\w*|course|cursul|curs|subject|materia|disciplina|the|my|me|a|o|un|una|unei|unui|any|all|some|each|fiecare|our|your|this|that|next|last|end|start|sfarsit\\w*|inceput\\w*|when|what|which|where|ce|cat|cate|care|meu|mea|mei|mele|nostru|noastra|held|tinut\\w*|on|at|in|pe|is|are|do|does|have|has|of|and|si|it|tomorrow|today|now|maine|azi|astazi|poimaine|acest\\w*|asta|urmato\\w*|viitor\\w*|dat|sustinut|trecut|promovat|invatat|pregatit)$`);

/** Asking how, or whether one can, do what follows: "how do I …", "cum …". Not "can you …". */
const ASKS_HOW = /\b(?:how (?:do|can|could|would|should|might) (?:i|we|you|one)|how (?:i|we) (?:can|could|do|would|should)|how to|(?:how|what) (?:does|will|would)|what (?:happens )?(?:if|when) (?:i|we)|am i (?:able|allowed) to|(?:can|could|may|should|do) (?:i|we)(?! (?:ask|get) you\b)|(?:a|any|the) way to|is it possible to|where (?:do|can) i|ce (?:face|se intampla)|cum|unde|pot|putem|se poate)\b[^.!?,;]*?\b/.source;
/** "how do I hide PC?", "cum ascund PC?". */
const ASKS_HOW_TO_HIDE = new RegExp(`${ASKS_HOW}(?:hide|remove|drop|delete|ascund(?:e|em|eti)?|ascunzi|scot|scoti|scoate(?:m|ti)?|sterg(?:e|em|eti)?|stergi|elimin(?:a|i|am|ati)?)\\b`);
/** The ways of saying "restore". As when restoring, "anulez" must say what it undoes. */
const RESTORE_VERBS = [
  "restore|unhide|undo|reset|revert",
  "(?:bring|put)(?: [a-z0-9]+){0,3} back",
  // "get back to A204" is the way there.
  "get(?! (?:to|from|there|here|back)\\b)(?: [a-z0-9]+){1,3} back(?! (?:to|home)\\b)",
  "show(?: [a-z0-9]+){1,3} again",
  "restaur(?:ez|ezi|a|am|ati|eaza)|resetez|resetezi|reseteaza|restabil(?:esc|esti|este|i|im|iti)|readuc(?:e|em|eti)?|reafis(?:ez|ezi|a|am|ati)",
  "(?:aduc(?:e|em|eti)?|pun(?:e|em|eti)?)(?:[ -][a-z0-9]+){0,4} (?:inapoi|la loc)",
  "anul(?:ez|ezi|a|am|ati|eaza)(?=\\s+(?:(?:o|toate|tot|ultim\\w+)\\s+)?(?:modificar|schimbar|mutar|ascunder)\\w*|\\s+(?:tot|toate)\\b)",
].join("|");
/** "how do I restore PC?", "cum restaurez PC?". */
const ASKS_HOW_TO_RESTORE = new RegExp(`${ASKS_HOW}(${RESTORE_VERBS})\\b`);
/** What tells a question about restoring classes from one about, say, a password. */
const RESTORABLE = /\b(?:hidden|changes?|modificar\w*|schimbar\w*|mutar\w*|timetable|schedule|orar\w*)\b/;
/** Nothing in particular is named: "how do I undo?", "how does restore all work?", "how do I bring it back?". */
const NOTHING_NAMED = /^(?:[\s?!.]|(?:all|everything|it|them|this|that|tot|toate|do|work)\b)*$/;

/** Polite words that may open a request. */
const OPENING = "^(?:(?:hey|ok|okay|please|pls|can you|could you|would you|i (?:need|want) to|i['’]?d like to|i would like to)[\\s,]+)*";
/** A request to put something new in the calendar, which takes the calendar's own form. "se programează" asks when. */
const ASKS_TO_ADD = new RegExp([
  "\\b(?:add(?! up\\b)|create|adauga|adaugi|adaug|adaugati|creeaza|creez|(?<!se )programeaza)\\b",
  // "schedule a meeting", "schedule gym on Friday", but not "schedule for Friday" or "schedule changes".
  `${OPENING}schedule (?:an?\\b|(?!(?:for|on|at|of|in|from|is|today|tonight|tomorrow|next|this|change\\w*|please|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\\b)[a-z].*\\b(?:at|on|today|tonight|tomorrow|next)\\b)`,
  `${OPENING}(?:book|plan|set(?: up)?) (?:an?|my) (?:new )?(?:meeting|event|appointment|reminder|alarm)\\b`,
  "^(?:new (?:event|meeting|reminder)|eveniment nou)\\b",
  "\\b(?:remind me to|aminteste[- ]mi sa|noteaza(?:[- ]mi)? ca|fa(?:[- ]mi)? un (?:eveniment|memento)|(?:seteaza|pune)(?:[- ]mi)? (?:un |o )?(?:memento|reminder|alarma))\\b",
  "\\b(?:put|pune|trece)\\b.*\\b(?:calendar|calendarul|orar|orarul)\\b",
].join("|"));
/** Requests with those words that are about something else: free time, restoring, contacts, other calendars. */
const NOT_AN_EVENT = new RegExp([
  "\\b(?:free|liber[aei]?|back|inapoi|google|outlook|icloud|ical\\w*|apple calendar|(?:to|on|pe|in) (?:my )?(?:phone|telefon\\w*))\\b",
  "\\b(?:add|create|adauga|adaug|adaugi)\\s+(?:(?:a|an|un|o|my|the|new)\\s+)*(?:friends?|contacts?|contacte?|coleg\\w*|prieten\\w*)\\b",
  "\\b(?:to (?:my )?(?:contacts|friends)|(?:in|la) (?:lista de )?(?:contacte|prieteni))\\b",
].join("|"));
/** "poți să ascunzi PC?": the "you" forms of those verbs, which make a request only after such words. */
const ASKS_YOU_TO_HIDE = /(?<!\bnu (?:mai )?)\b(?:poti|puteti|(?:ai|ati) putea|vrei|vreti|vreau|te rog|va rog)\b(?:[\s,-]+(?:sa|te rog|va rog|mi|imi|il|l|o|le|si|tu))*[\s-]+(?:ascunzi|ascundeti|scoti|scoateti|stergi|stergeti|elimini|eliminati)\b/;
/** Words for what can be hidden from a timetable, when no course of the student's is named. */
const HIDEABLE = /\b(?:hide|ascun[dz]\w*|class(?:es)?|course|lecture|lab\w*|laborator\w*|seminar\w*|project|proiect\w*|curs\w*|ora|orele|materi[ae]\w*)\b/;

/** A request for the way somewhere. */
const WHERE = /\b(?:how do i get|how to get|directions|route|cum ajung|drumul|where(?: is|'s|’s| can i find)|unde(?: e| este| se afla| se tine| gasesc|-i))\b/;
/** Asked like this, the answer is the next class, or the first one of the day named. */
const THERE = /^(?:(?:there|acolo)\b.*|it|(?:next|urmato\w*|urmeaza)\b.*|.*\b(?:urmato\w*|urmeaza)|(?:next )?(?:class(?: ?room)?|classes|lecture(?: hall| room)?|lab(?: room)?|laborator\w*|seminar\w*|curs\w*|course|ora|orele)(?: (?:next|mea|meu))?)$/;
/** "A204", "B2", "SPM S17": short letters and a number. */
const ROOM_CODE = /^(?:[a-z]{1,5}[\s.-]?){0,2}\d{1,4}\s?[a-z]{0,3}$/;

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether a word names a course or an exam of the student's faculty: its acronym, or the start of a word of its title. */
function namesCourse(word: string, user: User) {
  const examined = user.facultyId
    ? getDb().select({ title: exams.courseName, abbr: exams.courseAbbr }).from(exams).where(eq(exams.facultyId, user.facultyId)).all() : [];
  return [...studentCourses(user), ...examined].some(({ title, abbr }) =>
    fold(abbr ?? "") === word || (word.length >= 4 && fold(title).split(/[^a-z0-9]+/).some((part) => part.startsWith(word))));
}

/** Whether the request names one of the student's own events by more than the course in its title. */
function namesOwnEvent(q: string, userId: string, course: { title: string; abbr: string | null } | undefined) {
  const plain = (s: string) => ` ${fold(s).replace(/[^a-z0-9]+/g, " ").trim()} `;
  const asked = plain(q);
  return getDb().select({ title: personalEvents.title }).from(personalEvents).where(eq(personalEvents.userId, userId)).all()
    .some(({ title }) => {
      // A study block's title ends in its number, "(1/6)", which nobody types.
      const name = plain(title.replace(/\(\d+\/\d+\)\s*$/, ""));
      if (!name.trim() || !asked.includes(name)) return false;
      const rest = [course?.title, course?.abbr].reduce<string>((left, word) => (word ? left.replace(plain(word), " ") : left), name);
      return !!rest.replace(/\b(?:labs?|laborator\w*|seminar\w*|lecture|curs\w*|class|course|proiect\w*|project|de|la)\b/g, " ").trim();
    });
}

function looksEnglish(text: string): boolean {
  return /\b(what|when|where|which|how|who|do i|am i|is it|my|the|tomorrow|today|week|exam|free|please|write|tell me|show me|add|hide|unhide|remove|drop|restore|undo|move|reschedule|schedule|create|remind)\b/.test(fold(text));
}

/** The language of the request. A course's name says nothing next to English words: "Hide Fizică" is English. */
function isRomanian(text: string, courses: CourseName[]): boolean {
  const titles = new Set(courses.flatMap((c) => fold(c.title).split(/[^a-z0-9]+/)));
  const acronyms = new Set(courses.map((c) => fold(c.abbr ?? "")));
  // An acronym counts as one when typed in capitals: "CE" is a course, "ce" is "what".
  const said = text.normalize("NFC").split(/[^\p{L}\p{N}]+/u)
    .filter((word) => !(word === word.toUpperCase() && acronyms.has(fold(word))));
  // Only words that cannot be English ("am" and "sala" would misfire on "When am I…").
  const other = said.filter((word) => !titles.has(fold(word)));
  const marked = (word: string) => /[ăâîșşțţ]/i.test(word);
  return other.some(marked)
    // "scoate Fizică" has nothing else to go by.
    || (said.some(marked) && !looksEnglish(other.join(" ")))
    || /\b(ce|unde|cand|azi|astazi|maine|poimaine|examen|examenul|orar|orarul|liber|libera|grupa|cum|ajung|urmator|urmeaza|saptamana|luni|marti|miercuri|joi|vineri|ascunde|ascund|ascunzi|poti|restaureaza|muta|mut|reprogrameaza|teste|testul|testele|partialul|partiale|adauga|adaug)\b/.test(fold(said.join(" ")));
}

function mentionedDate(raw: string, today: string) {
  const text = raw.replace(NOT_DATES, " ");
  const iso = [...text.matchAll(ISO_DATE)][0]?.[0];
  if (iso) return iso;
  // "luni 30 noiembrie" is the 30th, not the next Monday.
  const dated = calendarDate(text, today);
  if (dated) return dated;
  if (/\b(day after tomorrow|poimaine)\b/.test(text)) return addDays(today, 2);
  if (/\b(tomorrow|maine)\b/.test(text)) return addDays(today, 1);
  if (/\b(today|azi|astazi)\b/.test(text)) return today;
  const named = DAY_WORDS.find(([re]) => re.test(text));
  if (!named) return undefined;
  const [{ source }, day] = named;
  // "Friday next week" is not this week's Friday.
  if (NEXT_WEEK.test(text)) return addDays(mondayOf(today), 6 + day);
  const ahead = (day - weekday(today) + 7) % 7;
  // Said on a Monday, "next Monday" and "luni viitoare" are not today.
  const following = new RegExp(`\\bnext\\s+${source}|${source}\\s+(?:viitoare|urmatoare)\\b`).test(text);
  return addDays(today, ahead || (following ? 7 : 0));
}

/** Whether a personal event of the student's has a test word in its name. */
function hasOwnTest(userId: string) {
  return getDb().select({ title: personalEvents.title }).from(personalEvents).where(eq(personalEvents.userId, userId)).all()
    .some((event) => ASKS_EXAM.test(fold(event.title)));
}

/** A time as written ("17", "17.30", "5:30 pm") in groups: hour, minutes, am or pm. */
const CLOCK = "(\\d{1,2})(?:[:.](\\d{2}))?(?:\\s*(am|pm))?";

/** "17:30", or nothing when those are not a time of day. */
function clockTime(hour: string, minutes = "00", half?: string) {
  const h = half ? Number(hour) % 12 + (half === "pm" ? 12 : 0) : Number(hour);
  const value = `${h}:${minutes}`;
  return h < 24 && parseClock(value) !== undefined ? value : undefined;
}

/** How a block of the study plan is called, in English and Romanian. */
const STUDY_BLOCK = /\b(?:study (?:block|session)s?|(?:bloc(?:ul|uri|urile)?|sesiune(?:a)?|sesiuni(?:le)?|repriz(?:a|e|ele)) de (?:studiu|invatat|invatare)|invatatul|repriz(?:a|e|ele))\b/;
/** In "repriza de învățat la AM" the "la" leads to the course, not to where the block goes. */
const STUDY_OF = new RegExp(`\\b(studiu|invatat\\w*|invatare|repriz\\w+) (?:de )?(?:la|pentru) (?!\\d|(?:ora|${WEEKDAY}|azi|astazi|maine|poimaine)\\b)`, "g");

function movePicker(text: string, ctx: ToolContext, locale: Locale) {
  const t = assistant[locale];
  const today = nowLocal().date;
  // "de la 10 decembrie la 12" and "de la luni la marți" name the current date, as "din" does.
  let request = text.replace(/\bde pe\b/g, "de")
    .replace(new RegExp(`\\bde la (?=(\\d\\S*(?:\\s+[a-z]+)?|(?:${WEEKDAY}|azi|astazi|maine|poimaine)\\b))`, "g"),
      (all, next: string) => (mentionedDate(`la ${next}`, today) ? "din " : all));
  // "de la 10 la 16", "from 10 to 16": the first time says which event, the second where it goes.
  // After a new day ("pe vineri de la 16 la 18") both belong to where it goes.
  let current: string | undefined;
  const range = new RegExp(`\\b(?:de la|from)\\s+(?:ora\\s+)?${CLOCK}\\s+(?=(?:la|to)\\s+(?:ora\\s+)?\\d)`).exec(request);
  if (range && !/\b(?:to|pe|pentru)\b/.test(request.slice(0, range.index)) && !calendarDate(range[0], today)) {
    current = clockTime(range[1], range[2], range[3]);
    request = request.slice(0, range.index) + request.slice(range.index + range[0].length);
  }
  const [source, preposition = "", rest = ""] = request.split(/\s+(to|pe|pentru|la)\s+(.+)/);
  // "la" stays: "la 9.10" is a time.
  const destination = preposition === "la" ? `la ${rest}` : rest;
  const from = mentionedDate(source, today);
  const target = mentionedDate(destination, today);
  if ((from && !isDate(from)) || (target && !isDate(target))) return t.basic.invalidDate;
  if (ASKS_TO_MOVE_EXAM.test(source)) return t.basic.fixedExam;
  const timed = withoutDates(destination.replace(NOT_DATES, " "));
  const time = /\b(\d{1,2})[:.](\d{2})(?:\s*(am|pm))?\b/.exec(timed)
    ?? /\b(\d{1,2})()\s*(am|pm)\b/.exec(timed)
    ?? /\b(?:at|la|ora)\s+(\d{1,2})\b()()/.exec(timed)
    // A bare number right after "pe", with no date beside it, is the day of the month ("pe 15").
    ?? (preposition === "pe" && !target && /^\d/.test(destination) ? null : /\b(\d{1,2})\b()()/.exec(timed));
  let newStart: string | undefined;
  if (time && (time[2] || time[3] || Number(time[1]) >= 8)) newStart = clockTime(time[1], time[2] || undefined, time[3] || undefined);
  const kind = /\b(?:labs?|laborator\w*)\b/.test(source) ? "lab" : /\bseminar\w*\b/.test(source) ? "seminar"
    : /\b(class|classes)\b/.test(source) ? "class" : /\bpersonal\b/.test(source) ? "personal" : undefined;
  // "my meeting at 10" also says which one, and is not part of its name.
  const at = new RegExp(`\\b(?:from|at|ora)\\s+${CLOCK}\\b`);
  const said = at.exec(withoutDates(source));
  current ??= said ? clockTime(said[1], said[2], said[3]) : undefined;
  const title = withoutDates(source.replace(/^.*?\b(?:reschedule|move|muta|mut|reprogrameaza|reprogramez)\b/, "").replace(NOT_DATES, " "))
    .replace(at, "")
    .replace(/\b\d{1,2}[:.]\d{2}\b/g, "")
    .replace(/\b(?:my|an?|the|on|from|for|please|today|tomorrow|next|something|one|of|events?|classes|class|lab|seminar|un|o|eveniment\w*|personal|meu|mea|ora|laborator\w*|seminarul|maine|azi|astazi)\b/g, " ")
    .replace(/['’]s\b/g, "").replace(/[^a-z0-9 ]/g, " ");
  // "de" and "din" are filler around a title, but part of one such as "testul de sânge".
  const query = DAY_WORDS.reduce((rest, [pattern]) => rest.replace(pattern, ""), title).replace(/\s+/g, " ").trim()
    .replace(/^(?:(?:de|din)(?: |$))+|(?:(?:^| )(?:de|din))+$/g, "");
  const choose = (name: string, of = kind) =>
    runTool("choose_event_to_move", { from, title: name || undefined, kind: of, new_date: target, new_start: newStart }, ctx) as Any;
  let asked = query;
  let result = choose(asked);
  // "testul de sânge" also names the student's own "Test de sânge". Only their own events:
  // "test" alone would also find a course such as Test automation.
  if (!result.events?.length && /\btestul\b/.test(asked)) result = choose(asked = asked.replace(/\btestul\b/, "test"), "personal");
  // "ședința din cămin" also names "Ședință cămin".
  const bare = query.replace(/\b(?:de|din)\b/g, " ").replace(/\s+/g, " ").trim();
  if (!result.events?.length && !result.cannot_move_set_by_professor?.length && bare && bare !== query) result = choose(asked = bare);
  // "my Analiza matematica study block" is the student's own "Study: Analiza matematica (1/6)".
  const studied = query.replace(STUDY_BLOCK, " ").replace(/\s+/g, " ").trim()
    .replace(/^(?:(?:de|din)(?: |$))+|(?:(?:^| )(?:de|din))+$/g, "");
  if (!result.events?.length && !result.cannot_move_set_by_professor?.length && studied && studied !== query) result = choose(asked = studied, "personal");
  if (!result.events?.length) {
    const fixed = result.cannot_move_set_by_professor?.[0];
    if (fixed) return t.professor.set(fixed.set_by_professor);
    // Only when nothing was found: "studiu la bibliotecă" can also be the entry's own name.
    const meant = text.replace(STUDY_OF, "$1 de ");
    if (meant !== text) return movePicker(meant, ctx, locale);
    // With a "test" of their own in the calendar, the student may only need to name it better.
    return ASKS_EXAM.test(source) && !hasOwnTest(ctx.user.id) ? t.basic.fixedExam : t.basic.noMove;
  }
  // The current time, when it was said, picks among several matches.
  const starting = current === undefined ? [] : result.events.filter((e: Any) => e.start === formatMinutes(parseClock(current)!));
  const matches: Any[] = starting.length ? starting : result.events;
  const [only] = matches;
  // "to the 27th at 5pm", "pe 27 la 18": a day whose month was not said. The time on another day would be wrong.
  const loneDay = !target && /^(?:the )?(?:\d{1,2}(?:st|nd|rd|th)\b|(?:2[4-9]|3[01])\b(?![:.]))/.test(destination);
  if (matches.length === 1 && only.type === "personal" && !loneDay && (target || newStart) && (!time || newStart)) {
    const proposed = runTool("move_personal_event", { id: only.personal_event_id, new_date: target, new_start: newStart }, ctx) as Any;
    if (ctx.preview) {
      const p = ctx.preview;
      const day = formatDate(p.date, p.weekly ? { weekday: "long" } : undefined, locale);
      const reply = t.preview.review(p.title, t.preview.when(day, p.start, p.end, p.weekly));
      const clashes = (proposed.overlaps ?? []).map((e: Any) => `${e.title} (${e.start}–${e.end})`);
      return clashes.length ? `${reply} ${t.preview.overlaps(clashes.join(", "))}.` : reply;
    }
    // The slot might already be the current one. Keep its editor available.
    choose(asked, "personal");
  }
  return t.basic.pickEvent + " " + matches.slice(0, 3).map((e: Any) => `${e.title}, ${formatDate(e.date, { weekday: "short", day: "numeric", month: "short" }, locale)}, ${e.start}`).join(". ") + ".";
}

function line(e: Any, locale: Locale): string {
  const where = [e.room, e.building].filter(Boolean).join(", ");
  const label = e.kind && e.kind !== "exam" && e.kind !== "personal" ? kindLabel(e.kind, locale) : "";
  const detail = [label, e.assessment_title].filter(Boolean).join(": ");
  const by = e.set_by_professor ? ` · ${assistant[locale].cards.setBy(e.set_by_professor)}` : "";
  return `${e.end ? `${e.start}–${e.end}` : e.start} ${e.title}${detail ? ` (${detail})` : ""}${where ? ` — ${where}` : ""}${by}`;
}

export function askLocal(message: string, ctx: ToolContext): string {
  const q = fold(message);
  // A question with no telling word ("scrie-mi o poezie") is answered in the interface language.
  const ro = isRomanian(message, studentCourses(ctx.user)) || ((ctx.locale ?? ctx.user.locale) === "ro" && !looksEnglish(message));
  const locale = ro ? "ro" : "en";
  const { basic, professor, cards } = assistant[locale];
  const holidayLine = (h: PublicHoliday) => basic.holiday(formatDate(h.date, { day: "numeric", month: "long" }, locale), h.name);
  const t = (en: string, roText: string) => (ro ? roText : en);
  const now = nowLocal();

  // Which day is the question about?
  if (/\b(move|reschedule|muta|mut|reprogrameaza|reprogramez)\b/.test(q)) return movePicker(q, ctx, locale);
  const mentioned = mentionedDate(q, now.date);
  if (mentioned && !isDate(mentioned)) return basic.invalidDate;
  const date = mentioned ?? now.date;
  const dayNamed = !!mentioned;

  // A course mentioned by name or acronym, taken from the student's own timetable.
  const semester = currentSemester();
  const week = semester ? studentWeek(ctx.user, semester) : [];
  // An acronym that is also an everyday word ("AM" is "I have" in Romanian) only counts when typed in capitals.
  const capitals = new Set(message.split(/[^A-Za-z0-9]+/).filter((w) => w.length >= 2 && w === w.toUpperCase()));
  // "So when are my exams?" is not about the course SO.
  const spoken = capitals.has("SO") ? q : q.replace(/(^|[.!?,;]\s*|\b(?:and|ok|okay)\s+)so(?=,?\s+(?:when|what|where|which|how|who|do|does|am|is|are|did|will|can|i|my|tomorrow|today|then)\b)/g, "$1");
  const words = new Set(spoken.split(/[^a-z0-9]+/));
  const named = (abbr: string) => words.has(fold(abbr)) && (!EVERYDAY_WORDS.has(fold(abbr)) || capitals.has(abbr.toUpperCase()));
  const course = week.find((e) => (e.abbr && named(e.abbr)) || (fold(e.title).length > 4 && q.includes(fold(e.title))));
  // The question without the course's name, whose own words ("Test automation") are not the student's.
  const about = course ? [fold(course.title), fold(course.abbr ?? "")].reduce((rest, name) => (name ? rest.replace(new RegExp(`\\b${escaped(name)}\\b`, "g"), " ") : rest), q) : q;

  const weekRequest = !dayNamed && (NEXT_WEEK.test(q) || /\b(this week|saptamana (?:asta|aceasta))\b/.test(q));
  const weekStart = mondayOf(NEXT_WEEK.test(q) ? addDays(now.date, 7) : now.date);

  if (/\b(contacts?|contactele|colegi[il]?|friends?)\b/.test(q) && /\b(free|available|liber[aei]?|disponibil[ei]?)\b/.test(q)) {
    return t("In Contacts, choose “Plan a group event” and select the classmates whose calendars you want to compare.",
      "În Contacte, alege „Plănuiește o întâlnire” și selectează colegii ale căror orare vrei să le compari.");
  }
  if (/\b(missed|make.?up|lipsit|recuper[a-z]*)\b/.test(q) && /\b(labs?|laborator[a-z]*|seminar[a-z]*)\b/.test(q)) {
    return t("Open the missed lab or seminar in your timetable and choose “Find a make-up session” to see alternatives.",
      "Deschide în orar laboratorul sau seminarul la care ai lipsit și alege opțiunea de recuperare.");
  }
  if (/\b(study plan|plan (?:de |pentru )?(?:invatat|studiu|invatare))\b/.test(q)) {
    return t("Open Exams and choose the study planner to fit preparation around your classes.",
      "În Examene, deschide planul de învățare ca să găsești timp de pregătire între cursuri.");
  }

  // "What does semigrupă mean?" — answered from the glossary.
  const term = /\b(?:what does|what is an?|what is|ce inseamna|ce este|ce e)\s+(?:the\s+|un\s+|o\s+)?["„“”']?([a-z0-9 ./-]{1,30}?)["„“”']?(?:\s+mean)?\s*\??$/.exec(q)?.[1]?.trim();
  if (term) {
    // The word asked about is Romanian either way; the question's own wording decides the language.
    const inEnglish = /\b(what does|what is)\b/.test(q);
    const r = runTool("explain_term", { term }, { ...ctx, locale: inEnglish ? "en" : ro ? "ro" : "en" }) as Any;
    if (r.entries?.length) return `${r.entries[0].term}: ${r.entries[0].meaning} ${r.entries[0].details}`;
  }

  // The student's own events are deleted in the calendar. Hiding the course they are named after
  // would take its classes instead. "Hide the PC events" does mean its classes.
  const aboutAnEvent = () => /\b(?:event|eveniment|evenimentul)\b/.test(q)
    || (/\b(?:events|evenimente\w*)\b/.test(q) && !/\b(?:hide|ascun[dz]\w*)\b/.test(q)) || namesOwnEvent(q, ctx.user.id, course);

  // "How do I hide PC?" and "cum restaurez PC?" ask for the way, so nothing is changed. Other
  // things are removed elsewhere ("cum elimin un contact?").
  // A course is looked for among all of them: a hidden one is not in the week.
  const asksToRestore = ASKS_HOW_TO_RESTORE.exec(q);
  if (asksToRestore && !ASKS_EXAM.test(about)) {
    // What the question names: inside the verb ("bring my bag back") and after it.
    const object = asksToRestore[1].replace(/^\S+|(?:back|again|inapoi|la loc)$/g, "") + q.slice(asksToRestore.index + asksToRestore[0].length);
    if (course || HIDEABLE.test(q) || RESTORABLE.test(q) || NOTHING_NAMED.test(object)
      || studentCourses(ctx.user).some((c) => words.has(fold(c.abbr ?? "")) || fold(c.title).split(/[^a-z0-9]+/).some((part) => part.length >= 4 && words.has(part)))) {
      return basic.howToRestore;
    }
  }
  if (ASKS_HOW_TO_HIDE.test(q) && !ASKS_EXAM_OR_SESSION.test(about)) {
    if (aboutAnEvent()) return basic.deleteEvent;
    if (course || HIDEABLE.test(q)) return basic.howToHide;
  }

  // Hiding and restoring come before the weekly lab listing, which also answers to "lab".
  // "Did the professor drop the lab?" asks about a change and does not request one.
  if ((/\b(hide|remove|drop|ascunde|scoate|sterge|elimina)\b/.test(q) || ASKS_YOU_TO_HIDE.test(q))
    && !/^(?:did|does|has|is|was|why|de ce)\b/.test(q) && !ASKS_EXAM_OR_SESSION.test(about)
    && !/\b(?:don['’]?t|do not|never|nu)\s+(?:hide|remove|drop|ascunde|scoate|sterge|elimina)\b/.test(q)) {
    if (aboutAnEvent()) return basic.deleteEvent;
    // "The lab, not the seminar", "SO except the lab": what follows these is left alone.
    const exception = /\b(?:except|without|fara|mai putin|in afara de|(?:not|nu)(?!\s+(?:hide|remove|drop|ascunde|scoate|sterge|elimina)\b))\b(.*)/.exec(about)?.[1] ?? "";
    const kindsIn = (text: string) => KIND_WORDS.filter(([re]) => re.test(text)).map(([, kind]) => kind);
    const spared = kindsIn(exception);
    // "The lab of the PC course" names the lab; "the lecture and the lab" names both.
    const mentionedKinds = kindsIn(spared.length ? about.replace(exception, " ") : about);
    let kinds = mentionedKinds.length > 1 && !/\b(?:and|si)\b/.test(about) ? mentionedKinds.filter((kind) => kind !== "course") : mentionedKinds;
    if (spared.length) {
      const all = kinds.length ? kinds : [...new Set(week.filter((e) => e.title === course?.title).map((e) => e.kind))];
      kinds = (all as typeof spared).filter((kind) => !spared.includes(kind));
    }
    // With everything named also excepted there is nothing to hide.
    if (course && !(spared.length && !kinds.length)) {
      const day = DAY_WORDS.find(([{ source }]) => new RegExp(`\\b(?:on|de|pe)\\s+${source}|${source}['’]s\\b`).test(q))?.[1];
      const results = (kinds.length ? kinds : [undefined]).map((kind) => runTool("hide_class", { course: course.title, kind, weekday: day, language: locale }, ctx) as Any);
      const hidden = results.flatMap((r) => r.hidden ?? []);
      const kept = results.flatMap((r) => r.kept_because_a_professor_set_a_session ?? r.kept ?? []);
      if (!hidden.length) {
        const [first] = results;
        return first.set_by_professor ? professor.set(first.set_by_professor) : t(first.error, "Nu am găsit o asemenea oră în orarul tău.");
      }
      return t(`Hidden from your timetable: ${hidden.join("; ")}. Say "restore ${course.abbr ?? course.title}" to undo.`, `Am ascuns din orarul tău: ${hidden.join("; ")}. Spune „restaurează ${course.abbr ?? course.title}" pentru a reveni.`)
        + (kept.length ? ` ${professor.kept(kept.map((k: Any) => k.class).join(", "))}` : "");
    }
  }
  // "Anulează" only undoes what it says it does: "anulează cursul" is not a request to bring classes back.
  const restore = /\b(?:restore|undo|reset|restaureaza|reseteaza|restabileste|anuleaza(?=\s+(?:(?:toate|tot|ultim\w+)\s+)?(?:modificar|schimbar|mutar|ascunder)\w*|\s+(?:tot|toate)\b))\b(.*)/.exec(q);
  // Nor is "did you restore PC?" a request, or a how-to question about something else.
  if (restore && !asksToRestore && !/^(?:did|does|has|is|was|why|de ce)\b/.test(q) && !ASKS_EXAM.test(about)) {
    // What is left once the words around a course's name are gone; nothing left means everything.
    const which = restore[1].replace(/[?!.,;]+/g, " ").replace(/\b(?:please|te rog|va rog|hidden|ascuns\w*)\b/g, " ").replace(/\s+/g, " ").trim()
      .replace(/^(?:(?:all|everything|tot|toate|my|the|for|of|to|lab\w*|laborator\w*|seminar\w*|lecture|class(?:es)?|curs(?:ul|uri|urile|ului)?|modificar\w*|schimbar\w*|mutar\w*|ascunder\w*|de|la|pentru|din)(?: |$))+/, "")
      .replace(/(?:(?:^| )(?:labs?|laborator\w*|seminar\w*|lecture|class(?:es)?|course|meu|mea|mele|mei|again|back|inapoi))+$/, "");
    const all = !which || /^(?:orar\w*|orele|ore|classes|timetable|schedule|changes)$/.test(which);
    const r = runTool("restore_class", { course: all ? undefined : course?.title ?? which }, ctx) as Any;
    if (r.needs_confirmation) ctx.choices = [
      { label: basic.restore, reply: t("Yes", "Da") }, { label: basic.keep, reply: t("No", "Nu") },
    ];
    // A name that fits several changed courses is asked about too, naming them.
    return r.needs_confirmation ? (all ? basic.restoreAll : r.needs_confirmation) : basic.restored(r.restored);
  }

  // Said so here, or "add gym on Friday" would be answered with Friday's schedule.
  if (ASKS_TO_ADD.test(about) && !/^(?:did|does|has|is|was|why|de ce|what (?:did|does|has))\b/.test(q) && !NOT_AN_EVENT.test(q)) return basic.cannotAdd;

  // "Do I have lab this week?" and "is it an odd week?" — the classic first-year questions.
  if (/\b(lab|labs|laborator|laboratoare|laboratorul|seminar|seminare|odd|even|para|impara|paritate|what week|week is it|ce saptamana|a cata saptamana)\b/.test(q) && !ASKS_EXAM.test(q)) {
    const nextWeek = NEXT_WEEK.test(q);
    const labsOnly = /\b(lab|labs|laborator|laboratoare|laboratorul)\b/.test(q);
    // At the weekend, once this week's sessions are over, "do I have lab?" is about the week ahead,
    // as on the home page's card.
    const ahead = !nextWeek && !dayNamed && practicalsToShow(ctx.user, now, locale).upcoming;
    const r = runTool("labs_this_week", { date: nextWeek || ahead ? addDays(mondayOf(now.date), 7) : date, course: course?.title, kinds: labsOnly ? ["lab"] : undefined }, { ...ctx, locale }) as Any;
    if (!r.error) {
      const when = (e: Any) => `${formatDate(e.date, { weekday: "long", day: "numeric", month: "long" }, ro ? "ro" : "en")} ${e.start}–${e.end}${e.room ? `, ${e.room}` : ""}`;
      const head = r.teaching_week
        ? t(`Teaching week ${r.teaching_week}, an ${r.parity} week.`, `Săptămâna ${r.teaching_week}, ${r.parity === "odd" ? "impară" : "pară"}.`)
        // A lab moved or added into a break or the session is listed below, not denied.
        : (r.takes_place as Any[]).length ? t("No regular classes that week.", "În săptămâna aceea nu sunt ore obișnuite.")
          : t("There are no classes that week.", "În săptămâna aceea nu sunt ore.");
      const running = (r.takes_place as Any[]).map((e) => `• ${e.title} (${e.kind}) — ${when(e)}${e.set_by_professor ? ` · ${cards.setBy(e.set_by_professor)}` : ""}`);
      const changed = (w: Any) => w.cancelled ? professor.cancelled(w.by)
        : professor.moved(w.by, `${formatDate(w.new_date, { weekday: "long", day: "numeric", month: "long" }, locale)} ${w.new_start}`);
      const skipped = (r.not_this_week as Any[]).map((e) => {
        const set: Any[] = e.weeks_set_by_professor ?? [];
        const here = set.find((w) => mondayOf(w.date) === r.week.slice(0, 10));
        if (here) return `• ${e.course} (${e.kind}): ${changed(here)}`;
        const later = set.find((w) => !w.cancelled && e.next_on.endsWith(w.new_date));
        // next_on is the model's data: "Wednesday 2026-12-02", or a sentence when nothing is left.
        const date = /\d{4}-\d{2}-\d{2}/.exec(e.next_on)?.[0];
        const next = date && formatDate(date, { weekday: "short", day: "numeric", month: "short" }, locale);
        const when = next
          ? t(`next on ${next}`, `următorul: ${next}`)
          : t("finished for this semester", "s-a încheiat pentru acest semestru");
        return `• ${e.course} (${e.kind}) — ${t(`not this week; ${e.runs}; ${when}`, `nu săptămâna aceasta; ${when}`)}${later ? ` (${changed(later)})` : ""}`;
      });
      return [
        ...(ahead ? [t("This week's classes are over. Next week:", "Orele din săptămâna aceasta s-au terminat. Săptămâna viitoare:")] : []),
        head,
        ...(r.holidays as PublicHoliday[]).map(holidayLine),
        running.length ? t("Taking place:", "Se țin:") : t("Nothing takes place.", "Nu se ține nimic."),
        ...running,
        ...(skipped.length ? [t("Not this week:", "Nu se țin săptămâna aceasta:"), ...skipped] : []),
      ].join("\n");
    }
  }

  if (ASKS_EXAM_OR_SESSION.test(q)) {
    // The first whole word after "exam", "la", "for" and the like that can name a course.
    const courseHint = [...q.matchAll(EXAM_HINT)].find(({ 1: lead, 2: word, index }) => !NOT_A_COURSE.test(word) && !DAY_WORDS.some(([re]) => re.test(word))
      && (!EVERYDAY_WORDS.has(word) || capitals.has(word.toUpperCase()))
      && ((LEADS_TO_COURSE.test(lead) && AFTER_EXAM.test(q.slice(0, index))) || namesCourse(word, ctx.user)))?.[2];
    const r = runTool("find_exams", {
      course: course?.title ?? courseHint,
      from: weekRequest ? weekStart : dayNamed ? date : undefined,
      to: weekRequest ? addDays(weekStart, 6) : dayNamed ? date : undefined,
      next_only: !weekRequest && /\b(next|urmatorul|urmator|urmatoarea)\b/.test(q),
    }, ctx) as Any;
    // The session's own dates are in the academic calendar, whether or not exams are published yet.
    const long = (d: string) => formatDate(d, { day: "numeric", month: "long", year: "numeric" }, locale);
    const session = semester?.examStart && semester.examEnd && /\b(sesiune|sesiunea|session)\b/.test(q)
      ? t(`The exam session runs from ${long(semester.examStart)} to ${long(semester.examEnd)}. `, `Sesiunea de examene ține din ${long(semester.examStart)} până în ${long(semester.examEnd)}. `) : "";
    if (!r.count) {
      return session + t(
        "I couldn't find a scheduled exam or test for that yet. Faculties publish the session calendar closer to the exam period, so check again later.",
        "Nu am găsit încă un examen sau test programat. Facultățile publică programarea mai aproape de sesiune, așa că merită să verifici din nou mai târziu.",
      );
    }
    const list = (r.exams as Any[]).slice(0, 6).map((x) => `${x.kind === "test" ? `${kindLabel("test", locale)}: ` : ""}${x.course}${x.assessment_title ? `, ${x.assessment_title}` : ""}${examAudience(x.for, locale) ? ` (${examAudience(x.for, locale)})` : ""}: ${formatDate(x.date, undefined, locale)} ${x.end ? `${x.start}–${x.end}` : x.start}, ${[x.room, x.building].filter(Boolean).join(", ") || t("room not set", "sala nestabilită")}${x.set_by_professor ? ` · ${cards.setBy(x.set_by_professor)}` : ""}`);
    const head = (r.exams as Any[]).some((x) => x.kind === "test")
      ? t(`I found ${r.count} test(s) and exam(s):`, `Am găsit ${r.count} test(e) și examen(e):`)
      : t(`I found ${r.count} exam(s):`, `Am găsit ${r.count} examen(e):`);
    return `${session}${head}\n${list.join("\n")}`;
  }

  const where = WHERE.exec(q);
  if (where) {
    const unknown = t("I don't know where that is. Try a room code such as A204, or a faculty name.", "Nu știu unde este. Încearcă un cod de sală, de exemplu A204, sau numele unei facultăți.");
    // What is asked about: the words after the question, else a room named before it ("sala B2, cum ajung?").
    const object = q.slice(where.index + where[0].length).replace(/[?!.,;:]+/g, " ")
      .replace(/\b(?:from here|from my location|de aici|please|pls|te rog|va rog|now|acum)\b/g, " ").replace(/\s+/g, " ").trim()
      // "a" and "an" are articles only before something: "corp A" is a building.
      .replace(/^(?:(?:to|la|spre|catre|pana la|in|pe|for|the|my|sala|room|building|cladirea|corpul)(?: |$)|(?:a|an) )+/, "")
      .replace(/ building$/, "");
    // The same words without the day and the filler, to see whether only "my class" is left of them.
    const bare = DAY_WORDS.reduce((rest, [re]) => rest.replace(re, " "), withoutDates(object))
      .replace(/\b(?:today|tonight|tomorrow|azi|astazi|maine|on time|la timp|on|pe|de|la|my)\b/g, " ").replace(/\s+/g, " ").trim();
    const there = !object || THERE.test(bare);
    // "my class tomorrow", "cum ajung la curs joi": that day's class, not the next one.
    const later = dayNamed && date !== now.date;
    // A course on its own ("my PC lecture") means where its next session is.
    const ofCourse = course && !about.slice(about.search(WHERE)).replace(WHERE, " ")
      .replace(/\b(?:to|la|spre|for|the|a|an|my|next|de|al|following|urmato\w*|class|classes|lecture|lab\w*|laborator\w*|seminar\w*|curs\w*|ora|materia)\b|[^a-z0-9]+/g, " ").trim();
    let destination = there ? /\b(?:sala|room|to|la|spre)\s+([a-z]{0,5}\s?\d{1,4}[a-z]{0,2})\b/.exec(q)?.[1] ?? "next" : object;
    let session = "";
    // A time alone reads as today's: any other day is named, with its date from a week ahead.
    const on = (day: string) => day === now.date ? "" : day < addDays(now.date, 7) ? `${dayName(weekday(day), locale)} `
      : `${capitalize(formatDate(day, undefined, locale))}, `;
    const none = t("I don't see a class or exam with a room coming up.", "Nu văd nicio oră sau examen cu sală care să urmeze.");
    if (ofCourse || (later && there && destination === "next")) {
      const kind = KIND_WORDS.find(([re]) => re.test(about))?.[1];
      // A year ahead when no day was named: the next one can be past a long break.
      const upcoming = eventsBetween(ctx.user, later ? date : now.date, later ? date : addDays(now.date, 365)).filter((e) => e.type === "class"
        && (!ofCourse || e.title === course.title) && (e.date > now.date || e.endMin > now.minutes));
      // "curs" is any class as well as a lecture: a lecture if there is one.
      const next = upcoming.find((e) => !kind || e.kind === kind) ?? (kind === "course" && !ofCourse ? upcoming[0] : undefined);
      if (!next && !later) return none;
      if (!next?.room) return unknown;
      destination = next.room;
      session = `${next.title}, ${on(next.date)}${formatMinutes(next.startMin)}`;
    }
    let r = runTool("get_directions", { destination }, ctx) as Any;
    // "B418 for PC": the room is what comes before "for".
    const [room] = destination.split(/ (?:for|pentru) /);
    if (r.position_is_guessed && room !== destination && ROOM_CODE.test(room)) r = runTool("get_directions", { destination: (destination = room) }, ctx) as Any;
    if (r.none_coming_up) return none;
    // Anything unrecognised is placed in the student's own faculty, which only a room's code justifies.
    if (r.error || (r.position_is_guessed && destination !== "next" && !ROOM_CODE.test(destination))) return unknown;
    const what = session || (r.event ? `${r.event.title}, ${on(r.event.date)}${r.event.start}` : "");
    const head = what ? `${what} — ` : "";
    const place = `${r.position_is_guessed ? t("probably ", "probabil ") : ""}${r.destination}`;
    if (!r.location_shared) {
      return `${head}${place}${r.address ? `, ${r.address}` : ""}. ${t("Tap the location button and ask again for travel time.", "Apasă butonul de locație și întreabă din nou pentru durata drumului.")}`;
    }
    const opts = (r.options as Any[]).map((o) => `${o.how} ~${o.minutes} min`).join("; ");
    return `${head}${r.summary} ${opts}.${r.leave_by ? ` ${t("Leave by", "Pleacă până la")} ${r.leave_by}.` : ""}`;
  }

  if (/\b(free|gap|gaps|liber|libera|libere|fereastra|ferestre)\b/.test(q)) {
    const group = /\b(?:group|grupa|grupei)\s+([a-z0-9. ]{1,30})/i.exec(message)?.[1]?.trim();
    const from = weekRequest && weekStart > now.date ? weekStart : date;
    const to = weekRequest ? addDays(weekStart, 6) : dayNamed ? date : addDays(now.date, 4);
    const r = runTool("find_free_slots", { from, to, group }, ctx) as Any;
    if (r.error) return r.error;
    const slots = (r.free as Any[]).slice(0, 8).map((s) => `${formatDate(s.date, undefined, locale)}: ${s.start}–${s.end}`);
    if (!slots.length) return t("No free slot of an hour or more in that period.", "Nu există nicio fereastră de cel puțin o oră în perioada aceea.");
    return `${t(`Free time for ${r.for}:`, `Timp liber pentru ${r.for === "you" ? "tine" : r.for}:`)}\n${slots.join("\n")}`;
  }

  if (/^(yes|da|no|nu)[.!\s]*$/.test(q.trim())) {
    const previous = getDb().select({ content: chatMessages.content }).from(chatMessages)
      .where(and(eq(chatMessages.userId, ctx.user.id), eq(chatMessages.role, "assistant"))).orderBy(desc(chatMessages.id)).limit(1).get();
    const asked = ctx.awaiting?.tool === "restore_class" ? ctx.awaiting.args : undefined;
    if (asked || previous?.content === assistant.en.basic.restoreAll || previous?.content === assistant.ro.basic.restoreAll) {
      if (/^(no|nu)/.test(q.trim())) return assistant[q.trim().startsWith("nu") ? "ro" : "en"].basic.kept;
      const lang = q.trim().startsWith("da") ? "ro" : "en";
      const r = runTool("restore_class", { ...asked, confirmed: true }, ctx) as Any;
      // Asked too long ago, or about other changes than there are now: ask again.
      if (r.needs_confirmation) {
        const { basic } = assistant[lang];
        ctx.choices = [{ label: basic.restore, reply: lang === "ro" ? "Da" : "Yes" }, { label: basic.keep, reply: lang === "ro" ? "Nu" : "No" }];
        return asked?.course ? r.needs_confirmation : basic.restoreAll;
      }
      return assistant[lang].basic.restored(r.restored);
    }
  }
  if (/\b(next|now|urmator|urmatoarea|urmatoare|urmeaza|acum)\b/.test(q) && !dayNamed && !weekRequest) {
    const r = runTool("get_next_event", {}, ctx) as Any;
    const parts: string[] = [];
    if (r.current) parts.push(`${t("Now:", "Acum:")} ${line(r.current, locale)}`);
    if (r.next) parts.push(`${t("Next:", "Urmează:")} ${r.next.date === now.date ? "" : `${dayName(weekday(r.next.date), locale)} `}${line(r.next, locale)}`);
    return parts.join("\n") || t("Nothing coming up in the next two weeks.", "Nu ai nimic programat în următoarele două săptămâni.");
  }

  if (dayNamed || weekRequest || /\b(schedule|timetable|classes|orar|orarul|cursuri|ore)\b/.test(q)) {
    const from = weekRequest ? weekStart : date;
    const to = weekRequest ? addDays(from, 6) : date;
    const r = runTool("get_schedule", { from, to, language: locale }, ctx) as Any;
    const label = weekRequest ? formatDateRange(from, to, locale) : formatDate(date, undefined, locale);
    const lines = (r.events as Any[]).map((e) => weekRequest ? `${dayName(weekday(e.date), locale)} ${line(e, locale)}` : line(e, locale));
    if (r.holidays.length) return [...(r.holidays as PublicHoliday[]).map(holidayLine), ...lines].join("\n");
    if (!r.events.length) return t(`Nothing scheduled on ${label}.`, `Nu ai nimic programat ${label}.`);
    return `${label}:\n${lines.join("\n")}`;
  }

  return t(
    `I can answer: "What do I have tomorrow?", "What's next?", "Do I have lab this week?", "Where is my exam?", "When am I free on ${DAY_NAMES[weekday(addDays(now.date, 1))]}?", "When is group TI 3.2 free?", "How do I get to room A204?", "What does semigrupă mean?", "Move an event" and "Hide <course>". For other free-form questions and planning, an administrator can add a Gemini or Claude API key.`,
    `Pot răspunde la: „Ce am mâine?”, „Ce urmează?”, „Am laborator săptămâna aceasta?”, „Unde am examenul?”, „Când sunt liber?”, „Când e liberă grupa TI 3.2?”, „Cum ajung la sala A204?”, „Ce înseamnă semigrupă?”, „Mută un eveniment” și „Ascunde <materia>”. Pentru alte întrebări libere și planificare, un administrator poate adăuga o cheie API Gemini sau Claude.`,
  );
}
