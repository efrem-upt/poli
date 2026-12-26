import "server-only";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { examAudience, examSitting } from "./exam-audience";
import { getDb } from "@/db";
import { calendarFeedRevisions, googleEventLinks, googleExceptions, personalEvents, users } from "@/db/schema";
import { DEFAULT_LOCALE, type Locale } from "@/i18n/config";
import { common } from "@/i18n/messages/common";
import { settings } from "@/i18n/messages/settings";
import { sponsoredNote } from "@/i18n/messages/sponsored";
import type { User } from "./auth";
import type { CalendarTime, CalendarTiming } from "./calendar-types";
import { calendarSlices, campusDate, hasOccurrence, instant, personalTimes, timingOf } from "./calendar-timing";
import { isProfessorUid } from "./class-changes";
import { localFields } from "./google-event";
import { googleHiddenClasses, instanceText } from "./google-schedule";
import { sharedEventsFor } from "./group-events";
import { isPublicHoliday } from "./holidays";
import { isKeptWeek, keptSlot } from "./kept-weeks";
import { kindLabel } from "./kinds";
import { EVENT_NOTICE_MINUTES } from "./notification-timing";
import {
  currentSemester, examsForUser, extraSessions, occurrenceMoves, placeResolver, professorChanges, replacedKey,
  savedSponsoredEvents, studentWeek, type Semester,
} from "./schedule";
import { TIME_ZONE, addDays, describeWeeks, formatDate, isDatedMeeting, mondayOf, termEnd, weekEnd, weekMatches, weekday } from "./time";
import { isUptSubscriber, matchingUptEvents } from "./upt-events";

/**
 * Calendar-neutral description of a student's timetable, shared by the .ics feed and
 * the Google Calendar sync. Weekly classes become one recurring item whose exceptions
 * remove holidays and the weeks an odd/even-week class does not run.
 */
export interface ExportItem {
  uid: string;
  calendarTiming?: CalendarTiming;
  excludedStarts?: CalendarTime[];
  /** Mondays of the weeks in which a professor's change replaces this series. */
  replacedWeeks?: string[];
  /** Mondays of the weeks the student moved in Poli for that week only. */
  movedWeeks?: string[];
  title: string;
  description: string;
  location: string;
  /** First occurrence. */
  date: string;
  startMin: number;
  endMin: number;
  /** Weekly recurrence until this date (inclusive), skipping `exdates`. */
  until?: string;
  exdates?: string[];
  /** Reminders, in minutes before the start. */
  alarms?: number[];
  transparent?: boolean;
}

/** Exams remind a day and two hours before, so phones alert even with the app closed. */
export const EXAM_ALARMS = [1440, 120];

/** Kinds named in parentheses after a class title; "other" gets no label. */
const LABELLED_KINDS = new Set(["course", "seminar", "lab", "project"]);

function recurring(semester: Semester, day: number, weeks: string): { first: string; until: string; exdates: string[] } | null {
  if (isDatedMeeting(weeks)) {
    const first = addDays(mondayOf(weeks), day - 1);
    return isPublicHoliday(first) ? null : { first, until: first, exdates: [] };
  }
  const dates = semester.weeks
    .map((monday, i) => ({ date: addDays(monday, day - 1), week: i + 1 }))
    .filter((d) => weekMatches(weeks, d.week) && d.date >= semester.startDate && d.date <= weekEnd(semester.endDate))
    .map((d) => d.date);
  const wanted = new Set(dates.filter((date) => !isPublicHoliday(date)));
  if (!wanted.size) return null;
  const first = dates[0];
  const until = dates[dates.length - 1];
  const exdates: string[] = [];
  for (let d = first; d <= until; d = addDays(d, 7)) if (!wanted.has(d)) exdates.push(d);
  return { first, until, exdates };
}

/**
 * The student's calendar as export items. Titles and descriptions are in `locale`: the
 * account's language when it has one, else English (callers serving a request pass the
 * request's language).
 */
