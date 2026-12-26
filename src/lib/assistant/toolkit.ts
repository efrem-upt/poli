import "server-only";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { courseEvents } from "@/db/schema";
import { assistant } from "@/i18n/messages/assistant";
import { common } from "@/i18n/messages/common";
import { changesBySession, groupsOfEntries, outranks, teachingRows, type ClassChange } from "../class-changes";
import type { ChecklistEdit } from "../guide-checklist";
import type { Locale } from "@/i18n/config";
import type { User } from "../auth";
import type { LatLng } from "../directions";
import { meetingsOf } from "../meetings";
import { courseChoices, currentSemester, type CalEvent, type WeekEntry } from "../schedule";
import { DAY_NAMES, addDays, capitalize, formatDate, formatMinutes, nowLocal, weekday } from "../time";
import type { AssistantChoice, AssistantLink, StoredPreview } from "./choices";
import type { PendingConfirmation } from "./confirm";
import { exactCourseMatcher, type CourseName } from "./course-match";
import type { ReplyCard } from "./reply-card";

/** Types and small parsers shared by every group of assistant tools. */

export interface ToolContext {
  user: User;
  /** Origin of the student's app for a shareable campus route. */
  origin?: string;
  checklist?: string[];
  checklistEdits?: ChecklistEdit[];
  /** Browser geolocation, when the student has shared it. */
  location: LatLng | null;
  /** Set by a handler that changed the student's data, so the UI can refresh. */
  changed: boolean;
  /** Interface language: for texts a tool writes into the calendar and for the pages it links to. */
  locale?: Locale;
  /** The displayed quick answer a spoken ordinal refers to. */
  pickedReply?: string;
  /** A provider can confirm only the saved preview preceding this user turn. */
  confirmPreview?: (proposal: StoredPreview) => string | undefined;
  /** What the reply before this message asked the student to confirm (see `confirm.ts`). */
  awaiting?: PendingConfirmation;
  /** The effect the student's own message said yes to. Set from the request only, and good for one run. */
  approved?: string;
  /** The effect already run on that yes. */
  ran?: string;
  /** An action held back in this turn: the reply shows it and the student's next message can approve it. */
  pending?: PendingConfirmation;
  /** Courses whose class changes were undone by name in this turn (see restore_class). */
  restoredCourses?: string[];
  acceptedId?: number;
  savedReply?: string;
  /** Where email_calendar sent the calendar in this turn. */
  emailedTo?: string;
  /** Tappable choices to show under the reply (set by show_choices). */
  choices?: AssistantChoice[];
  /** Result selected for display in this turn. */
  card?: ReplyCard;
  /** A proposed calendar change to preview for the student (set by add/move without `confirmed`). */
  preview?: StoredPreview;
  /** Buttons under the reply that open a page of the app. */
  links?: AssistantLink[];
  /** Set by open_page: the browser goes to this in-app address once the reply is shown. */
  open?: string;
  /** Set by set_language: the browser switches the interface to this language. */
  setLocale?: Locale;
}

export interface AssistantTool {
  name: string;
  description: string;
  input_schema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  /** Returns the result, or a promise of it for tools that do I/O (such as sending e-mail). */
  run(input: Record<string, unknown>, ctx: ToolContext): unknown;
}

export const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
export const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const calendarDate = z.iso.date();
export const isDate = (v: unknown): v is string => calendarDate.safeParse(v).success;

/** A list of non-empty strings; a single string counts as a list of one. */
export function strList(v: unknown): string[] {
  if (typeof v === "string") return v.trim() ? [v.trim()] : [];
  return Array.isArray(v) ? v.flatMap((x) => (typeof x === "string" && x.trim() ? [x.trim()] : [])) : [];
}

