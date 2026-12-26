import "server-only";
import { examAudience } from "../exam-audience";
import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { isLocale } from "@/i18n/config";
import { assistant } from "@/i18n/messages/assistant";
import { buildings, courses as coursesTable, entries, exams, faculties, occurrenceOverrides, personalEvents, userOverrides } from "@/db/schema";
import { normalizeEmail, type User } from "../auth";
import { editedInterval, editorInterval, personalTimes } from "../calendar-timing";
import { planTrip } from "../directions";
import { googleChangedClasses, resetGoogleClass } from "../google-schedule";
import { emailCalendar, isEmail } from "../export-email";
import { holidaysBetween, isPublicHoliday } from "../holidays";
import {
  currentSemester,
  describeGroup,
  eventsBetween,
  examsForUser,
  findGroups,
  freeSlots,
  groupBusy,
  overlaps,
  ownCohort,
  placeResolver,
  studentWeek,
  suggestSlots,
  teachingWeek,
  type CalEvent,
  type WeekEntry,
} from "../schedule";
import { DAY_NAMES, addDays, dayName, formatDate, formatMinutes, isDatedMeeting, nowLocal, weekday } from "../time";
import { kindLabel } from "../kinds";
import { isKeptWeek } from "../kept-weeks";
import { saveWeeklyMove, weeklyMoveStart } from "../weekly-move";
import { matchGroups, saveContact, SAVED_NAME_MAX } from "../saved-contacts";
import { tentativeTimesFor } from "../group-events";
import { listPeople, personBusy } from "../people";
import type { AssistantChoice, StoredPreview } from "./choices";
import { needsYes } from "./confirm";
import { APP_TOOLS } from "./tools-app";
import { PEOPLE_TOOLS, resolvePeople } from "./tools-people";
import { STUDY_TOOLS } from "./tools-study";
import { cardForLookup } from "./reply-card";
import { courseMatcher, exactCourseMatcher, type CourseName } from "./course-match";
import {
  brief, canMovePersonalInChat, dated, fold, isDate, modelResult, modelText, num, ownEntryNamed, parseClock, professorRefusal, professorWeeks, str, strList, studentCourses, weekSet, words,
  type AssistantTool, type ToolContext,
} from "./toolkit";

export type { AssistantTool, ToolContext } from "./toolkit";

/**
 * The assistant's capabilities. The same handlers serve Claude (as custom tools) and
 * the built-in keyword assistant, so both give answers from identical data.
 */

/** Weekly entries whose course matches a free-text name or acronym. `courses` is every course it could mean. */
function matchEntries(week: WeekEntry[], course: string, courses: CourseName[], kind?: string, day?: number): WeekEntry[] {
  const means = courseMatcher(course, [...courses, ...week]);
  return week.filter((e) => means(e) && (!kind || e.kind === kind) && (!day || e.day === day));
}

function upsertOverride(userId: string, entryId: number, patch: Partial<typeof userOverrides.$inferInsert>) {
  getDb()
    .insert(userOverrides)
    .values({ userId, entryId, ...patch })
    .onConflictDoUpdate({ target: [userOverrides.userId, userOverrides.entryId], set: { ...patch, updatedAt: new Date().toISOString() } })
    .run();
}

const PREVIEW_NOTE =
  "The student now sees a preview with Accept, Edit time and any available alternatives. Say in one short sentence what you propose, mentioning any overlap. If they confirm in words, use the exact details they accepted.";

/** The next date (today included) that falls on a weekday. */
function nextOnWeekday(day: number): string {
  const today = nowLocal().date;
  return addDays(today, (day - weekday(today) + 7) % 7);
}

/** Closest time of the same length in each free gap on the proposed day. */
function alternativeTimes(busy: CalEvent[], date: string, start: number, end: number, oldStart?: number) {
  const now = nowLocal();
  if (date < now.date) return [];
  const duration = end - start;
  const gaps = freeSlots(busy.map((e) => ({ ...e, date })), date, date, {
    minMinutes: duration, weekdaysOnly: false, dayStart: Math.max(8 * 60, date === now.date ? now.minutes : 0),
  });
  const nearest = (a: number, b: number) => Math.abs(a - start) - Math.abs(b - start) || a - b;
  const starts: number[] = [];
  for (const gap of gaps) {
    const options: number[] = [];
    for (let s = Math.ceil(gap.startMin / 15) * 15; s + duration <= gap.endMin; s += 15) {
      if (s !== oldStart) options.push(s);
    }
    if (options.length) starts.push(options.sort(nearest)[0]);
  }
  return starts.sort(nearest).slice(0, 2).sort((a, b) => a - b).map((s) => ({ start: formatMinutes(s), end: formatMinutes(s + duration) }));
}

/** That day's timeline with the proposed change, for the student to accept. */
function dayPreview(
  user: User,
  p: {
    action: "add" | "move";
    title: string;
    /** `from` is the first date shown for a weekly time that does not start right away. */
    when: { date: string } | { weekday: number; from?: string };
    startMin: number;
    endMin: number;
    from?: { date: string; startMin: number; endMin: number };
    roomChange?: StoredPreview["roomChange"];
    skip?: (e: CalEvent) => boolean;
    change: StoredPreview["change"];
  },
): StoredPreview {
  const date = "date" in p.when ? p.when.date : p.when.from ?? nextOnWeekday(p.when.weekday);
  const range = { startMin: p.startMin, endMin: p.endMin };
  const weekly = !("date" in p.when);
  const busy = (weekly ? weeklyEvents(user, weekday(date), date, 8) : eventsBetween(user, date, date))
    .filter((e) => !p.skip?.(e));
  const clashes = busy.filter((e) => overlaps(e, range));
  const alternatives = clashes.length ? alternativeTimes(busy, date, p.startMin, p.endMin, p.from?.date === date ? p.from.startMin : undefined) : [];
  return {
    status: "pending",
    action: p.action,
    title: p.title,
    date,
    weekly,
    roomChange: p.roomChange,
    start: formatMinutes(p.startMin),
    end: formatMinutes(p.endMin),
    from: p.from ? { date: p.from.date, start: formatMinutes(p.from.startMin), end: formatMinutes(p.from.endMin) } : undefined,
    events: busy.filter((e) => e.date === date)
      .map((e) => ({ title: e.title, kind: e.kind, start: formatMinutes(e.startMin), end: formatMinutes(e.endMin), room: e.room, overlaps: overlaps(e, range) })),
    ...(weekly ? { otherClashes: clashes.filter((e) => e.date !== date).map((e) => ({
      title: e.title, date: e.date, start: formatMinutes(e.startMin), end: formatMinutes(e.endMin),
    })) } : {}),
    ...(alternatives.length ? { alternatives } : {}),
    change: p.change,
  };
}

const WEEKLY_NOTE = "The weekly change does not reach the dates in weeks_set_by_professor: tell the student which they are and that they stay as the professor set them.";

const OVERLAP_HINT =
  "Nothing was changed. Tell the student what this clashes with and ask whether to go ahead anyway (then call again with allow_overlap: true) or pick another time.";

/**
 * The events on one weekday that something weekly runs into: those of the `days` from `from`
 * (covering odd and even weeks), and those of the next two teaching dates of that weekday when
 * a holiday, the exam session or the wait for the semester puts them later.
 */
function weeklyEvents(user: User, day: number, from: string, days: number): CalEvent[] {
  const today = nowLocal().date;
  const end = addDays(from, days - 1);
  const later = (currentSemester()?.weeks ?? []).map((monday) => addDays(monday, day - 1))
    .filter((date) => date >= today && !isPublicHoliday(date)).slice(0, 2).filter((date) => date > end);
  return [eventsBetween(user, from, end), ...later.map((date) => eventsBetween(user, date, date))].flat()
    .filter((e) => weekday(e.date) === day);
}

/**
 * Events in the student's calendar that overlap a time range: on one date, or, for
 * something weekly, on that weekday (see weeklyEvents).
 */
