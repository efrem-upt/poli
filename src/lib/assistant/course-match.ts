/**
 * Which courses a free-text name or acronym means: one rule for everything that acts on a
 * course by name. When the query is exactly the title or acronym of a known course, only
 * that counts, so "AM" means Analiza matematică and not every name with "am" in it.
 * Otherwise part of a name will do.
 *
 * `known` must be every course the query could mean (all of the student's, not only those of
 * one day or one lookup), or "AM" on a day without it would pick another course.
 */
export interface CourseName {
  title: string;
  abbr?: string | null;
}

const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
const names = (c: CourseName) => [fold(c.title), fold(c.abbr ?? "")].filter(Boolean);

/** The match for a query that names a known course exactly, or null when it names none. */
export function exactCourseMatcher(query: string, known: readonly CourseName[]): ((course: CourseName) => boolean) | null {
  const q = fold(query);
  if (!q) return null;
  // An exam or an older record of the same course may carry its title but no acronym.
  const titles = new Set(known.filter((c) => names(c).includes(q)).map((c) => fold(c.title)));
  return titles.size ? (course) => names(course).includes(q) || titles.has(fold(course.title)) : null;
}

export function courseMatcher(query: string, known: readonly CourseName[]): (course: CourseName) => boolean {
  const q = fold(query);
  if (!q) return () => false;
  // A very short query is an acronym or the start of a word: "AM" is not inside "Programarea",
  // and "SO" is "SO2" but not "software".
  const holds = (name: string) => q.length > 3 ? name.includes(q)
    : name.split(/[^a-z0-9]+/).some((word) => (q.length < 3 ? word === q || word.replace(/\d+$/, "") === q : word.startsWith(q)));
  return exactCourseMatcher(q, known)
    ?? ((course) => names(course).some((n) => holds(n) || (q.length > 3 && n.length > 2 && q.includes(n))));
}