export function parseClock(v: unknown): number | undefined {
  const m = typeof v === "string" ? /^(\d{1,2})(?::(\d{2}))?$/.exec(v.trim()) : null;
  if (!m) return undefined;
  if (Number(m[2] ?? 0) > 59) return undefined;
  const minutes = +m[1] * 60 + +(m[2] ?? 0);
  return minutes >= 0 && minutes <= 24 * 60 ? minutes : undefined;
}

export const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
/** Folded words between spaces, so that `includes` finds whole words only. */
export const words = (s: string) => ` ${fold(s).split(/[^a-z0-9]+/).filter(Boolean).join(" ")} `;

/**
 * Whether the title of the student's own entry ("Study: Analiză matematică (1/6)", "PC tutoring") names
 * what the query means: its words, or the full name of the course it names exactly. Whole words only:
 * "AM" is not inside "Programare".
 */
export function ownEntryNamed(query: string, known: readonly CourseName[]): (title: string) => boolean {
  const course = exactCourseMatcher(query, known);
  const phrases = [query, ...(course ? known.filter(course).map((c) => c.title) : [])].map(words);
  return (title) => phrases.some((phrase) => words(title).includes(phrase));
}

/** A date as the model should read it back: "Wednesday 2026-11-25". */
export const dated = (date: string) => `${DAY_NAMES[weekday(date)]} ${date}`;
export const span = (startMin: number, endMin: number) => `${formatMinutes(startMin)}–${formatMinutes(endMin)}`;

/** Keep stored labels on one line when quoting them in model context. */
export function modelText(value: string, limit = 254): string {
  return Array.from(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/gu, " ").trim()).slice(0, limit).join("");
}

const textLimits: Record<string, number> = {
  name: 80, title: 120, location: 120, room: 120, assessment_title: 120, set_by_professor: 80,
  note: 1024, hint: 1024, details: 1024, why: 1024, needs_confirmation: 1024, no_longer_waiting: 1024,
  link: 8192, maps_url: 8192, subscription_link: 8192,
};

/** Apply the same text boundary to nested results and errors from all tool providers. */
export function modelResult(value: unknown, key = ""): unknown {
  if (typeof value === "string") return modelText(value, textLimits[key]);
  if (Array.isArray(value)) return value.map((item) => modelResult(item, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, modelResult(item, field)]));
  }
  return value;
}

/** The chat time editor can represent one timed day, including an end at midnight. */
export function canMovePersonalInChat(interval: NonNullable<CalEvent["personalEditor"]>["interval"], pattern: boolean) {
  if (pattern) return false;
  if (!interval) return true;
  return !interval.allDay && (interval.endDate === interval.date
    || (interval.endMin === 0 && interval.endDate === addDays(interval.date, 1)));
}

