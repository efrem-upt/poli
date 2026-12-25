"use client";

import { Navigation, Sun } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocale, useT } from "@/i18n/client";
import { eventDirectionsHref } from "@/lib/campuspath/links";
import { planTrip } from "@/lib/directions";
import { kindLabel } from "@/lib/kinds";
import type { CalEvent, Place } from "@/lib/schedule";
import { addDays, capitalize, formatDate, formatMinutes, formatTimeSlot, nowLocal } from "@/lib/time";
import { SCHEDULE_CHANGED, kindStyle } from "./Calendar";
import { useLocation } from "./LocationProvider";

function TripEstimate({ place, startMin }: { place: Place; startMin: number }) {
  const { position } = useLocation();
  const locale = useLocale();
  const t = useT().calendar.trip;
  if (!position) return null;
  const trip = planTrip(position, place, locale);
  return (
    <p className="pl-[1.375rem] text-xs text-slate-600">
      {trip.summary}
      {trip.leaveMinutesBefore > 0 && <strong> {t.leaveBy(formatMinutes(Math.max(0, startMin - trip.leaveMinutesBefore)))}</strong>}
    </p>
  );
}

/** An entry for a day as a whole rather than a time in it: all day, or a middle day of a longer entry. */
function isWholeDay(e: CalEvent): boolean {
  return !!e.allDay || (e.startMin === 0 && e.endMin === 1440);
}

/**
 * What is in progress and what comes next, from events in date and time order. A timed event
 * comes before a whole-day entry of the same day, which would otherwise hide every class in it.
 */
export function nowAndNext(events: CalEvent[], now: { date: string; minutes: number }) {
  const running = events.filter((e) => e.date === now.date && e.startMin <= now.minutes && e.endMin > now.minutes);
  const ahead = events.filter((e) => e.date > now.date || (e.date === now.date && e.startMin > now.minutes));
  return {
    current: running.find((e) => !isWholeDay(e)) ?? running[0],
    next: ahead.find((e) => e.date === ahead[0].date && !isWholeDay(e)) ?? ahead[0],
  };
}

/** "What day is it and what's next": today's date, the class in progress and the next one. */
export function NextUp({ initial }: { initial: CalEvent[] }) {
  const messages = useT();
  const t = messages.calendar.nextUp;
  const locale = useLocale();
  const [events, setEvents] = useState(initial);
  const [now, setNow] = useState(() => nowLocal());
  const loadedLocale = useRef(locale);

  const inWords = (minutes: number) =>
    minutes < 1 ? t.startsNow : minutes < 60 ? t.inMinutes(minutes) : t.inHours(Math.floor(minutes / 60), minutes % 60);

  const reload = useCallback(async () => {
    const today = nowLocal().date;
    try {
      const res = await fetch(`/api/events?from=${today}&to=${addDays(today, 14)}`, { cache: "no-store" });
      if (res.ok) setEvents((await res.json()).events);
    } catch {
      // Keep showing what we have; the next tick retries.
    }
  }, []);

  useEffect(() => {
    const tick = setInterval(() => setNow(nowLocal()), 30_000);
    const refresh = setInterval(reload, 10 * 60_000);
    window.addEventListener(SCHEDULE_CHANGED, reload);
    return () => {
      clearInterval(tick);
      clearInterval(refresh);
      window.removeEventListener(SCHEDULE_CHANGED, reload);
    };
  }, [reload]);

  // Event notes are written in the interface language: fetch again after a language switch.
  useEffect(() => {
    if (loadedLocale.current === locale) return;
    loadedLocale.current = locale;
    void reload();
  }, [locale, reload]);

  const { current, next } = nowAndNext(events, now);
  const leftToday = events.filter((e) => e.date === now.date && e.endMin > now.minutes).length;

  const row = (label: string, e: CalEvent, when?: string) => {
    const directionsHref = eventDirectionsHref(e);
    return (
      <div className="flex items-start gap-3">
        <span className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${kindStyle(e.kind).dot}`} />
        <div className="min-w-0">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}{when && ` · ${when}`}</p>
          <p className="break-words font-semibold text-slate-900">{e.groupEventId
            ? <Link href={`/contacts/events/${e.groupEventId}`} className="text-brand-700 underline decoration-brand-200 underline-offset-2 hover:decoration-current">{e.title}</Link>
            : e.title}</p>
          <p className="text-sm text-slate-600">
            {isWholeDay(e) ? messages.calendar.personal.allDay : formatTimeSlot(e.startMin, e.endMin)} · {kindLabel(e.kind, locale)}
            {e.room ? ` · ${e.room}` : (e.type === "class" || e.type === "exam") && ` · ${messages.exams.card.roomUnknown}`}
            {e.place && ` · ${e.place.guessed ? messages.campus.rooms.approximate(e.place.name) : e.place.name}`}
          </p>
          {e.setByProfessor && <p className="text-xs font-medium text-brand-700">{messages.calendar.event.setBy(e.setByProfessor)}</p>}
          {directionsHref && (
            <Link
              href={directionsHref}
              className="mt-1 inline-flex items-center gap-1 text-sm font-medium text-brand-700 hover:underline"
            >
              <Navigation size={14} aria-hidden />
              {messages.calendar.event.getDirections}
            </Link>
          )}
        </div>
      </div>
    );
  };

  return (
    <section className="card next-up overflow-hidden">
      <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-slate-200 bg-brand-50/65 px-4 py-3">
        <h2 className="flex items-center gap-2 font-semibold tracking-tight text-brand-900">
          <Sun size={18} aria-hidden />{capitalize(formatDate(now.date, { weekday: "long", day: "numeric", month: "long" }, locale))}
        </h2>
        <span className="text-xs text-slate-600">{leftToday ? t.leftToday(leftToday) : t.nothingLeft}</span>
      </header>
      <div className="grid gap-3 p-4 sm:grid-cols-[repeat(auto-fit,minmax(15rem,1fr))] xl:grid-cols-1">
        {current && row(t.now, current, isWholeDay(current) ? undefined : t.until(formatMinutes(current.endMin)))}
        {next ? (
          <div className="space-y-1.5">
            {row(t.next, next, next.date === now.date ? inWords(next.startMin - now.minutes) : formatDate(next.date, { weekday: "long", day: "numeric", month: "short" }, locale))}
            {next.place && next.date === now.date && (
              <TripEstimate place={next.place} startMin={next.startMin} />
            )}
          </div>
        ) : (
          !current && <p className="text-sm text-slate-600">{t.nothingSoon}</p>
        )}
      </div>
    </section>
  );
}