export function sourceItems(user: User, locale: Locale = user.locale ?? "en"): ExportItem[] {
  const t = settings[locale].calendarFile;
  const time = common[locale].time;
  const semester = currentSemester();
  const place = placeResolver(user.facultyId);
  const where = (room: string | null) => {
    const p = place(room);
    return [room, p?.name, p?.address].filter(Boolean).join(", ");
  };
  const items: ExportItem[] = [];

  const titled = (name: string, kind: string) => `${name}${LABELLED_KINDS.has(kind) ? ` (${kindLabel(kind, locale)})` : ""}`;
  const longDate = (date: string) => formatDate(date, { weekday: "short", day: "numeric", month: "long" }, locale);

  if (semester && user.groupId) {
    const once = [...occurrenceMoves(user.id).values()];
    const professor = professorChanges(user, semester);
    const deleted = new Set(once.length ? googleHiddenClasses(user.id) : []);
    for (const e of studentWeek(user, semester)) {
      const r = recurring(semester, e.day, e.weeks);
      const title = titled(e.title, e.kind);
      // What the professor set for a week wins over the student's own move of it.
      const moves = once.filter((o) => o.entryId === e.entryId && !professor.replaced.has(replacedKey(o.entryId, o.date)));
      const replaced: string[] = [];
      let remaining = 0;
      const skipped = new Set(r?.exdates);
      // By week: after a weekly move to another day, a one-week move's date is no longer in the series.
      const movedWeeks = new Set(moves.map((o) => mondayOf(o.date)));
      for (let date = r?.first; r && date && date <= r.until; date = addDays(date, 7)) {
        if (movedWeeks.has(mondayOf(date))) skipped.add(date);
        if (professor.replaced.has(replacedKey(e.entryId, date))) {
          skipped.add(date);
          replaced.push(mondayOf(date));
        }
        if (!skipped.has(date)) remaining++;
      }
      if (r && remaining) {
        items.push({
          uid: `entry-${e.entryId}`,
          title,
          description: [e.teacher, describeWeeks(e.weeks, locale), e.endMin === e.startMin ? time.endTimeUnpublished : null, e.note].filter(Boolean).join(" · "),
          location: where(e.room),
          date: r.first,
          startMin: e.startMin,
          endMin: e.endMin,
          until: r.first === r.until ? undefined : r.until,
          // Weeks moved to another time are left out of the series and exported on their own.
          exdates: [...skipped].sort(),
          ...(replaced.length ? { replacedWeeks: replaced } : {}),
          ...(moves.length ? { movedWeeks: [...movedWeeks] } : {}),
        });
      }
      for (const o of moves) {
        // A week kept from before a weekly move is that week's class, not a one-week move.
        const kept = isKeptWeek(o);
        if (!o.newDate || (!kept && isPublicHoliday(o.newDate)) || (kept && deleted.has(e.entryId))) continue;
        items.push({
          uid: `entry-${e.entryId}-${o.date}`,
          title,
          description: (kept
            ? [e.teacher, describeWeeks(e.weeks, locale), o.endMin === o.startMin ? time.endTimeUnpublished : null, e.note]
            : [e.teacher, t.movedFrom(longDate(o.date))]).filter(Boolean).join(" · "),
          location: where(o.room ?? (keptSlot(o) ? e.officialRoom : e.room)),
          date: o.newDate,
          startMin: o.startMin,
          endMin: o.endMin,
        });
      }
    }
    for (const { change, entry, course } of professor.moved) {
      items.push({
        uid: `change-${change.id}`,
        title: titled(course.name, entry.kind),
        description: [entry.teacher, t.movedBy(change.professor ?? time.aProfessor, longDate(change.date)), change.note].filter(Boolean).join(" · "),
        location: where(change.room ?? entry.room),
        date: change.newDate,
        startMin: change.newStartMin,
        endMin: change.newEndMin,
      });
    }
  }
  for (const s of extraSessions(user, semester?.startDate)) {
    items.push({
      uid: `session-${s.id}`,
      title: titled(s.course.name, s.kind),
      description: [s.title || time.extraSession, time.addedByProfessor(s.professor ?? time.aProfessor), s.note].filter(Boolean).join(" · "),
      location: where(s.room),
      date: s.date,
      startMin: s.startMin,
      endMin: s.endMin,
    });
  }
  for (const x of examsForUser(user)) {
    // A distance-learning exam is published once per sitting. In a phone's calendar and in its
    // reminders only the title is seen, so the sitting belongs in it.
    const sitting = examSitting(x.audience) ? examAudience(x.audience, locale) : null;
    const name = `${x.courseName}${sitting ? ` (${sitting})` : ""}${x.room ? ` · ${x.room}` : ""}`;
    items.push({
      uid: x.uid,
      title: x.kind === "test" ? t.test(name) : t.exam(name),
      description: [x.assessment?.title, x.room ? t.room(x.room) : null, x.teacher, examAudience(x.audience, locale), x.endMin === x.startMin ? time.endTimeUnpublished : null, x.assessment?.note, t.goodLuck]
        .filter(Boolean)
        .join(" · "),
      location: where(x.room),
      date: x.date,
      startMin: x.startMin,
      endMin: x.endMin,
      alarms: EXAM_ALARMS,
    });
  }
  const horizon = semester ? termEnd(semester) : addDays(new Date().toISOString().slice(0, 10), 120);
  for (const p of getDb().select().from(personalEvents).where(eq(personalEvents.userId, user.id)).all()) {
    if (p.date) {
      items.push({ uid: `personal-${p.id}`, title: p.title, description: p.description ?? "", calendarTiming: p.calendarTiming ?? undefined, location: p.location ?? "", date: p.date, startMin: p.startMin, endMin: p.endMin });
    } else if (p.day) {
      const start = semester?.startDate ?? new Date().toISOString().slice(0, 10);
      const first = addDays(start, (p.day - weekday(start) + 7) % 7);
      items.push({ uid: `personal-${p.id}`, title: p.title, description: p.description ?? "", location: p.location ?? "", date: first, startMin: p.startMin, endMin: p.endMin, until: horizon, exdates: [] });
    }
  }
  for (const e of sharedEventsFor(user.id)) {
    items.push({ uid: `group-${e.id}`, title: e.title, location: e.location ?? "", description: common[locale].kinds.shared,
      date: e.date, startMin: e.startMin, endMin: e.endMin });
  }
  for (const e of savedSponsoredEvents(user.id)) {
    items.push({ uid: `sponsored-${e.id}`, title: e.title, location: e.location,
      date: e.date, startMin: e.startMin, endMin: e.endMin,
      description: sponsoredNote(e, locale) });
  }
  if (isUptSubscriber(user.id)) {
    for (const e of matchingUptEvents(user)) {
      items.push({ uid: e.id, title: e.title, description: [e.note, e.sourceUrl].filter(Boolean).join("\n"),
        location: e.room ?? "", date: e.date, startMin: e.startMin, endMin: e.endMin, transparent: true });
    }
  }
  return items.map((item) => ({ ...item, alarms: item.alarms ?? [EVENT_NOTICE_MINUTES] }));
}

