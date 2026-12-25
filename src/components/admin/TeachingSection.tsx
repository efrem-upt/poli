import { removeAssignmentAction } from "@/app/admin/actions";
import { getLocale, getT } from "@/i18n/server";
import { pickerData } from "@/lib/catalog";
import { allAssignments } from "@/lib/teaching";
import { AssignClassForm, type Professor } from "./AssignClassForm";

/** Who teaches what. The caller has checked that an administrator is asking. */
export async function TeachingSection({ professors }: { professors: Professor[] }) {
  const { admin, common } = await getT();
  const t = admin.teaching;
  const assignments = allAssignments(await getLocale())
    .sort((a, b) => a.courseName.localeCompare(b.courseName) || a.groupLabel.localeCompare(b.groupLabel) || a.kind.localeCompare(b.kind));
  // Only what leads to a timetable can be picked, which also keeps the form's data small.
  const { faculties, specializations, groups } = pickerData();
  const programmes = specializations.filter((s) => groups.some((g) => g.specializationId === s.id));
  const data = { faculties: faculties.filter((f) => programmes.some((s) => s.facultyId === f.id)), specializations: programmes, groups };
  const notice = "rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800";

  return (
    <section className="card overflow-hidden" aria-labelledby="teaching">
      <div className="border-b border-slate-200 px-4 py-3">
        <h2 id="teaching" className="text-base font-semibold">{t.title}</h2>
        <p className="mt-1 text-sm text-slate-600">{t.intro}</p>
      </div>
      {(!professors.length || !groups.length) && (
        <div className="space-y-2 px-4 py-3">
          {!professors.length && <p className={notice}>{t.noProfessors}</p>}
          {!groups.length && <p className={notice}>{t.noTimetable}</p>}
        </div>
      )}
      {professors.length > 0 && (
        <>
          <ul className="divide-y divide-slate-100 text-sm">
            {[...professors].sort((a, b) => a.name.localeCompare(b.name)).map((professor) => {
              const classes = assignments.filter((c) => c.professorId === professor.id);
              return (
                <li key={professor.id} className="px-4 py-3">
                  <h3 className="wrap-anywhere"><span className="font-semibold">{professor.name}</span> <span className="text-slate-500">{professor.email}</span></h3>
                  {classes.length ? (
                    <ul className="mt-2 grid gap-2 sm:grid-cols-2">
                      {classes.map((c) => (
                        <li key={c.id} className="flex items-center gap-2 rounded-lg border border-slate-200 py-2 pl-3 pr-1">
                          <div className="min-w-0 flex-1 wrap-anywhere">
                            <p className="font-medium">{c.courseName} <span className="font-normal text-slate-500">· {common.kinds[c.kind]}</span></p>
                            <p className="text-xs text-slate-500">
                              {c.groupLabel}
                              {!c.semester.isCurrent && ` · ${admin.semester.name(c.semester.academicYear, c.semester.number)}`}
                            </p>
                          </div>
                          <form action={removeAssignmentAction}>
                            <input type="hidden" name="assignmentId" value={c.id} />
                            <button className="btn-ghost px-2 py-1 text-xs" aria-label={t.removeClass(`${c.courseName}, ${common.kinds[c.kind]}, ${c.groupLabel}`, professor.name)}>
                              {common.actions.remove}
                            </button>
                          </form>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-1 text-xs text-slate-500">{t.noClasses}</p>
                  )}
                </li>
              );
            })}
          </ul>
          {assignments.length > 0 && <p className="border-t border-slate-100 px-4 py-2 text-xs text-slate-500">{t.removalNote}</p>}
          {groups.length > 0 && (
            <div className="border-t border-slate-200 p-4">
              <h3 className="mb-3 text-sm font-semibold">{t.assignTitle}</h3>
              <AssignClassForm professors={professors} data={data}
                assignments={assignments.map(({ professorId, courseKey, groupId, kind }) => ({ professorId, courseKey, groupId, kind }))} />
            </div>
          )}
        </>
      )}
    </section>
  );
}