function overlapsFor(
  user: User,
  when: { date: string } | { weekday: number; from?: string },
  startMin: number,
  endMin: number,
  skip: (e: CalEvent) => boolean = () => false,
) {
  const range = { startMin, endMin };
  if ("date" in when) return eventsBetween(user, when.date, when.date).filter((e) => !skip(e) && overlaps(e, range)).map(brief);
  const seen = new Set<string>();
  return weeklyEvents(user, when.weekday, when.from ?? nowLocal().date, 14)
    .filter((e) => !skip(e) && overlaps(e, range))
    .filter((e) => {
      // A weekly class shows up once per week; report it once.
      const key = `${e.type}:${e.title}:${e.startMin}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(brief);
}

type PersonalRow = typeof personalEvents.$inferSelect;

function describePersonal(p: Pick<PersonalRow, "id" | "title" | "date" | "day" | "startMin" | "endMin" | "location">) {
  const time = `${formatMinutes(p.startMin)}–${formatMinutes(p.endMin)}`;
  return {
    personal_event_id: p.id,
    title: p.title,
    when: p.date ? `${DAY_NAMES[weekday(p.date)]} ${p.date} ${time}` : `every ${DAY_NAMES[p.day ?? 0]} ${time}`,
    location: p.location,
  };
}

/** "YYYY-MM-DD HH:MM" (or with a "T") → a slot start. */
function parseSlotKey(v: unknown): Array<{ date: string; startMin: number }> {
  const m = typeof v === "string" ? /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}:\d{2})/.exec(v.trim()) : null;
  const startMin = m ? parseClock(m[2]) : undefined;
  return m && startMin !== undefined ? [{ date: m[1], startMin }] : [];
}

function sanitizeChoices(v: unknown): AssistantChoice[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, 6).flatMap((c): AssistantChoice[] => {
    if (!c || typeof c !== "object") return [];
    const r = c as Record<string, unknown>;
    const label = str(r.label)?.slice(0, 80);
    const reply = (str(r.reply) ?? label)?.slice(0, 300);
    if (!label || !reply) return [];
    const choice: AssistantChoice = { label, reply };
    const start = parseClock(r.start);
    const end = parseClock(r.end);
    if (isDate(r.date) && start !== undefined) {
      choice.date = r.date;
      choice.start = formatMinutes(start);
      if (end !== undefined && end > start) choice.end = formatMinutes(end);
    }
    return [choice];
  });
}

const showCard = { type: "boolean", description: "Show these results in chat (default true). Set false for a supplementary lookup so it leaves the student's card in place." };

function moveOptions(events: CalEvent[], date: unknown, start: unknown, end: unknown) {
  const toClock = (value: unknown) => {
    const minutes = parseClock(value);
    return minutes === undefined ? undefined : formatMinutes(minutes);
  };
  const all = events.map(brief);
  const fixed = all.filter((e) => e.set_by_professor);
  return {
    events: all.filter((e) => e.move),
    ...(fixed.length ? { cannot_move_set_by_professor: fixed } : {}),
    proposed: { date: isDate(date) ? date : undefined, start: toClock(start), end: toClock(end) },
  };
}

const CORE_TOOLS: AssistantTool[] = [
  {
    name: "choose_event_to_move",
    description: "Show the student's matching personal events and class occurrences as selectable rows with a date/time editor. Use for open-ended rescheduling, a missing time, or multiple matches. Pass any known destination separately. The student can select, edit and preview the change directly in chat. Matching sessions a professor moved or added are listed apart and cannot be moved.",
    input_schema: { type: "object", properties: {
      from: { type: "string", format: "date", description: "Earliest CURRENT event date, default today." },
      to: { type: "string", format: "date", description: "Last current date, default two weeks ahead or the specified from day." },
      title: { type: "string", description: "Part of the actual event title or course acronym, if known." },
      kind: { type: "string", description: "Optional activity kind, e.g. personal or lab." },
      new_date: { type: "string", format: "date" }, new_start: { type: "string" }, new_end: { type: "string" },
      show_card: showCard,
    } },
    run(input, { user }) {
      const from = isDate(input.from) ? input.from : nowLocal().date;
      const to = isDate(input.to) ? input.to : input.from ? from : addDays(from, 13);
      const query = fold(str(input.title) ?? "");
      const kind = str(input.kind);
      const all = eventsBetween(user, from, to < addDays(from, 31) ? to : addDays(from, 31));
      // A course's exact name or acronym means that course; anything else is part of a title.
      const known = query ? [...studentCourses(user), ...all.filter((e) => e.type !== "personal")] : [];
      const course = query ? exactCourseMatcher(query, known) : null;
      // The student's own entry may name the course too, such as "PC tutoring" or a study block.
      const own = ownEntryNamed(query, known);
      const named = (e: CalEvent) => course
        ? course(e) || (e.type === "personal" && own(e.title))
        : fold(e.title).includes(query) || own(e.title);
      const events = all.filter((e) => (!kind || e.kind === kind || e.type === kind) && (!query || named(e)));
      return moveOptions(events, input.new_date, input.new_start, input.new_end);
    },
  },
  {
    name: "get_schedule",
    description:
      "The student's own timetable (classes, tests, exams, personal events) between two dates, already filtered to their group, optional courses, personal changes and what professors changed. Use for any question about what they have on a day or in a week.",
    input_schema: {
      type: "object",
      properties: {
        from: { type: "string", format: "date", description: "First day, YYYY-MM-DD." },
        to: { type: "string", format: "date", description: "Last day, YYYY-MM-DD. Defaults to `from`. At most 31 days after `from`." },
        language: { type: "string", enum: ["ro", "en"], description: "Language of the student's question, for holiday names." },
        show_card: showCard,
      },
      required: ["from"],
    },
    run(input, { user, locale }) {
      if (!isDate(input.from)) return { error: "from must be YYYY-MM-DD" };
      const to = isDate(input.to) && input.to >= input.from ? input.to : input.from;
      const capped = to > addDays(input.from, 31) ? addDays(input.from, 31) : to;
      const semester = currentSemester();
      return {
        from: input.from,
        to: capped,
        teaching_week: semester ? teachingWeek(semester, input.from) : null,
        holidays: holidaysBetween(input.from, capped, isLocale(input.language) ? input.language : locale),
        events: eventsBetween(user, input.from, capped).map(brief),
      };
    },
  },
  {
    name: "get_next_event",
    description: "What the student is in right now and what comes next today or on the following days.",
    input_schema: { type: "object", properties: { show_card: showCard } },
    run(_input, { user }) {
      const now = nowLocal();
      const upcoming = eventsBetween(user, now.date, addDays(now.date, 14));
      const current = upcoming.find((e) => e.date === now.date && e.startMin <= now.minutes && e.endMin > now.minutes);
      const next = upcoming.find((e) => e.date > now.date || (e.date === now.date && e.startMin > now.minutes));
      return { now: `${now.date} ${formatMinutes(now.minutes)}`, current: current ? brief(current) : null, next: next ? brief(next) : null };
    },
  },
  {
    name: "find_exams",
    description:
      "Exam and test dates, times and rooms, including the tests and exams the student's professors added. By default returns the student's own; pass `course` to filter by course name or acronym, or `everyone: true` to search every exam of the faculty as well.",
    input_schema: {
      type: "object",
      properties: {
        course: { type: "string", description: "Course name or acronym to look for." },
        everyone: { type: "boolean", description: "Search all exams of the faculty, not only the student's." },
        from: { type: "string", format: "date", description: "Only sittings on or after this date." },
        to: { type: "string", format: "date", description: "Only sittings on or before this date." },
        next_only: { type: "boolean", description: "Return only the next upcoming sitting, including exams tied at that time." },
        show_card: showCard,
      },
    },
    run(input, { user, locale }) {
      const place = placeResolver(user.facultyId);
      const course = str(input.course);
      const courses = course ? studentCourses(user) : [];
      const named = <T extends { courseName: string; courseAbbr: string | null }>(rows: T[]) => {
        if (!course) return rows;
        const asCourse = (x: T) => ({ title: x.courseName, abbr: x.courseAbbr });
        const means = courseMatcher(course, [...courses, ...rows.map(asCourse)]);
        const hits = rows.filter((x) => means(asCourse(x)));
        if (hits.length) return hits;
        // Exam schedules may write the part or the series after a name: "Analiză matematică I".
        const name = fold(course).trim();
        return rows.filter((x) => fold(x.courseName).startsWith(name)
          && /^(?:\s+(?:[ivx]+|\d+))?(?:\s*\([^)]*\))?\s*$/.test(fold(x.courseName).slice(name.length)));
      };
      let list = examsForUser(user);
      if (input.everyone === true || (course && !named(list).length)) {
        const published = user.facultyId
          ? getDb().select().from(exams).where(eq(exams.facultyId, user.facultyId)).all()
          : [];
        // Tests and exams a professor set for this student are not in the faculty's lists.
        list = [...published.map((x) => ({ ...x, uid: `exam-${x.id}`, kind: "exam" as const })), ...list.filter((x) => x.assessment)];
      }
      list = named(list);
      const { from, to } = input;
      if (isDate(from)) list = list.filter((x) => x.date >= from);
      if (isDate(to)) list = list.filter((x) => x.date <= to);
      list.sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);
      if (input.next_only === true) {
        const now = nowLocal();
        const next = list.find((x) => x.date > now.date || (x.date === now.date && x.startMin >= now.minutes));
        list = next ? list.filter((x) => x.date === next.date && x.startMin === next.startMin) : [];
      }
      return {
        count: list.length,
        exams: list.slice(0, 40).map((x) => {
          const building = place(x.room);
          return {
            course: x.courseName,
            acronym: x.courseAbbr,
            kind: x.kind,
            ...(x.assessment ? {
              assessment_title: x.assessment.title,
              set_by_professor: x.teacher ?? undefined,
              note: x.assessment.note ?? undefined,
              only_this_student: x.assessment.individual || undefined,
            } : {}),
            date: x.date,
            weekday: DAY_NAMES[weekday(x.date)],
            start: formatMinutes(x.startMin),
            end: x.endMin === x.startMin ? null : formatMinutes(x.endMin),
            room: x.room,
            building: building?.name ?? null,
            address: building?.address ?? null,
            ...(building?.guessed ? { approximate: true } : {}),
            teacher: x.teacher,
            // "Prezentarea 2" rather than the Campus Virtual event name it comes from.
            for: examAudience(x.audience, locale ?? user.locale ?? "ro"),
          };
        }),
        note: list.length ? undefined : "No exam or test is scheduled yet for this query. The faculty publishes exam sessions closer to the exam period, and professors add tests when they set them.",
      };
    },
  },
  {
    name: "find_free_slots",
    description:
      "Free time between classes, as whole gaps. Weekends are left out unless every day asked about is a Saturday or Sunday. Without `group` it uses the student's own timetable; with `group` (e.g. \"TI 3.2\", \"Calculatoare anul 3 1.1\") it uses that group's shared timetable. Use it for \"when am I free on Monday?\"; to propose concrete times for an activity or a meeting, use find_meeting_slots.",
    input_schema: {
      type: "object",
      properties: {
        from: { type: "string", format: "date", description: "First day, YYYY-MM-DD." },
        to: { type: "string", format: "date", description: "Last day, YYYY-MM-DD (at most 14 days after `from`)." },
        min_minutes: { type: "number", description: "Shortest gap worth reporting. Default 60." },
        group: { type: "string", description: "Another group to check instead of the student." },
        show_card: showCard,
        day_start: { type: "string", description: "Earliest hour to consider, HH:MM. Default 08:00." },
        day_end: { type: "string", description: "Latest hour to consider, HH:MM. Default 20:00." },
      },
      required: ["from"],
    },
    run(input, { user }) {
      if (!isDate(input.from)) return { error: "from must be YYYY-MM-DD" };
      let to = isDate(input.to) && input.to >= input.from ? input.to : input.from;
      if (to > addDays(input.from, 14)) to = addDays(input.from, 14);
      // Asked about Saturday or Sunday only, the weekend is the answer, not something to skip.
      const weekend = weekday(input.from) > 5 && to <= addDays(input.from, 7 - weekday(input.from));
      const opts = {
        minMinutes: num(input.min_minutes) ?? 60,
        dayStart: parseClock(input.day_start) ?? 8 * 60,
        dayEnd: parseClock(input.day_end) ?? 20 * 60,
        weekdaysOnly: !weekend,
      };
      let who = "you";
      let busy: Array<{ date: string; startMin: number; endMin: number }>;
      const groupQuery = str(input.group);
      if (groupQuery) {
        const [match] = findGroups(groupQuery, user.facultyId, user.year, 8, ownCohort(user));
        if (!match) return { error: `No group matches "${groupQuery}".` };
        const info = describeGroup(match.group.id)!;
        who = `${info.spec.name}, year ${info.group.year}, ${info.label}`;
        busy = groupBusy(match.group.id, input.from, to);
      } else {
        busy = eventsBetween(user, input.from, to);
      }
      return {
        for: who,
        from: input.from,
        to,
        free: freeSlots(busy, input.from, to, opts).map((s) => ({
          date: s.date,
          weekday: DAY_NAMES[weekday(s.date)],
          start: formatMinutes(s.startMin),
          end: formatMinutes(s.endMin),
          minutes: s.endMin - s.startMin,
        })),
      };
    },
  },
  {
    name: "find_meeting_slots",
    description:
      "Concrete times when the student is free for an activity of a given length, earliest first and never in the past. Use it for \"when is the earliest I can…\", \"when can I meet <person>?\", \"when are Ana, Mihai and I all free?\", or to plan sport, study or an appointment. With `with` (one or more contacts by name, or groups such as \"TI 3.2\") it only returns times when those people are free too: a linked account is checked against that person's real calendar, a saved person or a group against the group's published timetable. Each option comes from a different free gap where possible; pass the options already offered in `exclude` to get new ones. To check one given time instead, use who_is_free.",
    input_schema: {
      type: "object",
      properties: {
        duration_minutes: { type: "number", description: "Length of the activity in minutes. Default 60." },
        from: { type: "string", format: "date", description: "First day to search, YYYY-MM-DD. Default today." },
        to: { type: "string", format: "date", description: "Last day to search, YYYY-MM-DD. Default 13 days after `from`; at most 31." },
        with: { type: "array", items: { type: "string" }, description: "People to meet: contacts by name, or groups such as \"TI 3.2\"." },
        earliest: { type: "string", description: "Earliest start on any day, HH:MM. Default 08:00." },
        latest: { type: "string", description: "Time by which it must end on any day, HH:MM. Default 20:00." },
        weekdays: { type: "array", items: { type: "number" }, description: "Only these weekdays (1 = Monday … 7 = Sunday). Default every day." },
        exclude: { type: "array", items: { type: "string" }, description: "Start times already offered or turned down, as \"YYYY-MM-DD HH:MM\"." },
        count: { type: "number", description: "How many options to return. Default 3, at most 6." },
      },
    },
    run(input, ctx) {
      const { user } = ctx;
      const now = nowLocal();
      const from = isDate(input.from) && input.from > now.date ? input.from : now.date;
      let to = isDate(input.to) && input.to >= from ? input.to : addDays(from, 13);
      if (to > addDays(from, 31)) to = addDays(from, 31);
      const duration = Math.round(num(input.duration_minutes) ?? 60);
      if (duration < 15 || duration > 12 * 60) return { error: "duration_minutes must be between 15 and 720." };
      const dayStart = parseClock(input.earliest) ?? 8 * 60;
      const dayEnd = parseClock(input.latest) ?? 20 * 60;
      if (dayEnd - dayStart < duration) return { error: "The daily time window is shorter than the activity." };
      const weekdays = Array.isArray(input.weekdays) ? input.weekdays.filter((d): d is number => Number.isInteger(d) && d >= 1 && d <= 7) : [];
      const exclude = Array.isArray(input.exclude) ? input.exclude.flatMap(parseSlotKey) : [];
      const count = Math.min(Math.max(Math.round(num(input.count) ?? 3), 1), 6);

      const busy: Array<{ date: string; startMin: number; endMin: number }> = [...eventsBetween(user, from, to), ...tentativeTimesFor(user.id, from, to)];
      let who = "you";
      let caveat: string | undefined;
      const others = strList(input.with);
      if (others.length) {
        const resolved = resolvePeople(ctx, others);
        if (resolved.ambiguous.length) return { error: "Several contacts match a name; ask which one.", several_people_match: resolved.ambiguous };
        if (resolved.unknown.length) {
          return {
            error: `Unknown person or group: ${resolved.unknown.map((n) => `"${n}"`).join(", ")}.`,
            known_contacts: listPeople(user.id).map((p) => p.name),
            hint: "Ask which group they are in (for example \"TI 3.2\") and store it with save_contact, or have the student invite them by e-mail (invite_contact). If they are not a UPT student, search without `with`.",
          };
        }
        who = `you and ${resolved.people.map((p) => p.name).join(", ")}`;
        for (const person of resolved.people) busy.push(...personBusy(person, from, to));
        if (resolved.people.some((p) => p.kind === "saved")) caveat = "For saved people and groups only the published timetable is known; they may have other plans.";
      }
      const slots = suggestSlots(busy, { from, to, durationMin: duration, dayStart, dayEnd, notBefore: now, weekdays, exclude, count });
      return {
        for: who,
        duration_minutes: duration,
        searched: `${from} to ${to}, ${formatMinutes(dayStart)}–${formatMinutes(dayEnd)}`,
        slots: slots.map((s) => ({ date: s.date, weekday: DAY_NAMES[weekday(s.date)], start: formatMinutes(s.startMin), end: formatMinutes(s.endMin) })),
        note: slots.length ? undefined : "No free time of that length in this period. Suggest other hours, days or a later week.",
        caveat,
      };
    },
  },
  {
    name: "save_contact",
    description:
      "Remember which group someone the student meets is in (\"Andreea is in TI 3.2\"), so find_meeting_slots can plan around that group's timetable. Saving the same name again updates it. Only the name and group are stored.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The person's name as the student calls them." },
        group: { type: "string", description: "Their group, e.g. \"TI 3.2\" or \"Calculatoare anul 2 2.1\"." },
        group_id: { type: "integer", description: "The chosen groupId when the group search was ambiguous." },
      },
      required: ["name", "group"],
    },
    run(input, ctx) {
      const name = str(input.name);
      const group = str(input.group);
      if (!name || !group) return { error: "A name and a group are required." };
      if (name.length > SAVED_NAME_MAX) return { error: `Use at most ${SAVED_NAME_MAX} characters for a name.` };
      const matches = matchGroups(group, ctx.user.facultyId, ctx.user.year);
      const choice = input.group_id === undefined ? (matches.length === 1 ? matches[0] : undefined) : matches.find(m => m.groupId === input.group_id);
      if (!choice) return { error: matches.length ? "Ask which group before saving; pass the same search and its group_id." : "No matching group.", candidates: matches };
      const saved = saveContact(ctx.user.id, name, choice.groupId);
      ctx.changed = true;
      return { saved: saved.name, group: choice.group, faculty: choice.faculty };
    },
  },
  {
    name: "check_conflicts",
    description:
      "What in the student's calendar overlaps a proposed time: on a date, or on a weekday for something weekly. Use it on any time the student proposes themselves, before asking them to confirm it.",
    input_schema: {
      type: "object",
      properties: {
        date: { type: "string", format: "date", description: "YYYY-MM-DD, for a one-off time." },
        weekday: { type: "number", description: "1 = Monday … 7 = Sunday, for a weekly time (instead of `date`)." },
        start: { type: "string", description: "HH:MM" },
        end: { type: "string", description: "HH:MM" },
      },
      required: ["start", "end"],
    },
    run(input, { user }) {
      const startMin = parseClock(input.start);
      const endMin = parseClock(input.end);
      if (startMin === undefined || endMin === undefined || endMin <= startMin) return { error: "Give a valid start and end, HH:MM." };
      const day = num(input.weekday);
      const when = isDate(input.date) ? { date: input.date } : day && day >= 1 && day <= 7 ? { weekday: day } : null;
      if (!when) return { error: "Give a date or a weekday." };
      const list = overlapsFor(user, when, startMin, endMin);
      return { free: list.length === 0, overlaps: list };
    },
  },
  {
    name: "show_choices",
    description:
      "Show tappable buttons under your reply: time slots to choose from (give date, start and end so they render as calendar options), or quick answers to a question. A tapped button sends its `reply` as the student's next message. Call it at most once per reply. Not for confirming a change: add_personal_event and move_personal_event show their own preview with an Accept button, and for a tool that answers needs_confirmation the app shows Yes and No itself.",
    input_schema: {
      type: "object",
      properties: {
        choices: {
          type: "array",
          description: "1 to 6 choices, in the order to show them.",
          items: {
            type: "object",
            properties: {
              label: { type: "string", description: "Short button text, e.g. \"Tue 25 Nov · 18:00–19:00\" or \"Other times\"." },
              reply: { type: "string", description: "The message sent for the student when tapped, in the conversation's language, e.g. \"Tuesday 25 November, 18:00–19:00 works for me\" or \"Yes, add it\"." },
              date: { type: "string", format: "date", description: "YYYY-MM-DD, for a time slot." },
              start: { type: "string", description: "HH:MM, for a time slot." },
              end: { type: "string", description: "HH:MM, for a time slot." },
            },
            required: ["label", "reply"],
          },
        },
      },
      required: ["choices"],
    },
    run(input, ctx) {
      const choices = sanitizeChoices(input.choices);
      if (!choices.length) return { error: "Give 1 to 6 choices, each with a label and a reply." };
      ctx.choices = choices;
      return { shown: choices.length, note: "The buttons appear under your reply; the student's tap arrives as their next message." };
    },
  },
  {
    name: "get_directions",
    description:
      "How to get from the student's current location to a room, a building, or their next class/exam. `destination` is a room code (\"A204\"), a building or faculty name, or \"next\" for the next event.",
    input_schema: {
      type: "object",
      properties: { destination: { type: "string", description: "Room, building, faculty, or \"next\"." } },
      required: ["destination"],
    },
    run(input, { user, location }) {
      const wanted = str(input.destination) ?? "next";
      const resolve = placeResolver(user.facultyId);
      let place = null as ReturnType<typeof resolve>;
      let event: CalEvent | undefined;
      if (/^(next|urm[aă]tor)/i.test(wanted)) {
        const now = nowLocal();
        // A year ahead: the next one can be past a long break or the exam session.
        event = eventsBetween(user, now.date, addDays(now.date, 365)).find(
          (e) => e.place && (e.date > now.date || e.endMin > now.minutes),
        );
        if (!event) return { error: "No class or exam with a room to go to is coming up.", none_coming_up: true };
        place = event.place;
      } else {
        const db = getDb();
        const q = words(wanted);
        // Whole words or their beginnings: "AC" is the AC building, not the "ac" inside "Facultatea".
        const names = (text: string) => q.trim() !== "" && words(text).includes(q.trim().length < 3 ? q : q.trimEnd());
        // "My faculty" names no faculty: it is the student's own.
        const mine = /^ (?:(?:my|the) )?(?:faculty|facultate|facultatea)(?: mea)? $/.test(q);
        const building = mine ? undefined : db.select().from(buildings).all().find((b) => names(`${b.code} ${b.name}`) && b.code !== "ONLINE");
        const faculty = db.select().from(faculties).all().find((f) => (mine ? f.id === user.facultyId : names(`${f.name} ${f.shortName ?? ""}`)) && f.lat != null);
        if (building) place = { name: building.name, address: building.address, lat: building.lat, lng: building.lng, approximate: /approx/i.test(building.notes ?? "") };
        else if (faculty) place = { name: faculty.name, address: faculty.address, lat: faculty.lat!, lng: faculty.lng!, approximate: false };
        else place = resolve(wanted);
      }
      if (!place) return { error: `No known location for "${wanted}".` };
      const base = {
        destination: place.name,
        address: place.address,
        position_is_approximate: place.approximate,
        // Nothing names this place: it is taken to be in the student's own faculty building.
        ...(place.guessed ? { position_is_guessed: true } : {}),
        event: event ? brief(event) : undefined,
        // `start` and `leave_by` are times alone, which read as today's.
        ...(event && event.date !== nowLocal().date ? { not_today: `It is on ${dated(event.date)}: say the day with any time.` } : {}),
      };
      if (!location) {
        return {
          ...base,
          location_shared: false,
          maps_url: `https://www.google.com/maps/search/?api=1&query=${place.lat},${place.lng}`,
          hint: "The student has not shared their location; ask them to press the location button for travel times.",
        };
      }
      const trip = planTrip(location, place);
      return {
        ...base,
        location_shared: true,
        distance_m: trip.distanceMeters,
        summary: trip.summary,
        options: trip.options.map((o) => ({ how: o.label, minutes: o.minutes, maps_url: o.mapsUrl })),
        leave_by: event ? formatMinutes(Math.max(0, event.startMin - trip.leaveMinutesBefore)) : undefined,
      };
    },
  },
  {
    name: "list_my_courses",
    description: "The courses in the student's weekly timetable with their activities (type, weekday, time, room). Use it to resolve which class the student means before changing anything.",
    input_schema: { type: "object", properties: {} },
    run(_input, { user }) {
      const semester = currentSemester();
      if (!semester) return { error: "No semester configured." };
      return {
        activities: studentWeek(user, semester).map((e) => ({
          course: e.title,
          acronym: e.abbr,
          kind: e.kind,
          weekday: DAY_NAMES[e.day],
          start: formatMinutes(e.startMin),
          end: e.endMin === e.startMin ? null : formatMinutes(e.endMin),
          room: e.room,
          weeks: e.weeks,
          moved_by_student: e.moved,
        })),
      };
    },
  },
  {
    name: "hide_class",
    description: "Remove a recurring class from the student's personal timetable (for example a lecture they do not attend). Only affects this student. Reversible with restore_class. A class with an upcoming session a professor moved for the group stays.",
    input_schema: {
      type: "object",
      properties: {
        course: { type: "string", description: "Course name or acronym." },
        kind: { type: "string", enum: ["course", "seminar", "lab", "project", "other"], description: "Only this activity type." },
        weekday: { type: "number", description: "Only the occurrence on this weekday (1 = Monday … 7 = Sunday)." },
        language: { type: "string", enum: ["ro", "en"], description: "Language of the student's question, for day and activity names." },
      },
      required: ["course"],
    },
    run(input, ctx) {
      const semester = currentSemester();
      if (!semester) return { error: "No semester configured." };
      const hits = matchEntries(studentWeek(ctx.user, semester), str(input.course) ?? "", studentCourses(ctx.user), str(input.kind), num(input.weekday));
      if (!hits.length) return { error: "No matching class in the timetable." };
      const today = nowLocal().date;
      const set = new Map(hits.map((e) => [e, professorWeeks(ctx.user.id, e).filter((c) => !c.cancelled && c.newDate >= today)]));
      const describe = (e: WeekEntry) => (input.language === "ro"
        ? `${e.title} (${kindLabel(e.kind, "ro").toLowerCase()}) ${dayName(e.day, "ro")} ${formatMinutes(e.startMin)}`
        : `${e.title} (${e.kind}) ${DAY_NAMES[e.day]} ${formatMinutes(e.startMin)}`);
      // Hiding the weekly class would take a session moved for the whole group along with it.
      const held = (e: WeekEntry) => set.get(e)!.find((c) => c.studentId === null);
      const kept = hits.filter(held);
      const free = hits.filter((e) => !held(e));
      const keptList = kept.map((e) => ({ class: describe(e), ...weekSet(held(e)!) }));
      if (!free.length) return { ...professorRefusal(held(kept[0])!.professor, isLocale(input.language) ? input.language : ctx.locale), kept: keptList };
      for (const e of free) upsertOverride(ctx.user.id, e.entryId, { hidden: true });
      ctx.changed = true;
      // What was moved for this student alone stays visible however the weekly class is set.
      const still = free.flatMap((e) => set.get(e)!.map(weekSet));
      return {
        hidden: free.map(describe),
        ...(keptList.length ? { kept_because_a_professor_set_a_session: keptList } : {}),
        ...(still.length ? { weeks_set_by_professor: still } : {}),
      };
    },
  },
  {
    name: "move_class",
    description:
      "Preview moving a recurring class to another weekday, time or room for this week and all following ones in the student's own timetable; earlier weeks stay as they were. For one occurrence use move_class_once. Dates a professor set (weeks_set_by_professor) stay as the professor set them. Only save after the student confirms the preview.",
    input_schema: {
      type: "object",
      properties: {
        course: { type: "string", description: "Course name or acronym." },
        kind: { type: "string", enum: ["course", "seminar", "lab", "project", "other"] },
        from_weekday: { type: "number", description: "Current weekday, if the course has several activities of that kind." },
        entry_id: { type: "integer", description: "Exact class entry when known." },
        to_weekday: { type: "number", description: "New weekday (1 = Monday … 7 = Sunday)." },
        start: { type: "string", description: "New start time, HH:MM." },
        end: { type: "string", description: "New end time, HH:MM. Defaults to keeping the same duration." },
        room: { type: "string", description: "New room, if it changes." },
        from_date: { type: "string", format: "date", description: "A date in the first week that changes, only when the student names one (\"from November on\"). Left out: from the next session that has not begun." },
        confirmed: { type: "boolean", description: "Save only after the student accepts the preview." },
        allow_overlap: { type: "boolean", description: "Move even if the new time overlaps other events; only after the student agreed." },
      },
    },
    run(input, ctx) {
      const semester = currentSemester();
      if (!semester) return { error: "No semester configured." };
      const week = studentWeek(ctx.user, semester);
      const hits = input.entry_id !== undefined ? week.filter((e) => e.entryId === input.entry_id)
        : matchEntries(week, str(input.course) ?? "", studentCourses(ctx.user), str(input.kind), num(input.from_weekday));
      if (!hits.length) return { error: "No matching class in the timetable." };
      if (hits.length > 1) {
        return {
          error: "Several classes match; ask which one.",
          candidates: hits.map((e) => ({ course: e.title, kind: e.kind, weekday: e.day, start: formatMinutes(e.startMin) })),
        };
      }
      const [e] = hits;
      if (isDatedMeeting(e.weeks)) return { error: "This is a dated class. Use move_class_once." };
      const day = num(input.to_weekday) ?? e.day;
      const startMin = parseClock(input.start) ?? e.startMin;
      const endMin = parseClock(input.end) ?? startMin + (e.endMin - e.startMin);
      if (!Number.isInteger(day) || day < 1 || day > 7 || endMin <= startMin || endMin > 1440) return { error: "Invalid weekday or time." };
      const room = str(input.room) ?? e.room;
      const move = { day, startMin, endMin, ...(str(input.room) ? { room: str(input.room) } : {}) };
      const from = str(input.from_date);
      const starts = weeklyMoveStart(ctx.user, e.entryId, move, from);
      if (!starts) return { error: "This class has no session left to move for this week and the following ones. For a single date use move_class_once." };
      // The same time still changes something when an earlier weekly move began in a later week.
      if (day === e.day && startMin === e.startMin && endMin === e.endMin && room === e.room
        && !starts.kept) return { error: "That is already its time." };
      const target = `${DAY_NAMES[day]} ${formatMinutes(startMin)}–${formatMinutes(endMin)}`;
      const scope = { from_date: starts.date, earlier_weeks: "stay as they were" };
      const itself = (x: CalEvent) => x.entryId === e.entryId && (!x.originalDate || !!x.kept);
      const set = professorWeeks(ctx.user.id, e).map(weekSet);
      const fixed = set.length ? { weeks_set_by_professor: set } : {};
      const clash = overlapsFor(ctx.user, { weekday: day, from: starts.date }, startMin, endMin, itself);
      if (input.confirmed !== true) {
        ctx.preview = dayPreview(ctx.user, {
          action: "move", title: `${e.title} (${e.kind})`, when: { weekday: day, from: starts.date }, startMin, endMin, skip: itself,
          from: starts.was,
          roomChange: room && room !== e.room ? { from: e.room, to: room } : undefined,
          change: { tool: "move_class", args: { entry_id: e.entryId, to_weekday: day, start: formatMinutes(startMin), end: formatMinutes(endMin), room: str(input.room), from_date: from } },
        });
        ctx.preview.following = true;
        return { preview_shown: { class: ctx.preview.title, to: target, this_week_and_following: true, ...scope }, overlaps: clash.length ? clash : undefined, ...fixed,
          note: set.length ? `${PREVIEW_NOTE} ${WEEKLY_NOTE}` : PREVIEW_NOTE };
      }
      if (clash.length && input.allow_overlap !== true) return { not_moved: `${e.title} (${e.kind})`, to: target, overlaps: clash, ...fixed, hint: OVERLAP_HINT };
      saveWeeklyMove(ctx.user, e.entryId, move, from, { time: day !== e.day || startMin !== e.startMin || endMin !== e.endMin,
        room: str(input.room) ? room : undefined });
      ctx.changed = true;
      return { moved: `${e.title} (${e.kind})`, to: target, ...scope, room: str(input.room) ?? e.room, overlaps: clash.length ? clash : undefined, ...fixed,
        ...(set.length ? { note: WEEKLY_NOTE } : {}) };
    },
  },
  {
    name: "move_class_once",
    description:
      "Move a single occurrence of a class (for example only next Wednesday's lab) to another date or time in the student's own calendar; every other week stays as it is. Use it whenever the student means one particular day; use move_class only when they want this week and all following ones changed. Without `confirmed` it changes nothing and shows the student a preview of the new day to accept; use that first. A session a professor moved, cancelled or added cannot be moved.",
    input_schema: {
      type: "object",
      properties: {
        course: { type: "string", description: "Course name or acronym." },
        kind: { type: "string", enum: ["course", "seminar", "lab", "project", "other"], description: "Which activity, if the course has several that day." },
        date: { type: "string", format: "date", description: "The date of the occurrence to move, YYYY-MM-DD (as it is now in the calendar)." },
        to_date: { type: "string", format: "date", description: "New date, YYYY-MM-DD. Defaults to the same day." },
        start: { type: "string", description: "New start time, HH:MM. Defaults to the current one." },
        end: { type: "string", description: "New end time, HH:MM. Defaults to keeping the same duration." },
        room: { type: "string", description: "New room, if it changes." },
        confirmed: { type: "boolean", description: "Move now. Only after the student said yes to the preview in words." },
        allow_overlap: { type: "boolean", description: "Move even if the new time overlaps other events; only after the student agreed." },
        entry_id: { type: "number", description: "Internal id of the class, when known; replaces `course` and `kind`." },
        original_date: { type: "string", format: "date", description: "Original occurrence date when multiple weeks now fall on the same day." },
      },
      required: ["date"],
    },
    run(input, ctx) {
      if (!isDate(input.date)) return { error: "date must be YYYY-MM-DD." };
      const date = input.date;
      const course = str(input.course);
      const kind = str(input.kind);
      const entryId = num(input.entry_id);
      if (!course && entryId === undefined) return { error: "Say which class: its course name or acronym." };
      const onDay = eventsBetween(ctx.user, date, date);
      const means = courseMatcher(course ?? "", [...studentCourses(ctx.user), ...onDay.filter((e) => e.type === "class")]);
      const matches = (e: CalEvent) =>
        e.type === "class" && (entryId !== undefined ? e.entryId === entryId : means(e) && (!kind || e.kind === kind));
      const found = onDay.filter((e) => matches(e) && !e.occurrence && (!input.original_date || (e.originalDate ?? e.date) === input.original_date));
      const hits = found.filter((e) => !e.setByProfessor);
      const fixed = found.filter((e) => e.setByProfessor);
      if (!hits.length) {
        if (fixed.length) return professorRefusal(fixed[0].setByProfessor, ctx.locale);
        // The published date of a session the professor has since moved elsewhere or cancelled.
        const semester = currentSemester();
        const week = semester ? studentWeek(ctx.user, semester) : [];
        const mine = entryId !== undefined ? week.filter((e) => e.entryId === entryId) : matchEntries(week, course!, studentCourses(ctx.user), kind);
        const set = mine.flatMap((e) => professorWeeks(ctx.user.id, e)).find((c) => c.date === (str(input.original_date) ?? date));
        if (set) return { ...professorRefusal(set.professor, ctx.locale), session: weekSet(set) };
        return {
          error: `No matching class on ${DAY_NAMES[weekday(date)]} ${date}.`,
          classes_that_day: onDay.filter((e) => e.type === "class").map((e) => `${e.title} (${e.kind}) ${formatMinutes(e.startMin)}–${formatMinutes(e.endMin)}`),
        };
      }
      if (hits.length > 1) {
        const options = moveOptions(hits, input.to_date, input.start, input.end);
        ctx.card = cardForLookup("choose_event_to_move", modelResult(options));
        return { error: "Several classes match. Ask the student to pick one in the event picker already shown.", candidates: options.events };
      }

      const [e] = hits;
      // An occurrence moved before keeps its original date as its identity.
      const original = e.originalDate ?? e.date;
      const toDate = isDate(input.to_date) ? input.to_date : e.date;
      if (isPublicHoliday(toDate)) return { error: "Timetable classes do not run on a public holiday. Ask for another date.", holidays: holidaysBetween(toDate, toDate, ctx.locale) };
      const startMin = parseClock(input.start) ?? e.startMin;
      const endMin = parseClock(input.end) ?? startMin + (e.endMin - e.startMin);
      if (endMin <= startMin || endMin > 24 * 60) return { error: "Invalid new time." };
      const room = str(input.room) ?? e.room;
      if (toDate === e.date && startMin === e.startMin && endMin === e.endMin && room === e.room) return { error: "That is already its time." };

      const label = `${e.title} (${e.kind})`;
      const fromText = `${DAY_NAMES[weekday(e.date)]} ${e.date} ${formatMinutes(e.startMin)}–${formatMinutes(e.endMin)}`;
      const toText = `${DAY_NAMES[weekday(toDate)]} ${toDate} ${formatMinutes(startMin)}–${formatMinutes(endMin)}`;
      const itself = (x: CalEvent) => x.id === e.id;
      const clash = overlapsFor(ctx.user, { date: toDate }, startMin, endMin, itself);
      if (input.confirmed !== true) {
        ctx.preview = dayPreview(ctx.user, {
          action: "move",
          title: label,
          when: { date: toDate },
          startMin,
          endMin,
          from: { date: e.date, startMin: e.startMin, endMin: e.endMin },
          skip: itself,
          roomChange: room && room !== e.room ? { from: e.room, to: room } : undefined,
          change: { tool: "move_class_once", args: { entry_id: e.entryId, date: e.date, original_date: original, to_date: toDate, start: formatMinutes(startMin), end: formatMinutes(endMin), room: str(input.room) } },
        });
        return { preview_shown: { class: label, from: fromText, to: toText, only_this_week: true }, overlaps: clash.length ? clash : undefined,
          ...(fixed.length ? { same_day_set_by_professor: fixed.map(brief) } : {}), note: PREVIEW_NOTE };
      }
      if (clash.length && input.allow_overlap !== true) return { not_moved: label, from: fromText, to: toText, overlaps: clash, hint: OVERLAP_HINT };

      getDb()
        .insert(occurrenceOverrides)
        .values({ userId: ctx.user.id, entryId: e.entryId!, date: original, newDate: toDate, startMin, endMin, room })
        .onConflictDoUpdate({
          target: [occurrenceOverrides.userId, occurrenceOverrides.entryId, occurrenceOverrides.date],
          set: { newDate: toDate, startMin, endMin, room },
        })
        .run();
      ctx.changed = true;
      return { moved: label, from: fromText, to: toText, overlaps: clash.length ? clash : undefined, note: "Only this week; the other weeks keep the usual time." };
    },
  },
  {
    name: "restore_class",
    description:
      "Undo the student's personal changes to a named course (hidden or moved classes, including ones deleted or changed in Google Calendar). Without a course, this undoes every class change. Undoing everything, or more than one course in a reply, waits for the student's yes: call it without confirmed, ask, and after their yes call it again the same way with confirmed: true.",
    input_schema: { type: "object", properties: { course: { type: "string" }, confirmed: { type: "boolean" } } },
    run(input, ctx) {
      const db = getDb();
      const course = str(input.course);
      const weekly = db.select().from(userOverrides).where(eq(userOverrides.userId, ctx.user.id)).all();
      const once = db.select().from(occurrenceOverrides).where(eq(occurrenceOverrides.userId, ctx.user.id)).all();
      const semester = currentSemester();
      // Only classes still in the timetable: Google may remember one an import has since removed.
      const google = semester ? db.select({ id: entries.id }).from(entries)
        .where(and(inArray(entries.id, googleChangedClasses(ctx.user.id)), eq(entries.semesterId, semester.id))).all().map((e) => e.id) : [];
      let wanted: Set<number> | null = null;
      let named: string[] = [];
      if (course) {
        if (!semester) return { error: "No semester configured." };
        // The changed classes themselves: a hidden one is absent from the effective week, and it
        // may belong to a course followed with another group.
        const ids = [...new Set([...weekly, ...once].map((o) => o.entryId).concat(google))];
        const changed = db.select({ entryId: entries.id, title: coursesTable.name, abbr: coursesTable.abbreviation }).from(entries)
          .innerJoin(coursesTable, eq(coursesTable.id, entries.courseId))
          .where(and(inArray(entries.id, ids), eq(entries.semesterId, semester.id))).all();
        const means = courseMatcher(course, [...studentCourses(ctx.user), ...changed]);
        const meant = changed.filter(means);
        wanted = new Set(meant.map((e) => e.entryId));
        named = [...new Set(meant.map((e) => e.title))];
      }
      const pick = <T extends { entryId: number }>(rows: T[]) => (wanted ? rows.filter((o) => wanted.has(o.entryId)) : rows);
      const weeklyHits = pick(weekly);
      const onceHits = pick(once);
      const googleHits = google.filter((id) => !wanted || wanted.has(id));
      // A class changed both here and in Google is one change.
      const weeklyCount = new Set([...weeklyHits.map((o) => o.entryId), ...googleHits]).size;
      // Weeks a weekly move kept as they were go back with it: they are not changes of their own.
      const oneOffs = onceHits.filter((o) => !isKeptWeek(o)).length;
      const restored = weeklyCount + oneOffs;
      // One named course goes at once. More than that in one reply is "restore everything" by another route.
      const together = [...new Set([...(ctx.restoredCourses ?? []), ...named])];
      if (restored && (!course || together.length > 1)) {
        const byNumber = (a: number, b: number) => a - b;
        const t = assistant[ctx.locale ?? ctx.user.locale ?? "ro"].confirm;
        const held = needsYes(ctx, {
          tool: "restore_class", verb: "restore", input,
          target: { weekly: [...new Set([...weeklyHits.map((o) => o.entryId), ...googleHits])].sort(byNumber), once: onceHits.map((o) => o.id).sort(byNumber) },
          question: course
            ? t.restoreCourses(named.map((name) => modelText(name, 120)).join(", "), weeklyCount, oneOffs)
            : t.restore(weeklyCount, oneOffs),
        });
        if (held) return { ...held, weekly_changes: weeklyCount, one_off_moves: oneOffs };
      }
      db.transaction((tx) => {
        if (weeklyHits.length) tx.delete(userOverrides).where(and(eq(userOverrides.userId, ctx.user.id), inArray(userOverrides.id, weeklyHits.map((o) => o.id)))).run();
        if (onceHits.length) tx.delete(occurrenceOverrides).where(and(eq(occurrenceOverrides.userId, ctx.user.id), inArray(occurrenceOverrides.id, onceHits.map((o) => o.id)))).run();
      });
      // As the calendar's reset button does.
      for (const id of googleHits) resetGoogleClass(ctx.user.id, id);
      if (restored) {
        ctx.changed = true;
        ctx.restoredCourses = together;
      }
      return { restored };
    },
  },
  {
    name: "add_personal_event",
    description:
      "Add the student's own event to their calendar: either once on a date or every week on a weekday. Without `confirmed` it saves nothing and shows the student a preview of that day to accept; use that first. With confirmed: true it saves, refusing an overlap unless allow_overlap is true.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string" },
        date: { type: "string", format: "date", description: "YYYY-MM-DD for a one-off event." },
        weekday: { type: "number", description: "1 = Monday … 7 = Sunday for a weekly event (instead of `date`)." },
        start: { type: "string", description: "HH:MM" },
        end: { type: "string", description: "HH:MM" },
        location: { type: "string" },
        confirmed: { type: "boolean", description: "Save now. Only after the student said yes to the preview in words." },
        allow_overlap: { type: "boolean", description: "Add even if it overlaps other events; only after the student agreed." },
      },
      required: ["title", "start", "end"],
    },
    run(input, ctx) {
      const title = str(input.title)?.slice(0, 120);
      const startMin = parseClock(input.start);
      const endMin = parseClock(input.end);
      const day = num(input.weekday);
      const date = isDate(input.date) ? input.date : undefined;
      if (!title || startMin === undefined || endMin === undefined || endMin <= startMin) return { error: "A title and a valid start/end time are required." };
      if (!date && !(day && Number.isInteger(day) && day >= 1 && day <= 7)) return { error: "Give either a date or a weekday." };
      const when = date ? `${DAY_NAMES[weekday(date)]} ${date} ${formatMinutes(startMin)}–${formatMinutes(endMin)}` : `every ${DAY_NAMES[day!]} ${formatMinutes(startMin)}–${formatMinutes(endMin)}`;
      const clash = overlapsFor(ctx.user, date ? { date } : { weekday: day! }, startMin, endMin);
      const location = str(input.location) ?? null;
      if (input.confirmed !== true) {
        ctx.preview = dayPreview(ctx.user, {
          action: "add",
          title,
          when: date ? { date } : { weekday: day! },
          startMin,
          endMin,
          change: {
            tool: "add_personal_event",
            args: { title, date, weekday: date ? undefined : day, start: formatMinutes(startMin), end: formatMinutes(endMin), location: location ?? undefined },
          },
        });
        return { preview_shown: { title, when }, overlaps: clash.length ? clash : undefined, note: PREVIEW_NOTE };
      }
      if (clash.length && input.allow_overlap !== true) return { not_added: title, when, overlaps: clash, hint: OVERLAP_HINT };
      getDb()
        .insert(personalEvents)
        .values({ userId: ctx.user.id, title, date: date ?? null, day: date ? null : day!, startMin, endMin, location })
        .run();
      ctx.changed = true;
      return { added: title, when, overlaps: clash.length ? clash : undefined };
    },
  },
  {
    name: "move_personal_event",
    description:
      "Reschedule one of the student's own events (ones they added, such as appointments or meetings) to another time or day. Identify it by `id` (personal_event_id from get_schedule) or by title, a date it is on, and its current start. A weekly event moves as a whole series. Without `confirmed` it changes nothing and shows the student a preview of the day to accept; use that first. With confirmed: true it moves, refusing an overlap unless allow_overlap is true.",
    input_schema: {
      type: "object",
      properties: {
        id: { type: "number", description: "personal_event_id from get_schedule." },
        title: { type: "string", description: "Part of the event's title." },
        date: { type: "string", format: "date", description: "A date the event is on now, YYYY-MM-DD." },
        start: { type: "string", description: "Its current start time, HH:MM." },
        new_date: { type: "string", format: "date", description: "New date for a one-off event, YYYY-MM-DD." },
        new_weekday: { type: "number", description: "New weekday for a weekly event (1 = Monday … 7 = Sunday)." },
        new_start: { type: "string", description: "New start time, HH:MM. Defaults to the current one." },
        new_end: { type: "string", description: "New end time, HH:MM. Defaults to keeping the same duration." },
        confirmed: { type: "boolean", description: "Move now. Only after the student said yes to the preview in words." },
        allow_overlap: { type: "boolean", description: "Move even if the new time overlaps other events; only after the student agreed." },
      },
    },
    run(input, ctx) {
      const id = num(input.id);
      const title = str(input.title);
      const onDate = isDate(input.date) ? input.date : undefined;
      const currentStart = parseClock(input.start);
      if (id === undefined && !title && !onDate && currentStart === undefined) return { error: "Say which event: its id, title, or date and start time." };

      const db = getDb();
      const hits = db
        .select()
        .from(personalEvents)
        .where(eq(personalEvents.userId, ctx.user.id))
        .all()
        .filter(
          (p) =>
            (id === undefined || p.id === id) &&
            (!title || fold(p.title).includes(fold(title))) &&
            (!onDate || (p.date ? p.date === onDate : p.day === weekday(onDate))) &&
            (currentStart === undefined || p.startMin === currentStart),
        );
      if (!hits.length) {
        return {
          error: "None of the student's own events matches.",
          hint: "Only events the student added move this way; look at get_schedule. Classes use move_class, and exams cannot be moved.",
        };
      }
      if (hits.length > 1) {
        const dates = new Set(hits.map((p) => p.date ?? onDate ?? nextOnWeekday(p.day!)));
        const ids = new Set(hits.map((p) => p.id));
        const events = [...dates].sort().flatMap((d) => eventsBetween(ctx.user, d, d).filter((e) => e.personalId && ids.has(e.personalId)));
        ctx.card = cardForLookup("choose_event_to_move", modelResult(moveOptions(events, input.new_date, input.new_start, input.new_end)));
        return { error: "Several events match. Ask the student to pick one in the event picker already shown.", candidates: hits.map(describePersonal) };
      }

      const [p] = hits;
      const timing = p.calendarTiming;
      if (timing && !canMovePersonalInChat(editorInterval(timing), !!timing.recurrence?.length)) {
        return { error: "Open this event in the calendar to edit its dates or recurrence." };
      }
      const startMin = parseClock(input.new_start) ?? p.startMin;
      const endMin = parseClock(input.new_end) ?? startMin + (p.endMin - p.startMin);
      if (endMin <= startMin || endMin > 24 * 60) return { error: "Invalid new time." };
      let date = p.date;
      let day = p.day;
      if (p.date) {
        if (isDate(input.new_date)) date = input.new_date;
        else if (input.new_weekday !== undefined) return { error: "This is a one-off event; give new_date instead of new_weekday." };
      } else {
        const newDay = num(input.new_weekday) ?? (isDate(input.new_date) ? weekday(input.new_date) : undefined);
        if (newDay !== undefined) {
          if (!Number.isInteger(newDay) || newDay < 1 || newDay > 7) return { error: "new_weekday must be 1 (Monday) to 7 (Sunday)." };
          day = newDay;
        }
      }
      if (date === p.date && day === p.day && startMin === p.startMin && endMin === p.endMin) return { error: "That is already its time." };

      const before = describePersonal(p);
      const after = describePersonal({ ...p, date, day, startMin, endMin });
      const clash = overlapsFor(ctx.user, date ? { date } : { weekday: day ?? 0 }, startMin, endMin, (e) => e.personalId === p.id);
      if (input.confirmed !== true) {
        ctx.preview = dayPreview(ctx.user, {
          action: "move",
          title: p.title,
          when: date ? { date } : { weekday: day ?? 0 },
          startMin,
          endMin,
          from: { date: p.date ?? nextOnWeekday(p.day ?? 1), startMin: p.startMin, endMin: p.endMin },
          skip: (e) => e.personalId === p.id,
          change: {
            tool: "move_personal_event",
            args: { id: p.id, new_date: p.date ? date : undefined, new_weekday: p.date ? undefined : day, new_start: formatMinutes(startMin), new_end: formatMinutes(endMin) },
          },
        });
        return { preview_shown: { title: p.title, from: before.when, to: after.when }, overlaps: clash.length ? clash : undefined, note: PREVIEW_NOTE };
      }
      if (clash.length && input.allow_overlap !== true) {
        return { not_moved: p.title, from: before.when, to: after.when, overlaps: clash, hint: OVERLAP_HINT };
      }
      const updatedTiming = timing && date ? editedInterval(date, date, startMin, endMin, false, timing) : null;
      db.update(personalEvents)
        .set(updatedTiming ? { calendarTiming: updatedTiming, ...personalTimes(updatedTiming) } : { date, day, startMin, endMin })
        .where(and(eq(personalEvents.id, p.id), eq(personalEvents.userId, ctx.user.id)))
        .run();
      ctx.changed = true;
      return {
        moved: p.title,
        from: before.when,
        to: after.when,
        overlaps: clash.length ? clash : undefined,
        note: p.date ? undefined : "Weekly event: every week moved.",
      };
    },
  },
  {
    name: "remove_personal_event",
    description:
      "Delete one personal event by id or part of its title. If several match, ask which one; for all matches pass all: true. Nothing is deleted until the student says yes: call it without confirmed, ask, and after their yes call it again with confirmed: true.",
    input_schema: {
      type: "object",
      properties: {
        id: { type: "number", description: "personal_event_id from get_schedule." },
        title: { type: "string", description: "Part of the event's title." },
        all: { type: "boolean", description: "Delete every matching event; only when the student asked for all of them." },
        confirmed: { type: "boolean", description: "Only after the student confirmed deleting the matches." },
      },
    },
    run(input, ctx) {
      const id = num(input.id);
      const q = fold(str(input.title) ?? "");
      if (id === undefined && !q) return { error: "Give the event's id or part of its title." };
      const db = getDb();
      const hits = db
        .select()
        .from(personalEvents)
        .where(eq(personalEvents.userId, ctx.user.id))
        .all()
        .filter((p) => (id === undefined || p.id === id) && (!q || fold(p.title).includes(q)));
      if (hits.length > 1 && input.all !== true) return { error: "Several events match; ask which one.", candidates: hits.map(describePersonal) };
      if (hits.length) {
        const locale = ctx.locale ?? ctx.user.locale ?? "ro";
        const t = assistant[locale].confirm;
        const listed = hits.slice(0, 8).map((p) => t.ownEvent(modelText(p.title, 80), `${p.date
          ? formatDate(p.date, undefined, locale) : t.everyWeek(dayName(p.day ?? 1, locale))}, ${formatMinutes(p.startMin)}–${formatMinutes(p.endMin)}`));
        const held = needsYes(ctx, {
          tool: "remove_personal_event", verb: "remove", input,
          target: hits.map((p) => p.id).sort((a, b) => a - b),
          question: t.deleteEvents(listed.join(", "), hits.length - listed.length),
        });
        if (held) return { ...held, count: hits.length, matches: hits.map(describePersonal) };
      }
      if (hits.length) db.delete(personalEvents).where(and(eq(personalEvents.userId, ctx.user.id), inArray(personalEvents.id, hits.map((p) => p.id)))).run();
      if (hits.length) ctx.changed = true;
      return { removed: hits.map((p) => describePersonal(p)) };
    },
  },
  {
    name: "email_calendar",
    description:
      "E-mail the student's .ics calendar. The saved export and sign-in addresses need no confirmation. To any other address nothing is sent until the student says yes: call it without confirmed, ask, and after their yes call it again with the same address and confirmed: true.",
    input_schema: { type: "object", properties: { to: { type: "string", description: "The exact recipient requested. Defaults to the saved export or sign-in address." }, confirmed: { type: "boolean" } } },
    async run(input, ctx) {
      const { user, locale } = ctx;
      const to = str(input.to);
      if (input.to !== undefined && (!to || !isEmail(to))) return { error: "Ask for one valid e-mail address." };
      const knownAddress = to && [user.email, user.exportEmail].find((address) => address && normalizeEmail(address) === normalizeEmail(to));
      if (to && !knownAddress) {
        const held = needsYes(ctx, {
          tool: "email_calendar", verb: "send", input, target: normalizeEmail(to),
          question: assistant[ctx.locale ?? user.locale ?? "ro"].confirm.email(to),
        });
        if (held) return { ...held, recipient: to };
      }
      const result = await emailCalendar(user, knownAddress || to, undefined, user.locale ?? locale ?? "en", { rememberAddress: false });
      if (!result.ok) return { error: result.error };
      ctx.emailedTo = result.sentTo;
      return {
        sent_to: result.sentTo,
        note: "Tell them where it went, that they can open the attachment or import it (the e-mail explains how), and that the address can be changed in Settings.",
      };
    },
  },
];

