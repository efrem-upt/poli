import Link from "next/link";
import { CalendarClock, Users } from "lucide-react";
import { getLocale, getT } from "@/i18n/server";
import { requireProfessor } from "@/lib/auth";
import { classArrangements, classesOf, classRoster, classSessions, type TeachingClass } from "@/lib/teaching";
import { nowLocal } from "@/lib/time";
import { stopStudentCalendar } from "./actions";
import { describeSlot, REST_OF_TERM } from "./dates";

export async function generateMetadata() {
  const t = await getT();
  return { title: t.teaching.title };
}

/** The next time the whole class meets, as it stands after the professor's changes. */
function nextSession(cls: TeachingClass) {
  const { date: today, minutes } = nowLocal();
  const published = classSessions(cls, today, REST_OF_TERM).flatMap(({ change, ...s }) =>
    !change ? [s]
      : change.cancelled ? []
        : [{ date: change.newDate, startMin: change.newStartMin, endMin: change.newEndMin, room: change.room ?? s.room }]);
  const extra = classArrangements(cls, today).events.filter((e) => e.type === "session" && e.studentId === null);
  return [...published, ...extra]
    .filter((s) => s.date > today || (s.date === today && Math.max(s.startMin, s.endMin) > minutes))
    .sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin)[0];
}

/** The classes an administrator has given this professor. */
export default async function TeachingPage({ searchParams }: PageProps<"/teaching">) {
  const user = await requireProfessor();
  const messages = await getT();
  const t = messages.teaching;
  const locale = await getLocale();
  const classes = classesOf(user, locale);
  const { stopped } = await searchParams;

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      <header>
        <h1 className="page-heading">{t.title}</h1>
        <p className="mt-1 text-sm text-slate-600">{t.intro}</p>
      </header>

      {classes.length ? (
        <ul className="space-y-3">
          {classes.map((cls) => {
            const next = nextSession(cls);
            return (
              <li key={cls.id}>
                <Link href={`/teaching/${cls.id}`} className="card block p-4 hover:border-brand-500 sm:p-5">
                  <h2 className="break-words text-base font-semibold">{cls.courseName}</h2>
                  <p className="mt-0.5 text-sm text-slate-600">{messages.common.kinds[cls.kind]} · {cls.groupLabel}</p>
                  <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm text-slate-700">
                    <p className="flex items-center gap-1.5"><Users size={15} aria-hidden />{t.students(classRoster(cls).filter((s) => s.inClass).length)}</p>
                    <p className="flex items-center gap-1.5">
                      <CalendarClock size={15} className="shrink-0" aria-hidden />
                      {next ? `${t.nextSession}: ${describeSlot(next, locale)}` : t.noNextSession}
                    </p>
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
      ) : (
        <section className="card p-6 text-center">
          <h2 className="text-base font-semibold">{t.empty}</h2>
          <p className="mx-auto mt-1 max-w-md text-sm text-slate-600">{t.emptyHint}</p>
        </section>
      )}

      {(user.onboardedAt || user.googleRefreshToken) && (
        <section className="card p-4 sm:p-5">
          <h2 className="text-base font-semibold">{t.studentCalendar.title}</h2>
          <p className="mt-1 text-sm text-slate-600">{t.studentCalendar.hint}</p>
          <form action={stopStudentCalendar} className="mt-3">
            <button className="btn-secondary">{t.studentCalendar.stop}</button>
          </form>
          {stopped && <p role="status" className="mt-2 text-sm text-emerald-800">{t.studentCalendar.stopped}</p>}
        </section>
      )}
    </div>
  );
}