/** What a professor has set, from today on, for one weekly class of the student. */
export function professorWeeks(userId: string, e: WeekEntry): ClassChange[] {
  const today = nowLocal().date;
  const groups = groupsOfEntries([e.entryId]).get(e.entryId) ?? new Set([e.groupId]);
  const rows = [...changesBySession(teachingRows([...groups], userId).changes).values()]
    .filter((c) => c.courseKey === e.courseKey && c.kind === e.kind && (c.date >= today || (!c.cancelled && c.newDate >= today)));
  const meetings = meetingsOf(getDb(), rows);
  // One per date: two groups' rows can name the same meeting, and one outranks the other.
  const winners = new Map(rows.filter((c) => meetings.get(c.id)!.includes(e.entryId)).sort(outranks).map((c) => [c.date, c]));
  return [...winners.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** How the model is told about one of those dates. */
export const weekSet = (c: ClassChange) => ({
  date: c.date,
  weekday: DAY_NAMES[weekday(c.date)],
  by: c.professor ?? "the professor",
  ...(c.cancelled ? { cancelled: true } : {
    new_date: c.newDate, new_weekday: DAY_NAMES[weekday(c.newDate)], new_start: formatMinutes(c.newStartMin), new_end: formatMinutes(c.newEndMin),
    ...(c.room ? { new_room: c.room } : {}),
  }),
});

/** Students cannot move, hide or override what a professor set. */
export function professorRefusal(professor: string | null | undefined, locale: Locale = "en") {
  const name = professor ?? common[locale].time.aProfessor;
  return {
    error: `${capitalize(name)} set this class, so the student cannot move, hide or override it. Nothing was changed. If the time does not work, they should talk to the professor.`,
    set_by_professor: name,
  };
}

/** Said next to a weekly change: the dates it does not reach, because a professor set them. */
export function weeksNote(result: unknown, locale: Locale): string | undefined {
  const weeks = (result as { weeks_set_by_professor?: Array<{ date: string }> } | undefined)?.weeks_set_by_professor;
  if (!weeks?.length) return undefined;
  const dates = weeks.slice(0, 5).map((w) => formatDate(w.date, { day: "numeric", month: "long" }, locale)).join(", ");
  return assistant[locale].professor.weeks(weeks.length > 5 ? `${dates}, …` : dates);
}

/** The professor's own name for a test or exam they added. */
const assessmentTitle = (id: number) =>
  getDb().select({ title: courseEvents.title }).from(courseEvents).where(eq(courseEvents.id, id)).get()?.title;

/** What the model is told about one calendar event. */
export function brief(e: CalEvent) {
  const editor = e.personalEditor;
  const canMove = !e.setByProfessor && (e.type === "class" ? !e.occurrence : e.type === "personal" && !e.privateCalendarEdit
    && canMovePersonalInChat(editor?.interval, !!editor?.pattern));
  return {
    type: e.type,
    kind: e.kind,
    title: e.title,
    date: e.date,
    weekday: DAY_NAMES[weekday(e.date)],
    start: formatMinutes(e.startMin),
    end: e.endMin === e.startMin ? null : formatMinutes(e.endMin),
    room: e.room,
    building: e.place?.name ?? null,
    // "probably …" is for a building that is a guess, not for one whose map pin is approximate.
    ...(e.place?.guessed ? { approximate: true } : {}),
    ...(e.campusRoom ? { campus_room: e.campusRoom } : {}),
    address: e.place?.address ?? null,
    teacher: e.teacher,
    note: e.note,
    ...(e.assessmentId != null ? { assessment_title: assessmentTitle(e.assessmentId) } : {}),
    ...(e.setByProfessor ? { set_by_professor: e.setByProfessor } : {}),
    ...(e.individual ? { only_this_student: true } : {}),
    // Lets the assistant name exactly which of the student's own events to move or delete.
    ...(e.personalId != null ? { personal_event_id: e.personalId } : {}),
    ...(canMove ? {
      move: { occurrence: e.id, scope: !e.recurring ? "once" : e.type === "personal" ? "series" : "choose" },
    } : {}),
    ...(e.attendance ? { attendance: e.attendance } : {}),
  };
}

/** Every course of the student, followed or not, hidden or not: what a course name can mean. */
export function studentCourses(user: User): CourseName[] {
  const semester = currentSemester();
  return semester ? courseChoices(user, semester).map((c) => ({ title: c.name, abbr: c.abbr })) : [];
}

/** What the tools already did in a turn whose engine then gave no proper answer, for the student to read. */
export function doneSoFar(ctx: ToolContext): string | undefined {
  const t = assistant[ctx.locale ?? "en"].api;
  const changed = ctx.changed || ctx.setLocale || ctx.checklistEdits?.length;
  const done = [ctx.emailedTo && t.emailed(ctx.emailedTo), ctx.savedReply ?? (changed ? t.interrupted : undefined)].filter(Boolean);
  return done.length ? done.join(" ") : undefined;
}

/** Adds a button under the reply that opens an in-app page. */
export function addLink(ctx: ToolContext, label: string, href: string) {
  ctx.links = [...(ctx.links ?? []).filter((l) => l.href !== href), { label, href }].slice(-3);
}
