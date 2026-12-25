import { ChevronDown, ChevronRight, GraduationCap } from "lucide-react";
import Link from "next/link";
import { getT } from "@/i18n/server";
import type { TeachingNotice } from "@/lib/teaching-notices";

const SHOWN = 3;

/** What professors changed or added and is still ahead, for the home page. A server component. */
export async function ProfessorNotices({ notices }: { notices: TeachingNotice[] }) {
  const t = (await getT()).notifications;
  if (!notices.length) return null;
  const list = (items: TeachingNotice[]) => (
    <ul className="divide-y divide-slate-100 border-t border-slate-100">
      {items.map((notice) => (
        <li key={notice.id}>
          <Link href={notice.href} prefetch={false} className="group flex items-start gap-2.5 px-4 py-2.5 hover:bg-slate-50">
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-medium text-slate-600">{notice.category}</span>
              <span className="block break-words text-sm font-semibold text-slate-900 group-hover:text-brand-700">{notice.title}</span>
              <span className="block break-words text-xs leading-relaxed text-slate-600">{notice.detail}</span>
            </span>
            <ChevronRight size={15} aria-hidden className="mt-1 shrink-0 text-slate-400 group-hover:text-brand-700" />
          </Link>
        </li>
      ))}
    </ul>
  );

  return (
    <section className="card overflow-hidden" aria-labelledby="professor-notices">
      <h2 id="professor-notices" className="flex items-center gap-2 px-4 py-3 font-semibold text-slate-900">
        <GraduationCap size={18} aria-hidden className="shrink-0 text-brand-700" />{t.professors}
      </h2>
      {list(notices.slice(0, SHOWN))}
      {notices.length > SHOWN && (
        <details className="group/more border-t border-slate-100">
          <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-2.5 text-sm font-semibold text-brand-700">
            {t.showMore(notices.length - SHOWN)}
            <ChevronDown size={15} aria-hidden className="transition-transform group-open/more:rotate-180 motion-reduce:transition-none" />
          </summary>
          {list(notices.slice(SHOWN))}
        </details>
      )}
    </section>
  );
}
