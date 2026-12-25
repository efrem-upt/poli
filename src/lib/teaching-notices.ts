import "server-only";
import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { semesters, userExtraCourses } from "@/db/schema";
import type { Locale } from "@/i18n/config";
import { messages } from "@/i18n/messages";
import type { User } from "./auth";
import { changesBySession, sharingGroups, teachingRows, type ClassChange } from "./class-changes";
import { kindLabel } from "./kinds";
import { meetingsOf } from "./meetings";
import type { NotificationLink } from "./notification-timing";
import { followedClasses, optedOut, professorChanges, studentWeek, type Semester } from "./schedule";
import { addDays, capitalize, formatDate, formatMinutes, localInstant, nowLocal, weekEnd } from "./time";

/** Something a professor changed or added that reaches this student and is still ahead. */
export interface TeachingNotice extends NotificationLink {
  /** The first date it concerns that has not passed. */
  date: string;
  startMin: number;
  expiresAt: number;
}

/** What one term of the student's timetable says about the sessions that changed. */
function termView(user: User, semester: Semester) {
  return { ...professorChanges(user, semester), week: studentWeek(user, semester) };
}

/** Professors' changes, tests, exams and extra classes for the student, soonest first. */
export function teachingNotices(user: User, locale: Locale, at: Date = new Date()): TeachingNotice[] {
  if (!user.groupId) return [];
  const db = getDb();
  const extra = db.select({ groupId: userExtraCourses.groupId }).from(userExtraCourses)
    .where(eq(userExtraCourses.userId, user.id)).all();
  const rows = teachingRows(sharingGroups([...new Set([user.groupId, ...extra.map((e) => e.groupId)])]), user.id, { withRevoked: true });
  if (!rows.changes.length && !rows.events.length) return [];

  const m = messages[locale];
  const t = m.notifications.changes;
  const today = nowLocal(at).date;
  const followed = followedClasses(user);
  const classOf = followed.of;
  const left = optedOut(user.id, followed);
  const when = (date: string, minutes: number) =>
    `${formatDate(date, { weekday: "short", day: "numeric", month: "short" }, locale)} · ${formatMinutes(minutes)}`;
  const line = (parts: Array<string | null | false>) => capitalize(parts.filter(Boolean).join(" · "));
  const endOf = (date: string) => localInstant(`${addDays(date, 1)}T00:00`)!;
  const notices: TeachingNotice[] = [];

  const changes = rows.changes.filter((c) => classOf(c));
  const meetings = meetingsOf(db, changes);
  const active = changesBySession(changes.filter((c) => c.revokedAt === null));
  // A withdrawn change is news only while nothing else is in force for that session.
  const meeting = (c: ClassChange) => `${c.courseKey}|${c.kind}|${c.date}|${c.startMin}|${c.slotOption}|${c.publishedRoom ?? ""}`;
  const held = new Set([...active.values()].map(meeting));
  const restored = new Map(changes.filter((c) => c.revokedAt !== null && !held.has(meeting(c)))
    .sort((a, b) => a.updatedAt - b.updatedAt).map((c) => [meeting(c), c]));
  const terms: Semester[] = db.select().from(semesters).all()
    .map((s) => ({ ...s, weeks: JSON.parse(s.teachingWeeks) as string[] }));
  const views = new Map<number, ReturnType<typeof termView>>();

  // Moving "this and all following weeks" makes one row per date: they are announced together.
  const grouped = new Map<string, Array<{ change: ClassChange; entryId?: number; first: string; last: string }>>();
  for (const change of [...active.values(), ...restored.values()].sort((a, b) => a.date.localeCompare(b.date))) {
    const dates = [change.date, change.newDate].sort();
    const first = dates.find((d) => d >= today);
    if (!first) continue;
    // The semester ends on a Friday, and a Saturday class still belongs to it.
    const term = terms.find((s) => change.date >= s.startDate && change.date <= weekEnd(s.endDate));
    let entryId: number | undefined;
    if (term) {
      let view = views.get(term.id);
      if (!view) views.set(term.id, view = termView(user, term));
      const attended = view.week.find((e) => meetings.get(change.id)!.includes(e.entryId));
      // A change to a lab slot the student does not attend is not theirs to hear about.
      if (change.revokedAt === null ? !view.applied.has(change.id) : !attended) continue;
      entryId = view.moved.find((x) => x.change.id === change.id)?.entry.id ?? attended?.entryId;
    }
    const status = change.revokedAt !== null ? "restored" : change.cancelled ? "cancelled" : "moved";
    const key = [change.courseKey, change.groupId, change.kind, change.studentId ?? "", change.startMin, change.publishedRoom ?? "", status, change.updatedAt].join("|");
    const item = { change, entryId, first, last: dates[1] };
    const list = grouped.get(key);
    if (list) list.push(item);
    else grouped.set(key, [item]);
  }

  for (const [key, list] of grouped) {
    const [{ change, entryId, first }] = list;
    const status = change.revokedAt !== null ? "restored" : change.cancelled ? "cancelled" : "moved";
    const professor = change.professor ?? m.common.time.aProfessor;
    const was = when(change.date, change.startMin);
    const now = when(change.newDate, change.newStartMin);
    const more = list.length > 1 && t.more(list.length - 1);
    const detail = status === "moved"
      ? [t.now(now), change.room && m.exams.card.room(change.room), t.was(was), professor, change.note, more]
      : status === "cancelled"
        // A class cancelled after being moved is named by the time students last had for it.
        ? [now, professor, change.note, more]
        : [t.backOn(was), !change.cancelled && t.notOn(now), professor, more];
    // A moved class is shown where it is now, a restored one where it is again.
    const target = status === "moved" && change.newDate >= today ? change.newDate
      : change.date >= today ? change.date : first;
    const occurrence = status !== "cancelled" && entryId && target === (status === "moved" ? change.newDate : change.date);
    notices.push({
      id: `teaching:change:${key}`,
      category: t[status],
      title: `${classOf(change)!.name} · ${kindLabel(change.kind, locale)}`,
      detail: line(detail),
      href: `/?${new URLSearchParams({ date: target, ...(occurrence ? { event: `e:${entryId}:${change.date}` } : {}) })}`,
      date: first,
      startMin: change.startMin,
      expiresAt: endOf(list.reduce((latest, x) => (x.last > latest ? x.last : latest), first)),
    });
  }

  for (const event of rows.events) {
    const found = classOf(event, { fixedOnly: event.studentId === null });
    if (!found || event.date < today) continue;
    if (event.type === "session" && event.studentId === null && left(event)) continue;
    const withdrawn = event.revokedAt !== null;
    notices.push({
      id: `teaching:event:${event.id}:${event.updatedAt}`,
      category: (withdrawn ? t.withdrawn : t.added)[event.type],
      title: event.type === "session" ? `${found.name} · ${kindLabel(event.kind, locale)}` : found.name,
      detail: line([event.title, when(event.date, event.startMin), event.room && m.exams.card.room(event.room),
        event.professor ?? m.common.time.aProfessor, !withdrawn && event.note]),
      href: withdrawn ? `/?date=${event.date}`
        : event.type === "session" ? `/?${new URLSearchParams({ date: event.date, event: `s:${event.id}` })}`
        : `/exams#assessment-${event.id}`,
      date: event.date,
      startMin: event.startMin,
      expiresAt: endOf(event.date),
    });
  }

  return notices.sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);
}
