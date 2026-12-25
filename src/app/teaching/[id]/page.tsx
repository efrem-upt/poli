import Link from "next/link";
import { notFound } from "next/navigation";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { EventForm } from "@/components/teaching/EventForm";
import { UndoButton, WithdrawButton } from "@/components/teaching/RowButtons";
import { SessionActions } from "@/components/teaching/SessionActions";
import type { Locale } from "@/i18n/config";
import { getLocale, getT } from "@/i18n/server";
import { requireProfessor, type User } from "@/lib/auth";
import {
  classArrangements, classRoster, classSessions, publishedSessions, requireClass, sharedWith, studentBusy,
  TeachingError, type TeachingClass,
} from "@/lib/teaching";
import { addDays, capitalize, formatDateRange, formatMinutes, formatTimeSlot, mondayOf, nowLocal } from "@/lib/time";
import { describeSlot, isDate, REST_OF_TERM, shortDate, termEnd } from "../dates";

export async function generateMetadata() {
  const t = await getT();
  return { title: t.teaching.title };
}

type Arrangements = ReturnType<typeof classArrangements>["changes"];

function findClass(user: User, id: string, locale: Locale) {
  try {
    return requireClass(user, /^\d+$/.test(id) ? Number(id) : NaN, locale);
  } catch (error) {
    if (error instanceof TeachingError) notFound();
    throw error;
  }
}

/** Each meeting still ahead, with the change for the whole class and those for single students. */
function sessionRows(cls: TeachingClass, today: string, changes: Arrangements) {
  const rows = classSessions(cls, today, REST_OF_TERM).map((s) => ({ ...s, individual: [] as Arrangements }));
  for (const change of changes) {
    if (change.studentId === null) continue;
    const of = (s: { date: string; entryId: number }) => s.date === change.date && change.entryIds.includes(s.entryId);
    let row = rows.find(of);
    if (!row) {
      // One student's class moved from a day that has passed to one still ahead.
      const published = publishedSessions(cls, change.date, change.date).find(of);
      if (!published) continue;
      rows.push(row = { ...published, entryIds: change.entryIds, change: null, individual: [] });
    }
    row.individual.push(change);
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);
}

/** Whether two changes put a class at the same time and place, with the same note. */
const sameArrangement = (a: Arrangements[number], b: Arrangements[number]) =>
  a.newDate === b.newDate && a.newStartMin === b.newStartMin && a.newEndMin === b.newEndMin && a.room === b.room && a.note === b.note;

/** Rows that say the same thing to different students are shown as one entry. */
function alike<T>(items: T[], what: (item: T) => unknown[]) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = JSON.stringify(what(item));
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.values()];
}

/** Busy times with overlaps joined: how many things fill an hour is not the professor's to see. */
function busyBlocks(slots: { startMin: number; endMin: number }[]) {
  const blocks: { startMin: number; endMin: number }[] = [];
  for (const { startMin, endMin } of slots) {
    const last = blocks.at(-1);
    if (last && startMin <= last.endMin) last.endMin = Math.max(last.endMin, endMin);
    else blocks.push({ startMin, endMin });
  }
  return blocks;
}

