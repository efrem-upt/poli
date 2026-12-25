import { ChevronDown, FlaskConical } from "lucide-react";
import Link from "next/link";
import type { Locale } from "@/i18n/config";
import { messagesFor } from "@/i18n/server";
import type { User } from "@/lib/auth";
import { campusJourneyHref } from "@/lib/campuspath/links";
import { kindLabel, kindStyle } from "@/lib/kinds";
import { practicalsToShow } from "@/lib/labs";
import { capitalize, dayName, describeWeeks, formatDate, formatMinutes, formatTimeSlot, nowLocal, weekday } from "@/lib/time";
import { MakeupButton } from "./MakeupFinder";

/** A course's short name. A one-letter abbreviation ("C" for Chimie) tells a student nothing: the name is used. */
const shortName = (e: { abbr: string | null; title: string }) => (e.abbr && e.abbr.replace(/[\s.]/g, "").length > 1 ? e.abbr : e.title);

/**
 * "Do I have lab this week?" answered on the home page: the labs, seminars and projects
 * that take place this week, and the ones that do not, with the date they come next.
 */
export function WeekLabs({ user, date, locale }: { user: User; date: string; locale: Locale }) {
  const labs = messagesFor(locale).study.labs;
  const now = nowLocal();
  // On Saturday or Sunday, with nothing left of this week, the card answers for the next one.
  const { week, upcoming } = practicalsToShow(user, now.date === date ? now : { date, minutes: 0 }, locale);
  const t = upcoming ? { ...labs, ...labs.upcoming } : labs;
  const alternating = messagesFor(locale).common.time.alternating;
  if (!user.groupId || (!week.running.length && !week.skipped.length && !week.holidays.length)) return null;
  const shortDate = (d: string) => formatDate(d, { weekday: "short", day: "numeric", month: "short" }, locale);

  return (
    <details className="card group/labs min-w-0 p-4">
      <summary className="flex cursor-pointer list-none items-center gap-2 font-semibold text-slate-900">
        <FlaskConical size={18} aria-hidden className="shrink-0 text-brand-700" />
        <span className="flex-1">{t.title}</span>
        <ChevronDown size={17} aria-hidden className="shrink-0 transition-transform group-open/labs:rotate-180 motion-reduce:transition-none" />
      </summary>
      <div className="mt-3">
        {week.week !== null && (
          <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${week.parity === "odd" ? "bg-violet-50 text-violet-700" : "bg-teal-50 text-teal-700"}`}>
            {week.parity === "odd" ? t.weekOdd(week.week) : t.weekEven(week.week)}
          </span>
        )}
        {upcoming && (
          <p className="mt-2 text-sm text-slate-600">{labs.upcoming.note(formatDate(week.monday, { weekday: "long", day: "numeric", month: "long" }, locale))}</p>
        )}
      </div>

      {week.holidays.length > 0 && (
        <ul aria-label={t.publicHolidays} className="mt-3 space-y-1 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-900">
          {week.holidays.map(({ date, name }) => (
            <li key={date}><strong>{capitalize(shortDate(date))}</strong> · {name}</li>
          ))}
        </ul>
      )}

      {/* A class moved or added into a break or the exam session is listed, not denied. */}
      {week.pause && !week.running.length && (
        <p className="mt-2 text-sm text-slate-600">
          {week.pause === "holiday" || week.pause === "before-semester"
            ? t.noTeaching[week.pause](week.resumes ? formatDate(week.resumes, { day: "numeric", month: "long" }, locale) : "—")
            : t.noTeaching[week.pause]}
        </p>
      )}

      {(!week.pause || week.running.length > 0) && (
        <div className="mt-3 space-y-4">
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{t.thisWeek}</h3>
            {week.running.length ? (
              <ul className="mt-2 grid gap-x-5 gap-y-2 sm:grid-cols-2 xl:grid-cols-1">
                {week.running.map((e) => (
                  <li key={e.id} className="flex gap-2 text-sm">
                    <span aria-hidden className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${kindStyle(e.kind).dot}`} />
                    <span className="min-w-0">
                      <span className="font-medium text-slate-900">{shortName(e)}</span>{" "}
                      <span className="text-slate-500">{kindLabel(e.kind, locale)}</span>
                      <span className="block text-xs text-slate-600">
                        {capitalize(dayName(weekday(e.date), locale, "short"))} <span className="tabular-nums">{formatTimeSlot(e.startMin, e.endMin)}</span>
                        {e.room && (
                          <>
                            {" · "}
                            <Link href={campusJourneyHref({ to: e.room, building: e.place?.name, course: e.title, date: e.date, at: formatMinutes(e.startMin) })} className="font-medium text-brand-700 hover:underline">{e.room}</Link>
                          </>
                        )}
                        {!upcoming && (
                          <>
                            {" · "}
                            <MakeupButton course={e.title} courseId={e.courseId} kind={e.kind} />
                          </>
                        )}
                        {e.setByProfessor && <span className="block font-medium text-brand-700">{messagesFor(locale).calendar.event.setBy(e.setByProfessor)}</span>}
                        {/* Held every other week, and the timetable does not say which. */}
                        {e.note?.includes(alternating) && <span className="block text-amber-800">{capitalize(alternating)}</span>}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-1.5 text-sm text-slate-600">{t.nothing}</p>
            )}
          </div>
          {/* In a break every weekly class would be listed here. */}
          {!week.pause && week.skipped.length > 0 && (
            <div className="rounded-2xl bg-slate-50 px-3 py-2.5">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{t.notThisWeek}</h3>
              <ul className="mt-2 grid gap-x-5 gap-y-2 sm:grid-cols-2 xl:grid-cols-1">
                {week.skipped.map((e) => (
                  <li key={e.entryId} className="flex gap-2 text-sm text-slate-500">
                    <span aria-hidden className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-slate-300" />
                    <span className="min-w-0">
                      <span className="font-medium text-slate-700">{shortName(e)}</span> {kindLabel(e.kind, locale)}
                      <span className="block text-xs">
                        {[e.changedByProfessor ? labs.changedByProfessor : describeWeeks(e.weeks, locale), e.next ? t.next(shortDate(e.next)) : t.finished].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </details>
  );
}
