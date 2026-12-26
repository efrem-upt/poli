import { SlidersHorizontal } from "lucide-react";
import Link from "next/link";
import { z } from "zod";
import { Calendar } from "@/components/Calendar";
import { NextUp } from "@/components/NextUp";
import { ProfessorNotices } from "@/components/ProfessorNotices";
import { WelcomeTour } from "@/components/WelcomeTour";
import { WeekLabs } from "@/components/WeekLabs";
import { getDb } from "@/db";
import { getLocale, getT } from "@/i18n/server";
import { requireOnboardedUser } from "@/lib/auth";
import { programmeTimetable } from "@/lib/catalog";
import { groupsWithoutClasses } from "@/lib/group-classes";
import { holidaysBetween } from "@/lib/holidays";
import { courseChoices, currentSemester, describeGroup, eventsBetween, teachingWeek, needsSlot } from "@/lib/schedule";
import { sponsoredOffers } from "@/lib/sponsored-events";
import { teachingNotices } from "@/lib/teaching-notices";
import { addDays, daysBetween, mondayOf, nowLocal } from "@/lib/time";
import { withUptCalendar } from "@/lib/upt-events";

export async function generateMetadata() {
  const t = await getT();
  return { title: t.calendar.page.title };
}

export default async function HomePage({ searchParams }: PageProps<"/">) {
  const user = await requireOnboardedUser();
  const t = await getT();
  const locale = await getLocale();
  const { date: today } = nowLocal();
  const horizon = addDays(today, 14);
  const start = mondayOf(today);
  const end = addDays(mondayOf(horizon), 6);
  const scheduled = eventsBetween(user, start, end, locale);
  const { events, uptSubscribed } = withUptCalendar(user, start, end, scheduled);
  const nextEvents = events.filter((item) => item.date >= today && item.date <= horizon);
  const { date, event } = await searchParams;
  // Links from reminders and professors' changes name a day, which can be beyond the two loaded weeks.
  const linked = typeof date === "string" && z.iso.date().safeParse(date).success && Math.abs(daysBetween(today, date)) <= 400
    ? date : undefined;
  const from = mondayOf(linked ?? today);
  const to = addDays(from, 6);
  const loaded = from >= start && to <= end;
  const weekScheduled = loaded ? scheduled : eventsBetween(user, from, to, locale);
  const shown = loaded ? events : withUptCalendar(user, from, to, weekScheduled).events;
  const selected = shown.find((item) => item.id === event && item.date === linked);
  const semester = currentSemester();
  const group = describeGroup(user.groupId, locale);
  const choices = semester ? courseChoices(user, semester) : [];
  const pending = choices.filter(needsSlot);
  const groupMissing = !!semester && !!user.groupId && groupsWithoutClasses(getDb(), semester.id, { groupId: user.groupId }).length > 0;

  return (
    <div className="space-y-5">
      <header className="page-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1>{t.calendar.page.heading}</h1>
          <div className="flex flex-wrap items-center gap-2">
            {!user.welcomeSeenAt && <WelcomeTour name={user.name} />}
            <Link href="/timetable-settings" className="btn-secondary text-sm">
              <SlidersHorizontal size={15} aria-hidden />{t.timetableSettings.page.open}
            </Link>
          </div>
        </div>
        {group && (
          <p className="mt-1.5 text-sm text-slate-600">
            {group.faculty.shortName ?? group.faculty.name} · {group.spec.name} · {t.common.time.year(group.group.year)} · {group.label === t.common.time.wholeYear ? group.label : t.common.time.group(group.label)}
            {semester ? ` · ${t.common.time.semester(semester.number, semester.academicYear)}` : ""}
          </p>
        )}
      </header>
      {groupMissing && (
        <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {t.calendar.page.groupWithoutClasses}{" "}
          <Link href="/settings#profile" className="font-semibold underline">{t.calendar.page.changeGroup}</Link>
        </p>
      )}
      {pending.length > 0 ? (
        <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {t.calendar.page.pendingSlots(pending.length, pending[0].name)}{" "}
          <Link href={`/timetable-settings#course-${pending[0].courseId}`} className="font-semibold underline">{t.calendar.page.chooseSlots}</Link>
        </p>
      ) : choices.length > 0 && !user.timetableConfirmedAt && (
        <p className="rounded-xl border border-brand-100 bg-brand-50 px-4 py-3 text-sm text-slate-800">
          {t.timetableSettings.banner.unconfirmed}{" "}
          <Link href="/timetable-settings#courses" className="font-semibold text-brand-700 underline">{t.timetableSettings.banner.review}</Link>
        </p>
      )}
      <ProfessorNotices notices={teachingNotices(user, locale)} />
      <div className="schedule-layout">
        <NextUp initial={nextEvents} />
        <Calendar
          key={selected?.id ?? linked ?? "current-week"}
          initialSelection={selected}
          initialDate={linked}
          initialEvents={shown.filter((e) => e.date >= from && e.date <= to)}
          initialOffers={sponsoredOffers(user, from, from === start ? horizon : to, weekScheduled)}
          initialUptSubscribed={uptSubscribed}
          initialHolidays={holidaysBetween(from, to, locale)}
          initialFrom={from}
          initialTo={to}
          initialWeek={semester ? teachingWeek(semester, from) : null}
          today={today}
          hasGroup={!!user.groupId}
          programme={user.groupId ? null : programmeTimetable(user.specializationId)}
          year={user.year}
        />
        <WeekLabs user={user} date={today} locale={locale} />
      </div>
    </div>
  );
}
