"use client";

import { useActionState, useState } from "react";
import { Undo2 } from "lucide-react";
import { undoChangeAction, withdrawEventAction, type TeachingState } from "@/app/teaching/actions";
import { Modal } from "@/components/Modal";
import { useT } from "@/i18n/client";
import { Result } from "./fields";

/** The rows behind one entry: one for the whole class, or one per selected student. */
interface Rows {
  assignmentId: number;
  ids: number[];
}

function Fields({ assignmentId, ids }: Rows) {
  return (
    <>
      <input type="hidden" name="assignmentId" value={assignmentId} />
      {ids.map((id) => <input key={id} type="hidden" name="id" value={id} />)}
    </>
  );
}

export function UndoButton({ label, ...rows }: Rows & { label?: string }) {
  const { common } = useT();
  const [state, submit, pending] = useActionState((_: TeachingState, data: FormData) => undoChangeAction(data), {});
  return (
    <form action={submit}>
      <Fields {...rows} />
      <button type="submit" disabled={pending} className="btn-ghost -ml-2 px-2">
        <Undo2 size={15} aria-hidden />{label ?? common.actions.undo}
      </button>
      <Result state={state} />
    </form>
  );
}

export function WithdrawButton({ what, ...rows }: Rows & { what: string }) {
  const { teaching, common } = useT();
  const t = teaching.events;
  const [open, setOpen] = useState(false);
  const [state, submit, pending] = useActionState((_: TeachingState, data: FormData) => withdrawEventAction(data), {});
  return (
    <>
      <button type="button" className="btn-danger" onClick={() => setOpen(true)}>{t.withdraw}</button>
      {open && (
        <Modal title={t.withdrawTitle} onClose={() => setOpen(false)}>
          <form action={submit} className="space-y-4">
            <Fields {...rows} />
            <p className="text-sm text-slate-700">{t.withdrawHint(what)}</p>
            <Result state={state} />
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className="btn-secondary" onClick={() => setOpen(false)}>{t.keep}</button>
              <button type="submit" disabled={pending} className="btn-danger">{pending ? common.status.saving : t.withdraw}</button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