/** The starts a series has in these weeks, each named by its Monday. */
export function startsInWeeks(timing: CalendarTiming, weeks: string[]): CalendarTime[] {
  const starts = weeks.flatMap((monday) => calendarSlices(timing, monday, addDays(monday, 6))
    .filter((slice) => slice.originalDate >= monday).map((slice) => slice.occurrence));
  return [...new Set(starts)].map((start) => timing.start.date ? { date: start } : { dateTime: start, timeZone: timing.start.timeZone });
}

/** Include the student's Google changes in their read-only subscription and calendar files. */
export function exportItems(user: User, locale: Locale = user.locale ?? "en"): ExportItem[] {
  const items = sourceItems(user, locale);
  const db = getDb();
  const links = db.select().from(googleEventLinks).where(eq(googleEventLinks.userId, user.id)).all();
  if (!links.length) return items;
  const byUid = new Map(links.map(link => [link.uid, link]));
  const exceptions = db.select().from(googleExceptions).where(eq(googleExceptions.userId, user.id)).all();
  return items.flatMap((item): ExportItem[] => {
    const link = byUid.get(item.uid);
    // A student's Google edits never move or remove what a professor set.
    if (!link || isProfessorUid(item.uid)) return [item];
    if (link.remote?.status === "cancelled") return [];
    const changes = link.overrides;
    const timing = changes?.timing;
    const master = { ...item, title: changes?.summary ?? item.title, location: changes?.location ?? item.location,
      description: changes?.description ?? item.description, ...(timing ? { ...personalTimes(timing), calendarTiming: timing, until: undefined, exdates: undefined } : {}),
      ...(changes?.reminders ? { alarms: changes.reminders.overrides?.filter(o => o.method === "popup").map(o => o.minutes) } : {}),
    };
    const instances = exceptions.filter(ex => ex.parentId === link.googleId);
    const series = timing ?? localFields(item).timing;
    const excludedStarts = instances.flatMap(ex => ex.event.originalStartTime ? [ex.event.originalStartTime] : []);
    // A series the student moved in Google still leaves out the weeks changed in Poli.
    if (timing) excludedStarts.push(...startsInWeeks(timing, [...(item.replacedWeeks ?? []), ...(item.movedWeeks ?? [])]));
    const moved = instances.flatMap(({ event }): ExportItem[] => {
      // What a professor set for a week, or a later one-week move in Poli, wins over this edit.
      const original = event.originalStartTime;
      const leftOut = [...(item.replacedWeeks ?? []), ...(item.movedWeeks ?? [])];
      // Nor does an edit of a date the series no longer meets on, after it was moved.
      if (event.status === "cancelled" || (original && (leftOut.includes(mondayOf(campusDate(original))) || !hasOccurrence(series, original)))) return [];
      const timing = timingOf(event);
      const own = instanceText(event, link.base);
      return [{ uid: "instance-" + event.id, title: own.summary ?? master.title, location: own.location ?? master.location,
        description: own.description ?? master.description, ...personalTimes(timing), calendarTiming: timing, alarms: master.alarms }];
    });
    return [{ ...master, excludedStarts }, ...moved];
  });
}