/** One class: its coming sessions, what the professor added to it, and its students. */
export default async function ClassPage({ params, searchParams }: PageProps<"/teaching/[id]">) {
  const user = await requireProfessor();
  const messages = await getT();
  const t = messages.teaching;
  const locale = await getLocale();
  const cls = findClass(user, (await params).id, locale);
  const roster = classRoster(cls);
  const query = await searchParams;
  const all = query.all === "1";
  const selected = roster.find((s) => s.id === query.student);
  const today = nowLocal().date;
  const minDate = today > cls.semester.startDate ? today : cls.semester.startDate;
  const maxDate = termEnd(cls.semester);
  const monday = mondayOf(isDate(query.week) ? query.week : today);

  const { changes, events } = classArrangements(cls, today);
  const rows = sessionRows(cls, today, changes);
  const until = addDays(today, 41);
  const soon = rows.filter((r) => r.date <= until
    || [r.change, ...r.individual].some((c) => c && !c.cancelled && c.newDate <= until));
  const shown = all ? rows : soon;
  const added = alike(events, (e) =>
    [e.type, e.title, e.date, e.startMin, e.endMin, e.room, e.note, e.studentId === null ? e.id : "students"]);
  const busy = selected ? studentBusy(cls, selected.id, monday, addDays(monday, 6)) : [];
  const shared = sharedWith(cls, locale);
  // Changes whose meeting an import has since moved or removed: students no longer see them.
  const orphans = changes.filter((c) => !c.entryIds.length && (c.date >= today || (!c.cancelled && c.newDate >= today)));
  // The dates one "this and all following" wrote for a student share their time of writing.
  const fromHere = (group: Arrangements) => changes
    .filter((c) => c.date >= group[0].date && group.some((g) => g.studentId === c.studentId && g.updatedAt === c.updatedAt));
  const undo = (group: Arrangements) => {
    if (group[0].date < today) return null;
    const series = fromHere(group);
    const dates = new Set(series.map((c) => c.date)).size;
    return (
      <div className="flex flex-wrap gap-x-4">
        <UndoButton assignmentId={cls.id} ids={group.map((c) => c.id)} />
        {dates > 1 && <UndoButton assignmentId={cls.id} ids={series.map((c) => c.id)} label={t.sessions.undoFollowing(dates)} />}
      </div>
    );
  };

  const link = (next: { all?: boolean; student?: string; week?: string }, hash: string) => {
    const search = new URLSearchParams();
    if (next.all ?? all) search.set("all", "1");
    const student = next.student ?? selected?.id;
    if (student) search.set("student", student);
    if (next.week) search.set("week", next.week);
    return `/teaching/${cls.id}${search.size ? `?${search}` : ""}#${hash}`;
  };
  const state = (c: Arrangements[number] | NonNullable<(typeof rows)[number]["change"]>, room: string | null) =>
    c.cancelled
      ? c.auto ? t.sessions.notHeld : t.sessions.cancelled
      : t.sessions.movedTo(describeSlot({ date: c.newDate, startMin: c.newStartMin, endMin: c.newEndMin, room: c.room ?? room }, locale));

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      <header>
        <Link href="/teaching" className="inline-flex min-h-9 items-center gap-1 text-sm font-medium text-brand-700 hover:underline">
          <ChevronLeft size={15} aria-hidden />{t.back}
        </Link>
        <h1 className="page-heading break-words">{cls.courseName}</h1>
        <p className="mt-1 text-sm text-slate-600">
          {messages.common.kinds[cls.kind]} · {cls.groupLabel} · {t.students(roster.filter((s) => s.inClass).length)}
        </p>
        {shared.length > 0 && <p className="mt-1 break-words text-sm text-slate-600">{t.sessions.sharedWith(shared.join(", "))}</p>}
      </header>

      <section id="sessions" className="card scroll-mt-20 p-4 sm:p-6">
        <h2 className="text-base font-semibold">{t.sessions.title}</h2>
        <p className="mt-1 text-sm text-slate-600">{t.sessions.hint}</p>
        {shown.length ? (
          <ul className="mt-2 divide-y divide-slate-100">
            {shown.map((row) => {
              const moved = row.change && !row.change.cancelled ? row.change : null;
              const start = moved?.newStartMin ?? row.startMin;
              const end = moved?.newEndMin ?? row.endMin;
              // A class moved from a day that has passed can still be changed until it takes place,
              // for the whole class if it was moved for all, else for the students it is pending for.
              const passed = row.date < today;
              const stillAhead = (c: { cancelled: boolean; newDate: string }) => !c.cancelled && c.newDate >= today;
              const forAll = !passed || (!!row.change && stillAhead(row.change));
              const waiting = forAll ? [] : row.individual.filter(stillAhead);
              const shownMove = moved ?? (waiting[0] && !waiting[0].cancelled ? waiting[0] : null);
              const change = row.change && changes.find((c) => c.id === row.change!.id);
              return (
                <li key={`${row.date}|${row.entryId}`} className="space-y-2 py-4">
                  <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                    <div className="min-w-0">
                      <p className={`font-medium ${row.change ? "text-slate-500 line-through" : ""}`}>{capitalize(describeSlot(row, locale))}</p>
                      {row.isSlotOption && <p className="text-xs text-slate-500">{t.sessions.slotOption}</p>}
                      {row.change && (
                        <>
                          <p className={`text-sm font-medium ${row.change.cancelled ? "text-red-700" : "text-amber-800"}`}>
                            {state(row.change, row.room)}
                          </p>
                          {row.change.note && <p className="break-words text-sm text-slate-600">{row.change.note}</p>}
                          {change && undo([change])}
                        </>
                      )}
                    </div>
                    {(forAll || waiting.length > 0) && (
                      <SessionActions
                        single={passed}
                        chosenOnly={!forAll}
                        assignmentId={cls.id}
                        date={row.date}
                        startMin={row.startMin}
                        entryId={row.entryId}
                        when={describeSlot({ ...row, room: null }, locale)}
                        current={{
                          date: shownMove?.newDate ?? row.date,
                          start: formatMinutes(shownMove?.newStartMin ?? start),
                          end: (shownMove?.newEndMin ?? end) > (shownMove?.newStartMin ?? start) ? formatMinutes(shownMove?.newEndMin ?? end) : "",
                          room: shownMove?.room ?? row.room ?? "",
                          note: shownMove?.note ?? "",
                        }}
                        roster={forAll
                          ? roster.filter((s) => s.entryIds.some((id) => row.entryIds.includes(id)))
                          : roster.filter((s) => waiting.some((c) => c.studentId === s.id))}
                        preselected={waiting.filter((c) => sameArrangement(c, waiting[0])).flatMap((c) => c.studentId ?? [])}
                        minDate={minDate}
                        maxDate={maxDate}
                      />
                    )}
                  </div>
                  {alike(row.individual, (c) => [c.cancelled, c.newDate, c.newStartMin, c.newEndMin, c.room, c.note]).map((group) => (
                    <div key={group[0].id} className="rounded-xl bg-slate-50 px-3 py-2 text-sm">
                      <p className="break-words">
                        <span className="font-medium">{t.onlyFor(group.map((c) => c.student).join(", "))}:</span> {state(group[0], row.room)}
                      </p>
                      {group[0].note && <p className="break-words text-slate-600">{group[0].note}</p>}
                      {undo(group)}
                    </div>
                  ))}
                </li>
              );
            })}
          </ul>
        ) : <p className="mt-3 text-sm text-slate-600">{t.sessions.empty}</p>}
        {orphans.length > 0 && (
          <div className="mt-3 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm">
            <h3 className="font-semibold">{t.sessions.attention}</h3>
            <p className="text-slate-700">{t.sessions.attentionHint}</p>
            <ul className="mt-2 space-y-2">
              {orphans.map((c) => (
                <li key={c.id}>
                  <p className="break-words">
                    {capitalize(describeSlot({ date: c.date, startMin: c.startMin, endMin: c.startMin }, locale))}: {state(c, null)}
                    {c.student ? ` (${t.onlyFor(c.student)})` : ""}
                  </p>
                  <UndoButton assignmentId={cls.id} ids={[c.id]} />
                </li>
              ))}
            </ul>
          </div>
        )}
        {(all || rows.length > soon.length) && (
          <Link href={link({ all: !all }, "sessions")} className="btn-secondary mt-2">
            {all ? t.sessions.showLess : t.sessions.showAll}
          </Link>
        )}
      </section>

      <section id="events" className="card scroll-mt-20 p-4 sm:p-6">
        <h2 className="text-base font-semibold">{t.events.title}</h2>
        {added.length ? (
          <ul className="mt-2 divide-y divide-slate-100">
            {added.map((group) => {
              const event = group[0];
              const name = [t.events.types[event.type], event.title].filter(Boolean).join(": ");
              return (
                <li key={event.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 py-3">
                  <div className="min-w-0 text-sm">
                    <p className="break-words text-base font-medium">{name}</p>
                    <p className="text-slate-700">{capitalize(describeSlot(event, locale))}</p>
                    <p className="break-words text-slate-600">
                      {event.studentId === null ? t.wholeClass : t.onlyFor(group.map((e) => e.student).join(", "))}
                    </p>
                    {event.note && <p className="break-words text-slate-600">{event.note}</p>}
                  </div>
                  <WithdrawButton assignmentId={cls.id} ids={group.map((e) => e.id)} what={`${name} (${shortDate(event.date, locale)})`} />
                </li>
              );
            })}
          </ul>
        ) : <p className="mt-1 text-sm text-slate-600">{t.events.empty}</p>}
        <details className="mt-3 border-t border-slate-100 pt-3">
          <summary className="min-h-9 py-1.5 text-sm font-semibold text-brand-700">{t.events.add}</summary>
          <div className="mt-3">
            <EventForm assignmentId={cls.id} roster={roster} minDate={minDate} maxDate={maxDate} />
          </div>
        </details>
      </section>

      <section id="students" className="card scroll-mt-20 p-4 sm:p-6">
        <h2 className="text-base font-semibold">{t.roster.title}</h2>
        <p className="mt-1 text-sm text-slate-600">{roster.length ? t.roster.hint : t.form.noStudents}</p>
        <ul className="mt-2 divide-y divide-slate-100">
          {roster.map((student) => (
            <li key={student.id} id={`student-${student.id}`} className="scroll-mt-20 py-1">
              <Link
                href={link({ student: student.id, week: isDate(query.week) ? monday : undefined }, `student-${student.id}`)}
                aria-current={selected?.id === student.id ? "true" : undefined}
                className="block rounded-lg px-2 py-1.5 hover:bg-slate-50 aria-[current]:bg-brand-50"
              >
                <span className="block break-words text-sm font-medium">{student.name}</span>
                <span className="block break-all text-xs text-slate-500">{student.email}</span>
              </Link>
              {selected?.id === student.id && (
                <div className="my-2 rounded-xl border border-slate-200 p-3">
                  <h3 className="break-words text-sm font-semibold">{t.roster.busy(student.name)}</h3>
                  <p className="text-sm text-slate-600">{formatDateRange(monday, addDays(monday, 6), locale)}</p>
                  <div className="mt-2 flex flex-wrap items-end gap-2">
                    <Link href={link({ week: addDays(monday, -7) }, `student-${student.id}`)} className="btn-secondary px-2.5"
                      aria-label={t.roster.previousWeek} title={t.roster.previousWeek}>
                      <ChevronLeft size={16} aria-hidden />
                    </Link>
                    <Link href={link({ week: addDays(monday, 7) }, `student-${student.id}`)} className="btn-secondary px-2.5"
                      aria-label={t.roster.nextWeek} title={t.roster.nextWeek}>
                      <ChevronRight size={16} aria-hidden />
                    </Link>
                    <form action={`#student-${student.id}`} className="flex flex-wrap items-end gap-2">
                      {all && <input type="hidden" name="all" value="1" />}
                      <input type="hidden" name="student" value={student.id} />
                      <label className="block">
                        <span className="label">{t.roster.weekOf}</span>
                        <input key={monday} type="date" name="week" className="field" defaultValue={monday} required />
                      </label>
                      <button type="submit" className="btn-secondary">{t.roster.show}</button>
                    </form>
                  </div>
                  <dl className="mt-2 divide-y divide-slate-100 text-sm">
                    {Array.from({ length: 7 }, (_, i) => addDays(monday, i)).map((day, i) => {
                      const blocks = busyBlocks(busy.filter((b) => b.date === day));
                      // A free weekend is not worth two lines.
                      if (i > 4 && !blocks.length) return null;
                      return (
                        <div key={day} className="flex gap-3 py-1.5">
                          <dt className="w-24 shrink-0 text-slate-600">{capitalize(shortDate(day, locale))}</dt>
                          <dd className="flex min-w-0 flex-wrap gap-1.5 tabular-nums">
                            {blocks.length
                              ? blocks.map((b) => (
                                <span key={b.startMin} className="rounded-lg bg-slate-100 px-2 py-0.5">{formatTimeSlot(b.startMin, b.endMin)}</span>
                              ))
                              : <span className="text-slate-500">{t.roster.free}</span>}
                          </dd>
                        </div>
                      );
                    })}
                  </dl>
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
