import "server-only";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { getDb } from "@/db";
import { classChanges, courseEvents, users } from "@/db/schema";

/**
 * Reading what professors have changed or added. Which students a row reaches is decided
 * by the caller: it has to be in the group, and follow the class (see `schedule.ts`).
 */

export type ClassChange = typeof classChanges.$inferSelect & { professor: string | null };
export type CourseEvent = typeof courseEvents.$inferSelect & { professor: string | null };

/** One class as a student follows it: a course, through one group. */
export const classKey = (courseKey: string, groupId: number) => `${courseKey}|${groupId}`;

/** One published session of a class, named by what a change stores about it. */
export const sessionKey = (s: { courseKey: string; groupId: number; kind: string; date: string; startMin: number }) =>
  `${s.courseKey}|${s.groupId}|${s.kind}|${s.date}|${s.startMin}`;

/** Events a professor controls: what a student edits or deletes in Google does not stick. */
export const isProfessorUid = (uid: string) => /^(change|session|assessment)-\d+$/.test(uid);

export interface TeachingRows {
  changes: ClassChange[];
  events: CourseEvent[];
}

/**
 * The rows for some groups. With a student, their own and the whole-group ones; without,
 * only the whole-group ones. Rows the professor withdrew are left out unless asked for.
 */
export function teachingRows(groupIds: number[], studentId: string | null, { withRevoked = false } = {}): TeachingRows {
  if (!groupIds.length) return { changes: [], events: [] };
  const db = getDb();
  const changes = db.select({ row: classChanges, professor: users.name }).from(classChanges)
    .leftJoin(users, eq(users.id, classChanges.professorId))
    .where(and(
      inArray(classChanges.groupId, groupIds),
      studentId ? or(isNull(classChanges.studentId), eq(classChanges.studentId, studentId)) : isNull(classChanges.studentId),
      withRevoked ? undefined : isNull(classChanges.revokedAt),
    )).all().map(({ row, professor }) => ({ ...row, professor }));
  const events = db.select({ row: courseEvents, professor: users.name }).from(courseEvents)
    .leftJoin(users, eq(users.id, courseEvents.professorId))
    .where(and(
      inArray(courseEvents.groupId, groupIds),
      studentId ? or(isNull(courseEvents.studentId), eq(courseEvents.studentId, studentId)) : isNull(courseEvents.studentId),
      withRevoked ? undefined : isNull(courseEvents.revokedAt),
    )).all().map(({ row, professor }) => ({ ...row, professor }));
  return { changes, events };
}

/** The change in force for each session: one made for the student beats one for the group. */
export function changesBySession(changes: ClassChange[]) {
  const map = new Map<string, ClassChange>();
  const ordered = [...changes].sort((a, b) => Number(a.studentId !== null) - Number(b.studentId !== null) || a.updatedAt - b.updatedAt);
  for (const change of ordered) map.set(sessionKey(change), change);
  return map;
}
