"use client";

import { useActionState, useState } from "react";
import { addEventAction, type TeachingState } from "@/app/teaching/actions";
import { useT } from "@/i18n/client";
import type { RosterStudent } from "@/lib/teaching";
import { Result, submitWith, TimeFields, WhoFields } from "./fields";

export function EventForm({ assignmentId, roster, minDate, maxDate }: {
  assignmentId: number;
  roster: RosterStudent[];
  minDate: string;
  maxDate: string;
}) {
  const { teaching, common } = useT();
  const t = teaching.events;
  const [type, setType] = useState<keyof typeof t.types>("test");
  /** A new key empties the fields, once the event has been added. */
  const [round, setRound] = useState(0);
  const [state, submit, pending] = useActionState(async (previous: TeachingState, data: FormData) => {
    const next = await addEventAction(previous, data);
    if (next.done) {
      setRound((n) => n + 1);
      setType("test");
    }
    return next;
  }, {});

  return (
    <div className="space-y-4">
      <form key={round} aria-busy={pending} className="space-y-4" onSubmit={submitWith(submit)}>
        <input type="hidden" name="assignmentId" value={assignmentId} />
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block min-w-0">
            <span className="label">{t.type}</span>
            <select name="type" className="field" value={type} onChange={(e) => setType(e.target.value as keyof typeof t.types)}>
              {(Object.keys(t.types) as (keyof typeof t.types)[]).map((key) => <option key={key} value={key}>{t.types[key]}</option>)}
            </select>
          </label>
          <label className="block min-w-0 sm:col-span-2">
            <span className="label">
              {t.name}{type === "session" && <span className="font-normal text-slate-500"> ({t.nameOptional})</span>}
            </span>
            <input name="title" className="field" maxLength={100} required={type !== "session"} />
          </label>
        </div>
        <TimeFields dateName="date" dateLabel={teaching.form.date} minDate={minDate} maxDate={maxDate} />
        <WhoFields roster={roster} whole={roster.filter((s) => s.inClass).length} />
        <button type="submit" disabled={pending} className="btn-primary">{pending ? common.status.saving : common.actions.add}</button>
      </form>
      <Result state={state} />
    </div>
  );
}