/* ───────────────────────────── iCalendar ───────────────────────────── */

const pad = (n: number) => String(n).padStart(2, "0");
const ICAL_WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

/** "20261120T080000" — local wall-clock time, paired with a TZID. */
export function localStamp(date: string, minutes: number): string {
  if (minutes === 1440) return localStamp(addDays(date, 1), 0);
  return `${date.replace(/-/g, "")}T${pad(Math.floor(minutes / 60))}${pad(minutes % 60)}00`;
}

function escapeText(s: string): string {
  // RFC 5545 TEXT: backslash, semicolon and comma are escaped; newlines become "\n".
  // No other control character except a tab is allowed.
  const BACKSLASH = String.fromCharCode(92);
  return s
    .replaceAll(BACKSLASH, BACKSLASH + BACKSLASH)
    .replaceAll(";", `${BACKSLASH};`)
    .replaceAll(",", `${BACKSLASH},`)
    .replace(/\r\n|\r|\n/g, `${BACKSLASH}n`)
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

/** RFC 5545 limits lines to 75 octets; longer ones continue on a line starting with a space. */
function fold(line: string): string {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 75) return line;
  const out: string[] = [];
  let chunk = "";
  let size = 0;
  for (const ch of line) {
    const len = Buffer.byteLength(ch, "utf8");
    if (size + len > (out.length ? 74 : 75)) {
      out.push(chunk);
      chunk = "";
      size = 0;
    }
    chunk += ch;
    size += len;
  }
  out.push(chunk);
  return out.join("\r\n ");
}

const VTIMEZONE = [
  "BEGIN:VTIMEZONE",
  `TZID:${TIME_ZONE}`,
  "BEGIN:STANDARD",
  "DTSTART:19701025T040000",
  "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
  "TZOFFSETFROM:+0300",
  "TZOFFSETTO:+0200",
  "TZNAME:EET",
  "END:STANDARD",
  "BEGIN:DAYLIGHT",
  "DTSTART:19700329T030000",
  "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
  "TZOFFSETFROM:+0200",
  "TZOFFSETTO:+0300",
  "TZNAME:EEST",
  "END:DAYLIGHT",
  "END:VTIMEZONE",
];

function icsPoint(name: string, point: CalendarTime) {
  if (point.date) return name + ";VALUE=DATE:" + point.date.replaceAll("-", "");
  if (point.timeZone) return name + ";TZID=" + point.timeZone + ":" + instant(point).toFormat("yyyyMMdd'T'HHmmss");
  return name + ":" + instant(point).toUTC().toFormat("yyyyMMdd'T'HHmmss'Z'");
}

type CalendarEventText = { uid: string; lines: string[]; revision?: { sequence: number; modifiedAt: number } };

