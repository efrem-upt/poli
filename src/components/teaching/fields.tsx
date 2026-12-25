"use client";

import { startTransition, useState } from "react";
import type { TeachingState } from "@/app/teaching/actions";
import { useT } from "@/i18n/client";
import type { RosterStudent } from "@/lib/teaching";

/** Submitted by hand, not through `action`: React would reset the fields even when it is refused. */
export const submitWith = (submit: (data: FormData) => void) => (e: React.FormEvent<HTMLFormElement>) => {
  e.preventDefault();
  const data = new FormData(e.currentTarget);
  startTransition(() => submit(data));
};

export function Result({ state }: { state: TeachingState }) {
  return (
    <>
      {state.error && <p role="alert" className="text-sm text-red-700">{state.error}</p>}
      {!!state.done?.length && (
        <div role="status" className="space-y-1 rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
          {state.done.map((line) => <p key={line}>{line}</p>)}
        </div>
      )}
    </>
  );
}

/**
 * `whole` is how many of the roster "whole class" means. `chosenOnly` leaves that choice
 * out: students have to be named, and those in `preselected` start ticked.
 */
export function WhoFields({ roster, whole = roster.length, chosenOnly, preselected }: {
  roster: RosterStudent[];
  whole?: number;
  chosenOnly?: boolean;
  preselected?: string[];
}) {
  const t = useT().teaching.form;
  const [some, setSome] = useState(!!chosenOnly);
  return (
    <fieldset>
      <legend className="label">{t.who}</legend>
      <div className="flex flex-wrap gap-x-5">
        {!chosenOnly && <label className="flex min-h-9 items-center gap-2 text-sm">
          <input type="radio" name="who" value="all" checked={!some} onChange={() => setSome(false)} />{t.whoAll(whole)}
        </label>}
        <label className="flex min-h-9 items-center gap-2 text-sm">
          <input type="radio" name="who" value="some" checked={some} onChange={() => setSome(true)} />{t.whoSome}
        </label>
      </div>
      {some && (roster.length ? (
        <ul className="mt-1 max-h-48 overflow-y-auto rounded-xl border border-slate-200 p-1">
          {roster.map((s) => (
            <li key={s.id}>
              <label className="flex min-h-9 items-center gap-2 rounded-lg px-2 py-1 text-sm hover:bg-slate-50">
                <input type="checkbox" name="student" value={s.id} defaultChecked={preselected?.includes(s.id)} />
                <span className="min-w-0 break-words">{s.name} <span className="text-xs text-slate-500">{s.email}</span></span>
              </label>
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-slate-600">{t.noStudents}</p>)}
    </fieldset>
  );
}

export interface TimeValues {
  date?: string;
  start?: string;
  end?: string;
  room?: string;
  note?: string;
}

/** Date, start, end, room and note: the same for a moved class and for a new event. */
export function TimeFields({ dateName, dateLabel, values = {}, minDate, maxDate }: {
  dateName: string;
  dateLabel: string;
  values?: TimeValues;
  minDate: string;
  maxDate: string;
}) {
  const t = useT().teaching.form;
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
      <label className="col-span-2 block min-w-0 sm:col-span-1">
        <span className="label">{dateLabel}</span>
        <input type="date" name={dateName} className="field" defaultValue={values.date} min={minDate} max={maxDate} required />
      </label>
      <label className="block min-w-0">
        <span className="label">{t.start}</span>
        <input type="time" name="start" className="field" defaultValue={values.start} required />
      </label>
      <label className="block min-w-0">
        <span className="label">{t.end}</span>
        <input type="time" name="end" className="field" defaultValue={values.end} required />
      </label>
      <label className="col-span-2 block min-w-0 sm:col-span-1">
        <span className="label">{t.room} <span className="font-normal text-slate-500">({t.optional})</span></span>
        <input name="room" className="field" defaultValue={values.room} maxLength={100} />
      </label>
      <NoteField value={values.note} className="col-span-2" />
    </div>
  );
}

export function NoteField({ value, className = "" }: { value?: string; className?: string }) {
  const t = useT().teaching.form;
  return (
    <label className={`block min-w-0 ${className}`}>
      <span className="label">{t.note} <span className="font-normal text-slate-500">({t.optional})</span></span>
      <input name="note" className="field" defaultValue={value} maxLength={500} />
    </label>
  );
}