/** Every tool the assistant can call: the calendar core, then studying, people and app settings. */
export const TOOLS: AssistantTool[] = [...CORE_TOOLS, ...STUDY_TOOLS, ...PEOPLE_TOOLS, ...APP_TOOLS];
const previewTools = new Set<string>(["add_personal_event", "move_personal_event", "move_class_once", "move_class"]);
const NOT_SAVED_NOTE =
  "Nothing was saved: a confirmation in words only saves the preview the student was already shown. They now see this one as a preview; say it is not saved yet and ask them to press Accept.";

/** Tells the model that a preview it made earlier in this turn is gone, so it does not claim both. */
function withDropped(result: unknown, earlier: StoredPreview) {
  const value = result as Record<string, unknown>;
  const dropped = `The earlier preview (${earlier.title}, ${earlier.date} ${earlier.start}–${earlier.end}) is no longer shown and was not saved: only one preview fits in a reply. Say so, and offer it again after this one.`;
  return { ...value, not_saved_earlier_preview: dropped };
}

/** Runs a tool; for an asynchronous tool the result is a promise, which callers await. */
export function runTool(name: string, input: unknown, ctx: ToolContext): unknown {
  const tool = TOOLS.find((t) => t.name === name);
  const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const supportsCard = tool && "show_card" in tool.input_schema.properties;
  const background = supportsCard && args.show_card === false;
  // A new lookup of the same kind supersedes the previous result. Looking up a supporting fact
  // keeps the card the student asked for: in the background, or with a tool that shows no card
  // of its own ("what do I have tomorrow, and how do I get to ASPC?"). A change or a choice in
  // the same turn hides the card where the reply is put together.
  if (supportsCard ? !background : !tool) ctx.card = undefined;
  if (!tool) return { error: `Unknown tool: ${name}` };
  try {
    for (const [key, schema] of Object.entries(tool.input_schema.properties)) {
      if (schema && typeof schema === "object" && "format" in schema && schema.format === "date" && args[key] !== undefined && !isDate(args[key])) {
        return { error: `${key} must be a real calendar date (YYYY-MM-DD). Ask the student to correct it.` };
      }
    }
    const changesCalendar = previewTools.has(tool.name);
    // One reply shows one preview: what an earlier call of this turn proposed is replaced.
    let earlier: StoredPreview | undefined;
    if (changesCalendar || name === "choose_event_to_move") {
      earlier = ctx.preview;
      ctx.preview = undefined;
      ctx.choices = undefined;
    }
    let result: unknown;
    let proposed: StoredPreview | undefined;
    if (changesCalendar && args.confirmed === true && ctx.confirmPreview) {
      result = tool.run({ ...args, confirmed: false }, ctx);
      proposed = ctx.preview;
      const saved = proposed && ctx.confirmPreview(proposed);
      if (saved) {
        ctx.preview = undefined;
        ctx.changed = true;
        ctx.savedReply = saved;
        result = { saved: true, confirmation: saved };
      } else if (proposed) {
        result = { ...(result as object), not_saved: true, note: NOT_SAVED_NOTE };
      }
    } else {
      result = tool.run(args, ctx);
      proposed = ctx.preview;
    }
    // Without confirmPreview a confirmed call saves at once and leaves no preview: nothing is lost then.
    const savedAtOnce = changesCalendar && args.confirmed === true && !ctx.confirmPreview;
    if (earlier && !savedAtOnce && JSON.stringify(earlier.change) !== JSON.stringify(proposed?.change)) result = withDropped(result, earlier);
    // One reply asks for one yes: a preview made after a held action takes its place.
    if (changesCalendar && ctx.preview && ctx.pending) {
      result = { ...(result as object), no_longer_waiting: `Only one thing can wait for a yes per reply. Not done and no longer asked: ${ctx.pending.question}` };
      ctx.pending = undefined;
    }
    if (result instanceof Promise) return result.then((value) => modelResult(value)).catch((err: Error) => modelResult({ error: err.message }));
    const value = modelResult(result);
    if (supportsCard && value && typeof value === "object") {
      if (!background) ctx.card = cardForLookup(name, value);
      return { ...value, chat_card: ctx.card?.type ?? null };
    }
    return value;
  } catch (err) {
    return modelResult({ error: (err as Error).message });
  }
}
