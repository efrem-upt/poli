"use client";

import { startTransition, useActionState, useState } from "react";
import { assignClassAction, teachingOptionsAction, type AssignState } from "@/app/admin/actions";
import { useT } from "@/i18n/client";
import type { PickerData } from "@/lib/catalog";
import type { TeachingOption } from "@/lib/teaching";

export interface Professor {
  id: string;
  name: string;
  email: string;
}

type Assignment = { professorId: string; courseKey: string; groupId: number; kind: string };

/** Professor, then faculty → programme → year → group, then one class of that group's timetable. */
export function AssignClassForm({ professors, data, assignments }: {
  professors: Professor[];
  data: PickerData;
  assignments: Assignment[];
}) {
  const { admin, common, settings } = useT();
  const t = admin.teaching;
  const p = settings.profile;
  const [professorId, setProfessorId] = useState("");
  const [{ facultyId, specId, year, groupId }, setSelection] = useState({ facultyId: 0, specId: 0, year: 0, groupId: 0 });
  const [chosen, setChosen] = useState("");
  /** Classes by group; null when they could not be loaded. */
  const [options, setOptions] = useState<Record<number, TeachingOption[] | null | undefined>>({});
  // Submitted by hand, not through `action`: a form reset would put the selects back on their first option.
  const [state, submit, pending] = useActionState(async (previous: AssignState, form: FormData) => {
    const next = await assignClassAction(previous, form);
    if (next.done) setChosen("");
    return next;
  }, {});

  const choose = (selection: { facultyId: number; specId: number; year: number; groupId: number }) => {
    setSelection(selection);
    setChosen("");
  };
  const chooseGroup = (id: number) => {
    choose({ facultyId, specId, year, groupId: id });
    setOptions((all) => ({ ...all, [id]: undefined }));
    teachingOptionsAction(id).then(
      (list) => setOptions((all) => ({ ...all, [id]: list })),
      () => setOptions((all) => ({ ...all, [id]: null })),
    );
  };

  const programmes = data.specializations.filter((s) => s.facultyId === facultyId);
  const inProgramme = data.groups.filter((g) => g.specializationId === specId);
  const years = [...new Set(inProgramme.map((g) => g.year))].sort((a, b) => a - b);
  const list = options[groupId];
  const holders = (o: TeachingOption) => assignments.filter((a) => a.groupId === groupId && a.courseKey === o.courseKey && a.kind === o.kind);
  const picked = list?.find((o) => `${o.kind}|${o.courseKey}` === chosen);
  const ready = professors.some((x) => x.id === professorId) && !!picked && !holders(picked).some((a) => a.professorId === professorId);

  return (
    <form aria-busy={pending} className="space-y-4" onSubmit={(e) => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      startTransition(() => submit(form));
    }}>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Choice label={t.professor} placeholder={t.chooseProfessor} name="professorId" value={professorId} onChange={setProfessorId}>
          {professors.map((x) => <option key={x.id} value={x.id}>{x.name} ({x.email})</option>)}
        </Choice>
        <Choice label={t.faculty} placeholder={t.chooseFaculty} value={facultyId || ""}
          onChange={(v) => choose({ facultyId: Number(v), specId: 0, year: 0, groupId: 0 })}>
          {data.faculties.map((f) => <option key={f.id} value={f.id}>{f.shortName ? `${f.shortName} · ` : ""}{f.name}</option>)}
        </Choice>
        <Choice label={t.programme} placeholder={t.chooseProgramme} value={specId || ""} disabled={!facultyId}
          onChange={(v) => choose({ facultyId, specId: Number(v), year: 0, groupId: 0 })}>
          {(["bachelor", "master"] as const).map((degree) => {
            const offered = programmes.filter((s) => s.degree === degree);
            return offered.length > 0 && (
              <optgroup key={degree} label={p[degree]}>
                {offered.map((s) => (
                  <option key={s.id} value={s.id}>
                    {[s.name, s.code, s.language?.split(/\s*[,/]\s*/).map((part) => p.teachingLanguage[part] ?? part).join(", ")].filter(Boolean).join(" · ")}
                  </option>
                ))}
              </optgroup>
            );
          })}
        </Choice>
        <Choice label={t.year} placeholder={t.chooseYear} value={year || ""} disabled={!specId}
          onChange={(v) => choose({ facultyId, specId, year: Number(v), groupId: 0 })}>
          {years.map((y) => <option key={y} value={y}>{p.year(y)}</option>)}
        </Choice>
        <Choice label={t.group} placeholder={t.chooseGroup} name="groupId" value={groupId || ""} disabled={!year}
          onChange={(v) => chooseGroup(Number(v))}>
          {inProgramme.filter((g) => g.year === year).map((g) => (
            <option key={g.id} value={g.id}>{[g.series, g.name].filter(Boolean).join(" · ") || p.wholeYear}</option>
          ))}
        </Choice>
      </div>

      {groupId > 0 && (
        <fieldset>
          <legend className="label">{t.classLabel}</legend>
          {list === undefined ? <p role="status" className="text-sm text-slate-500">{common.status.loading}</p>
            : list === null ? <p role="alert" className="text-sm text-red-700">{common.status.somethingWrong}</p>
            : !list.length ? <p className="text-sm text-slate-500">{t.noOptions}</p>
            : (
              <div className="grid max-h-96 gap-2 overflow-y-auto p-0.5 sm:grid-cols-2">
                {list.map((o) => {
                  const value = `${o.kind}|${o.courseKey}`;
                  const assigned = holders(o);
                  const names = assigned.flatMap((a) => professors.find((x) => x.id === a.professorId)?.name ?? []);
                  return (
                    <label key={value} className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-sm has-disabled:cursor-default ${chosen === value ? "border-brand-500 bg-brand-50" : "border-slate-200 hover:bg-slate-50"}`}>
                      <input type="radio" name="class" value={value} checked={chosen === value} onChange={() => setChosen(value)}
                        disabled={assigned.some((a) => a.professorId === professorId)} className="mt-1 accent-brand-600" />
                      <span className="min-w-0 wrap-anywhere">
                        <span className="font-medium">{o.courseName}</span> <span className="text-slate-500">· {common.kinds[o.kind]}</span>
                        <span className="block text-xs text-slate-500">{o.teachers.length ? t.teachers(o.teachers.join(", ")) : t.noTeacher}</span>
                        {names.length > 0 && <span className="block text-xs text-amber-700">{t.assignedTo(names.join(", "))}</span>}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
        </fieldset>
      )}

      <div aria-live="polite">
        {state.error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{state.error}</p>}
        {state.done && !chosen && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{state.done}</p>}
      </div>
      <button className="btn-primary" disabled={pending || !ready}>{pending ? common.status.saving : t.submit}</button>
    </form>
  );
}

function Choice({ label, placeholder, name, value, disabled, onChange, children }: {
  label: string;
  placeholder: string;
  name?: string;
  value: string | number;
  disabled?: boolean;
  onChange: (value: string) => void;
  children: React.ReactNode;
}) {
  return (
    <label className="min-w-0">
      <span className="label">{label}</span>
      <select className="field disabled:opacity-50" name={name} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        <option value="" disabled>{placeholder}</option>
        {children}
      </select>
    </label>
  );
}
