"use client";

import { useActionState, useState } from "react";
import { cancelSessionAction, moveSessionAction } from "@/app/teaching/actions";
import { Modal } from "@/components/Modal";
import { useT } from "@/i18n/client";
import type { RosterStudent } from "@/lib/teaching";
import { NoteField, Result, submitWith, TimeFields, WhoFields, type TimeValues } from "./fields";

interface Props {
  assignmentId: number;
  /** The published date and start time, which name the session. */
  date: string;
  startMin: number;
  /** The published timetable entry, which tells parallel meetings apart. */
  entryId: number;
  /** The session as described in headings. */
  when: string;
  /** Where it stands now, to start the move form from. */
  current: TimeValues;
  roster: RosterStudent[];
  minDate: string;
  maxDate: string;
  /** The published day has passed: only this pending class can still be changed. */
  single?: boolean;
  /** Only the students in `roster` have it pending, not the whole class. */
  chosenOnly?: boolean;
  /** Those of them whose arrangement is the one `current` shows. */
  preselected?: string[];
}

type Mode = "move" | "cancel";

export function SessionActions(props: Props) {
  const t = useT().teaching;
  const [mode, setMode] = useState<Mode | null>(null);
  return (
    <div className="flex flex-wrap gap-2">
      <button type="button" className="btn-secondary" onClick={() => setMode("move")}>{t.sessions.move}</button>
      <button type="button" className="btn-danger" onClick={() => setMode("cancel")}>{t.sessions.cancel}</button>
      {mode && (
        <Modal title={mode === "move" ? t.form.moveTitle(props.when) : t.form.cancelTitle(props.when)} onClose={() => setMode(null)}>
          <ChangeForm {...props} mode={mode} onClose={() => setMode(null)} />
        </Modal>
      )}
    </div>
  );
}

function ChangeForm(props: Props & { mode: Mode; onClose: () => void }) {
  const { mode, onClose, assignmentId, date, startMin, entryId, current, roster, minDate, maxDate, single, chosenOnly, preselected } = props;
  const { teaching, common } = useT();
  const t = teaching.form;
  const [state, submit, pending] = useActionState(mode === "move" ? moveSessionAction : cancelSessionAction, {});

  if (state.done) {
    return (
      <div className="space-y-4">
        <Result state={state} />
        <div className="flex justify-end">
          <button type="button" className="btn-primary" onClick={onClose}>{common.actions.close}</button>
        </div>
      </div>
    );
  }
  return (
    <form aria-busy={pending} className="space-y-4" onSubmit={submitWith(submit)}>
      <input type="hidden" name="assignmentId" value={assignmentId} />
      <input type="hidden" name="date" value={date} />
      <input type="hidden" name="startMin" value={startMin} />
      <input type="hidden" name="entryId" value={entryId} />
      {mode === "move"
        ? <TimeFields dateName="newDate" dateLabel={t.newDate} values={current} minDate={minDate} maxDate={maxDate} />
        : <><p className="text-sm text-slate-700">{t.cancelHint}</p><NoteField /></>}
      {single ? <input type="hidden" name="scope" value="one" /> : <fieldset>
        <legend className="label">{t.scope}</legend>
        <div className="flex flex-wrap gap-x-5">
          <label className="flex min-h-9 items-center gap-2 text-sm"><input type="radio" name="scope" value="one" defaultChecked />{t.scopeOne}</label>
          <label className="flex min-h-9 items-center gap-2 text-sm"><input type="radio" name="scope" value="following" />{t.scopeFollowing}</label>
        </div>
      </fieldset>}
      <WhoFields roster={roster} chosenOnly={chosenOnly} preselected={preselected} />
      <Result state={state} />
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="btn-secondary" onClick={onClose}>{mode === "move" ? common.actions.close : t.keep}</button>
        <button type="submit" disabled={pending} className={mode === "move" ? "btn-primary" : "btn-danger"}>
          {pending ? common.status.saving : mode === "move" ? t.moveSubmit : t.cancelSubmit}
        </button>
      </div>
    </form>
  );
}
