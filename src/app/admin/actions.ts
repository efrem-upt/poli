"use server";

import { revalidatePath } from "next/cache";
import { eq, ne } from "drizzle-orm";
import { getDb } from "@/db";
import { courses, semesters, users, type Role } from "@/db/schema";
import { getT } from "@/i18n/server";
import { requireAdmin } from "@/lib/auth";
import { assignClass, removeAssignment, TeachingError, teachingOptions, type TeachingOption } from "@/lib/teaching";

const ROLES: Role[] = ["student", "professor", "admin"];

export async function setCurrentSemesterAction(form: FormData) {
  await requireAdmin();
  const id = Number(form.get("semesterId"));
  const db = getDb();
  if (!db.select().from(semesters).where(eq(semesters.id, id)).get()) return;
  db.transaction((tx) => {
    tx.update(semesters).set({ isCurrent: false }).where(ne(semesters.id, id)).run();
    tx.update(semesters).set({ isCurrent: true }).where(eq(semesters.id, id)).run();
  });
  revalidatePath("/", "layout");
}

export async function setCourseOptionalAction(form: FormData) {
  await requireAdmin();
  const id = Number(form.get("courseId"));
  const isOptional = form.get("isOptional") === "true";
  getDb().update(courses).set({ isOptional }).where(eq(courses.id, id)).run();
  revalidatePath("/", "layout");
}

export async function setUserRoleAction(form: FormData) {
  const admin = await requireAdmin();
  const id = String(form.get("userId"));
  const role = ROLES.find((r) => r === form.get("role"));
  // An admin cannot demote themselves, so there is always at least one left.
  if (!role || id === admin.id) return;
  getDb().update(users).set({ role }).where(eq(users.id, id)).run();
  revalidatePath("/admin");
}

/** The classes of one group, loaded when the administrator picks it. */
export async function teachingOptionsAction(groupId: number): Promise<TeachingOption[]> {
  await requireAdmin();
  return Number.isInteger(groupId) ? teachingOptions(groupId) : [];
}

export interface AssignState {
  error?: string;
  done?: string;
}

export async function assignClassAction(_prev: AssignState, form: FormData): Promise<AssignState> {
  await requireAdmin();
  const t = (await getT()).admin.teaching;
  const professorId = String(form.get("professorId") ?? "");
  const groupId = Number(form.get("groupId"));
  // "kind|courseKey": a kind never holds the separator, a course key may.
  const [kind, ...rest] = String(form.get("class") ?? "").split("|");
  const courseKey = rest.join("|");
  if (!professorId || !groupId || !courseKey) return { error: t.errors.incomplete };
  try {
    assignClass(professorId, courseKey, groupId, kind);
  } catch (error) {
    if (!(error instanceof TeachingError)) throw error;
    return { error: t.errors.notAssigned };
  }
  revalidatePath("/admin");
  return { done: t.assigned };
}

export async function removeAssignmentAction(form: FormData) {
  await requireAdmin();
  removeAssignment(Number(form.get("assignmentId")));
  revalidatePath("/admin");
}
