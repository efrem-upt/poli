import { sql, type SQL } from "drizzle-orm";
import type { DB } from "@/db";

export interface GroupWithoutClasses {
  programme: string;
  year: number;
  series: string;
  name: string;
  students: number;
}

/**
 * Groups that students are on and that have no classes in a term, while other groups of
 * their programme and year do: a column missing from a publication, or a group renamed.
 * The students stay on them; the import run and their calendar say so.
 */
export function groupsWithoutClasses(db: DB, semesterId: number, only: { facultyId: number } | { groupId: number }): GroupWithoutClasses[] {
  const scope = "groupId" in only ? sql`g.id = ${only.groupId}` : sql`sp.faculty_id = ${only.facultyId}`;
  const taught = (groupId: SQL) => sql`EXISTS (SELECT 1 FROM entry_groups eg JOIN entries e ON e.id = eg.entry_id
    WHERE eg.group_id = ${groupId} AND e.semester_id = ${semesterId})`;
  return db.all<GroupWithoutClasses>(sql`
    SELECT sp.name AS programme, g.year, g.series, g.name, count(u.id) AS students
    FROM groups g
    JOIN specializations sp ON sp.id = g.specialization_id
    JOIN users u ON u.group_id = g.id AND u.role <> 'professor'
    WHERE ${scope} AND NOT ${taught(sql`g.id`)}
      AND EXISTS (SELECT 1 FROM groups o
        WHERE o.specialization_id = g.specialization_id AND o.year = g.year AND ${taught(sql`o.id`)})
    GROUP BY g.id
    ORDER BY sp.name, g.year, g.series, g.name`);
}