function calendarEventText(item: ExportItem): CalendarEventText {
  const lines = [
    ...(item.calendarTiming ? [icsPoint("DTSTART", item.calendarTiming.start), ...(item.calendarTiming.endTimeUnspecified ? [] : [icsPoint("DTEND", item.calendarTiming.end)]), ...(item.calendarTiming.recurrence ?? [])] : [
      `DTSTART;TZID=${TIME_ZONE}:${localStamp(item.date, item.startMin)}`,
      ...(item.endMin === item.startMin ? [] : [`DTEND;TZID=${TIME_ZONE}:${localStamp(item.date, item.endMin)}`]),
    ]),
    `SUMMARY:${escapeText(item.title)}`,
  ];
  if (item.location) lines.push(`LOCATION:${escapeText(item.location)}`);
  if (item.description) lines.push(`DESCRIPTION:${escapeText(item.description)}`);
  if (item.transparent) lines.push("TRANSP:TRANSPARENT");
  if (item.until) {
    // UNTIL is in UTC; the end of that day in UTC is safely after the last class.
    lines.push(`RRULE:FREQ=WEEKLY;UNTIL=${item.until.replace(/-/g, "")}T235959Z;BYDAY=${ICAL_WEEKDAYS[weekday(item.date) - 1]}`);
    if (item.exdates?.length) {
      lines.push(`EXDATE;TZID=${TIME_ZONE}:${item.exdates.map((d) => localStamp(d, item.startMin)).join(",")}`);
    }
  }
  for (const start of item.excludedStarts ?? []) lines.push(icsPoint("EXDATE", start));
  for (const before of item.alarms ?? []) {
    lines.push(
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      `DESCRIPTION:${escapeText(`${item.title}${item.location ? ` – ${item.location}` : ""}`)}`,
      `TRIGGER:-PT${before}M`,
      "END:VALARM",
    );
  }
  return { uid: item.uid, lines };
}

function renderCalendar(events: CalendarEventText[], calendarName: string): string {
  const now = Date.now();
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Poli//Timetable//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(calendarName)}`,
    `X-WR-TIMEZONE:${TIME_ZONE}`,
    ...VTIMEZONE,
  ];
  for (const { uid, lines: properties, revision } of events) {
    const stamp = new Date(revision?.modifiedAt ?? now).toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
    lines.push(
      "BEGIN:VEVENT",
      `UID:${uid}@upt-orar`,
      `DTSTAMP:${stamp}`,
      ...(revision ? [`SEQUENCE:${revision.sequence}`, `LAST-MODIFIED:${stamp}`] : []),
      ...properties, "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(fold).join("\r\n")}\r\n`;
}

export function toICS(items: ExportItem[], calendarName = "Poli"): string {
  return renderCalendar(items.map(calendarEventText), calendarName);
}

/** Keep a stable revision for each event published on this student's subscription. */
export function subscriptionCalendar(token: string): string | null {
  const events = getDb().transaction(tx => {
    const user = tx.select().from(users).where(eq(users.feedToken, token)).get();
    if (!user) return null;
    const current = exportItems(user, user.locale ?? DEFAULT_LOCALE).map(calendarEventText);
    const table = calendarFeedRevisions;
    const account = eq(table.userId, user.id);
    const remaining = new Map(tx.select().from(table).where(account).all().map(row => [row.uid, row]));
    const now = Date.now();
    for (const event of current) {
      const fingerprint = createHash("sha256").update(event.lines.join("\r\n")).digest("hex");
      const prior = remaining.get(event.uid);
      remaining.delete(event.uid);
      if (prior?.fingerprint === fingerprint) {
        event.revision = prior;
        continue;
      }
      // Previously published feeds had an implicit SEQUENCE of zero.
      const change = { sequence: (prior?.sequence ?? 0) + 1, modifiedAt: now, fingerprint };
      tx.insert(table).values({ userId: user.id, uid: event.uid, ...change })
        .onConflictDoUpdate({ target: [table.userId, table.uid], set: change }).run();
      event.revision = change;
    }
    // A restored event must supersede its last visible version even if its content matches.
    for (const row of remaining.values()) {
      if (row.fingerprint !== null) tx.update(table).set({ fingerprint: null }).where(and(account, eq(table.uid, row.uid))).run();
    }
    return current;
  }, { behavior: "immediate" });
  return events === null ? null : renderCalendar(events, "Poli");
}
