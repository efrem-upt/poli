import { createHash } from "node:crypto";
import { and, eq, inArray, notInArray, sql, type SQL } from "drizzle-orm";
import type { DB } from "@/db";
import {
  courses,
  entries,
  entryGroups,
  examSpecializations,
  exams,
  faculties,
  groups,
  sources,
  specializations,
  users,
  type SourceKind,
} from "@/db/schema";
import { groupsWithoutClasses, type GroupWithoutClasses } from "@/lib/group-classes";
import { isDatedMeeting } from "@/lib/time";
import type { Catalog } from "./catalog";
import { acronym, slugify } from "./text";
import type { NormalizedExam, NormalizedTimetable, SemesterRef, SpecRef } from "./types";

/** Writes scraped data into the database. Everything here is synchronous SQLite. */

export function specSlug(name: string, language?: string | null): string {
  const lang = (language ?? "")
    .toUpperCase()
    .split(/[\s,/]+/)
    .filter((l) => l && l !== "RO")
    .join("-")
    .toLowerCase();
  return slugify(name) + (lang ? `-${lang}` : "");
}

const sha = (s: string) => createHash("sha1").update(s).digest("hex");

/** Whether two names in one cohort are the same group under different labels ("1", "1.1", "1 (2)"). */
const relabelled = (a: string, b: string) =>
  !a || !b || [".", " ("].some((mark) => a.startsWith(b + mark) || b.startsWith(a + mark));

/* A row's key covers its document, sheet, room, weeks and groups, so a correction to any of
 * those reads as one class going and another arriving. What students attached to the first has
 * to follow it to the second. */

type Entry = typeof entries.$inferSelect;
/** A published class and the groups that attend it. */
type Published = Omit<Entry, "id" | "key"> & { groups: number[] };
type Sitting = Pick<typeof exams.$inferSelect, "courseName" | "courseAbbr" | "year" | "date" | "startMin" | "audience" | "room">;

/** Collects which new row each old one became, from the surest test to the loosest. */
function pairing<A, B>(gone: A[], now: B[]) {
  const pairs = new Map<A, B>();
  const claimed = new Set<B>();
  const take = (a: A, b: B) => { pairs.set(a, b); claimed.add(b); };
  const open = () => gone.filter((a) => !pairs.has(a));
  return {
    pairs,
    /** The best-scoring row, shared when there is no other: two rows can merge into one. */
    best(score: (a: A, b: B) => number) {
      for (const a of open()) {
        let found: B | undefined, top = 0;
        for (const b of now) {
          const s = score(a, b);
          if (s > top || (found && s === top && claimed.has(found) && !claimed.has(b))) [found, top] = [b, s];
        }
        if (found) take(a, found);
      }
    },
    /** Rows that can only be each other. */
    only(fits: (a: A, b: B) => boolean) {
      for (const a of open()) {
        const [b, more] = now.filter((x) => !claimed.has(x) && fits(a, x));
        if (b && !more && open().filter((x) => fits(x, b)).length === 1) take(a, b);
      }
    },
  };
}

/**
 * For each class that is going away, the row that publishes it now, when that can be told: the
 * same course and activity at the same hour, under another sheet or document, in a corrected
 * room, for a changed list of groups or in other weeks. `sameGroup` also accepts a relabel.
 */
function classSuccessors<A extends Published, B extends Published>(gone: A[], now: B[], sameGroup: (a: number, b: number) => boolean) {
  const shared = (a: Published, b: Published, same = (x: number, y: number) => x === y) =>
    a.groups.filter((g) => b.groups.some((h) => same(g, h))).length;
  const audience = (a: A, b: B) => a.groups.length === b.groups.length && shared(a, b) === a.groups.length;
  const hour = (a: A, b: B) => a.courseId === b.courseId && a.kind === b.kind && a.day === b.day
    && a.startMin === b.startMin && a.endMin === b.endMin;
  const { pairs, best, only } = pairing(gone, now);
  // Only the document or sheet is different.
  best((a, b) => +(hour(a, b) && a.weeks === b.weeks && a.room === b.room && audience(a, b)));
  // Another room.
  only((a, b) => hour(a, b) && a.weeks === b.weeks && a.isSlotOption === b.isSlotOption && audience(a, b));
  // Groups added, dropped or relabelled: the row that shares most of them.
  best((a, b) => hour(a, b) && a.weeks === b.weeks && a.room === b.room && a.isSlotOption === b.isSlotOption
    ? shared(a, b) * 1000 + shared(a, b, sameGroup) : 0);
  // Other weeks. A dated meeting on another date is another meeting.
  only((a, b) => hour(a, b) && a.room === b.room && a.isSlotOption === b.isSlotOption && audience(a, b)
    && !isDatedMeeting(a.weeks) && !isDatedMeeting(b.weeks));
  // The same printed cell, now read under another course name: a better importer, or a clipped
  // name the file now explains. Its end or weeks may be read differently too.
  only((a, b) => a.courseId !== b.courseId && a.semesterId === b.semesterId && a.rawText === b.rawText
    && a.kind === b.kind && a.day === b.day && a.startMin === b.startMin && audience(a, b)
    && !isDatedMeeting(a.weeks) && !isDatedMeeting(b.weeks));
  return pairs;
}

/** The same for exams: the same sitting of a course, possibly in another room. */
function examSuccessors<A extends Sitting, B extends Sitting>(gone: A[], now: B[]) {
  const sitting = (a: A, b: B) => (a.courseAbbr ?? a.courseName) === (b.courseAbbr ?? b.courseName)
    && a.year === b.year && a.date === b.date && a.startMin === b.startMin && a.audience === b.audience;
  const { pairs, best, only } = pairing(gone, now);
  best((a, b) => +(sitting(a, b) && a.room === b.room));
  only(sitting);
  return pairs;
}

/** Attendance marks follow a class or exam to the series key it has now. */
function carryMarks(db: DB, from: string, to: string) {
  db.run(sql`UPDATE OR IGNORE attendance SET series_key = ${to} WHERE series_key = ${from}`);
  // What is left would count a session twice: it is already marked under the new key.
  db.run(sql`DELETE FROM attendance WHERE series_key = ${from}`);
}

/** Google Calendar events, with their one-week moves ("<uid>-<date>"), answer to another uid. */
function renameCalendarLinks(db: DB, from: string, to: string) {
  db.run(sql`UPDATE OR IGNORE google_event_links SET uid = ${to} || substr(uid, ${from.length + 1})
    WHERE uid = ${from} OR uid LIKE ${from + "-%"}`);
}

/** Moves what students attached to a class onto the row that publishes it now. */
function carryClass(db: DB, from: Pick<Entry, "id" | "key">, to: Pick<Entry, "id" | "key">) {
  if (from.id !== to.id) {
    // Where a student has already changed the new row too, that change stands.
    db.run(sql`UPDATE OR IGNORE user_overrides SET entry_id = ${to.id} WHERE entry_id = ${from.id}`);
    db.run(sql`UPDATE OR IGNORE occurrence_overrides SET entry_id = ${to.id} WHERE entry_id = ${from.id}`);
    db.run(sql`UPDATE user_courses SET slot_entry_id = ${to.id} WHERE slot_entry_id = ${from.id}`);
    renameCalendarLinks(db, `entry-${from.id}`, `entry-${to.id}`);
  }
  carryMarks(db, `e:${from.key}`, `e:${to.key}`);
}

/** The same for an exam: its marks, the study blocks planned for it and its calendar event. */
function carryExam(db: DB, from: { id: number; key: string }, to: { id: number; key: string }) {
  if (from.id !== to.id) renameCalendarLinks(db, `exam-${from.id}`, `exam-${to.id}`);
  carryMarks(db, `x:${from.key}`, `x:${to.key}`);
  db.run(sql`UPDATE attendance SET course_key = ${`x:${to.key}`} WHERE course_key = ${`x:${from.key}`}`);
  db.run(sql`UPDATE personal_events SET plan = ${`study:${to.key}`} WHERE plan = ${`study:${from.key}`}`);
}

export function applyCatalog(db: DB, catalog: Catalog) {
  let facultyCount = 0;
  let specCount = 0;
  db.transaction((tx) => {
    for (const f of catalog.faculties) {
      const values = {
        // upt.ro serves some names with the diacritics as separate marks ("a" + "˘"). Stored that
        // way, "Facultatea de Mecanică" would not equal itself typed on a keyboard.
        name: f.name.normalize("NFC"),
        shortName: f.shortName,
        website: f.website,
        scheduleUrl: f.scheduleUrl,
        address: f.address,
        lat: f.lat,
        lng: f.lng,
      };
      // A page that could not be read leaves its fields empty; what is stored stays. The acronym
      // and timetable link are what the next step finds the faculty's documents by.
      const read = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null)) as Partial<typeof values>;
      const row = tx
        .insert(faculties)
        .values({ slug: f.slug, ...values })
        .onConflictDoUpdate({ target: faculties.slug, set: read })
        .returning({ id: faculties.id })
        .get();
      facultyCount++;
      for (const s of f.specializations) {
        const slug = specSlug(s.name, s.language);
        const set = {
          name: s.name.normalize("NFC"),
          domain: s.domain,
          language: s.language,
          durationYears: s.durationYears,
          url: s.url,
          source: "catalog" as const,
        };
        tx.insert(specializations)
          .values({ facultyId: row.id, degree: s.degree, slug, ...set })
          .onConflictDoUpdate({
            target: [specializations.facultyId, specializations.degree, specializations.slug],
            set,
          })
          .run();
        specCount++;
      }
    }
  });
  return { faculties: facultyCount, specializations: specCount };
}

export class Importer {
  private specs: Array<typeof specializations.$inferSelect>;
  private readonly specCache = new Map<string, number | null>();
  private readonly groupCache = new Map<string, number>();

  constructor(
    private readonly db: DB,
    private readonly facultyId: number,
    private readonly semesterId: number,
  ) {
    this.specs = db.select().from(specializations).where(eq(specializations.facultyId, facultyId)).all();
  }

  /** Finds the catalog specialization a timetable heading refers to, creating one if new. */
  resolveSpec(ref: SpecRef, create: boolean): number | null {
    const cacheKey = `${ref.degree}|${ref.code ?? ""}|${ref.name}|${ref.language ?? ""}|${create}`;
    const cached = this.specCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const code = ref.code?.toLowerCase();
    const withLang = specSlug(ref.name, ref.language);
    const candidates = this.specs.filter((s) => s.degree === ref.degree &&
      (!ref.language || specSlug("", s.language) === specSlug("", ref.language)));
    const unique = (rows: typeof candidates) => rows.length === 1 ? rows[0] : undefined;
    const named = candidates.filter((s) => slugify(s.name) === slugify(ref.name));
    const match = candidates.find((s) => s.slug === withLang && (ref.language || s.source === "catalog"))
      ?? unique(named.filter((s) => s.source === "catalog"))
      ?? unique(named)
      ?? (code && !named.length ? unique(candidates.filter((s) =>
        s.code?.toLowerCase() === code || acronym(s.name).toLowerCase() === code)) : undefined)
      ?? candidates.find((s) => s.slug === withLang);

    let id: number | null = match?.id ?? null;
    if (match && ref.code && !match.code) {
      this.db.update(specializations).set({ code: ref.code }).where(eq(specializations.id, match.id)).run();
      match.code = ref.code;
    }
    if (!match && create) {
      const row = this.db
        .insert(specializations)
        .values({
          facultyId: this.facultyId,
          degree: ref.degree,
          name: ref.name,
          slug: withLang,
          code: ref.code ?? null,
          language: ref.language ?? null,
          source: "schedule",
        })
        .returning()
        .get();
      this.specs.push(row);
      id = row.id;
    }
    if (create && id !== null && ref.previousSlugs?.length) {
      for (const old of this.specs.filter((s) => s.degree === ref.degree && s.id !== id && ref.previousSlugs!.includes(s.slug))) {
        this.moveProgramme(old.id, id);
        if (old.source === "schedule") {
          this.db.delete(specializations).where(eq(specializations.id, old.id)).run();
          this.specs = this.specs.filter((s) => s.id !== old.id);
        }
      }
    }
    this.specCache.set(cacheKey, id);
    return id;
  }

  /** Preserve selected groups, exams and entry IDs when a previous importer used an alias. */
  private moveProgramme(from: number, to: number) {
    for (const group of this.db.select().from(groups).where(eq(groups.specializationId, from)).all()) {
      const target = this.db.select().from(groups).where(and(eq(groups.specializationId, to),
        eq(groups.year, group.year), eq(groups.series, group.series), eq(groups.name, group.name))).get();
      if (target) {
        this.db.run(sql`INSERT OR IGNORE INTO entry_groups (entry_id, group_id)
          SELECT entry_id, ${target.id} FROM entry_groups WHERE group_id = ${group.id}`);
        this.db.update(users).set({ groupId: target.id }).where(eq(users.groupId, group.id)).run();
        // What professors set for the old group follows its students; deleting the group would drop it.
        this.db.run(sql`UPDATE OR IGNORE teaching_assignments SET group_id = ${target.id} WHERE group_id = ${group.id}`);
        this.db.run(sql`UPDATE class_changes SET group_id = ${target.id} WHERE group_id = ${group.id}`);
        this.db.run(sql`UPDATE course_events SET group_id = ${target.id} WHERE group_id = ${group.id}`);
        this.db.delete(groups).where(eq(groups.id, group.id)).run();
      } else {
        this.db.update(groups).set({ specializationId: to }).where(eq(groups.id, group.id)).run();
      }
    }
    this.db.update(users).set({ specializationId: to }).where(eq(users.specializationId, from)).run();
    this.db.run(sql`INSERT OR IGNORE INTO exam_specializations (exam_id, specialization_id)
      SELECT exam_id, ${to} FROM exam_specializations WHERE specialization_id = ${from}`);
    this.db.delete(examSpecializations).where(eq(examSpecializations.specializationId, from)).run();
  }

  private resolveGroup(specId: number, year: number, series: string, name: string): number {
    const key = `${specId}|${year}|${series}|${name}`;
    const cached = this.groupCache.get(key);
    if (cached) return cached;
    const row = this.db
      .insert(groups)
      .values({ specializationId: specId, year, series, name })
      .onConflictDoUpdate({
        target: [groups.specializationId, groups.year, groups.series, groups.name],
        set: { name },
      })
      .returning({ id: groups.id })
      .get();
    this.groupCache.set(key, row.id);
    return row.id;
  }

  private published(where: SQL) {
    const attending = new Map<number, number[]>();
    for (const { entryId, groupId } of this.db.select({ entryId: entryGroups.entryId, groupId: entryGroups.groupId })
      .from(entryGroups).innerJoin(entries, eq(entries.id, entryGroups.entryId)).where(where).all()) {
      const ids = attending.get(entryId) ?? [];
      ids.push(groupId);
      attending.set(entryId, ids);
    }
    return this.db.select().from(entries).where(where).all().map((e) => ({ ...e, groups: attending.get(e.id) ?? [] }));
  }

  /** Whether two group ids are one group of a cohort, possibly under another label. */
  private sameGroups() {
    const rows = new Map(this.db.select().from(groups).all().map((g) => [g.id, g]));
    return (a: number, b: number) => {
      const x = rows.get(a)!, y = rows.get(b)!;
      return a === b || (x.specializationId === y.specializationId && x.year === y.year && x.series === y.series
        && relabelled(x.name, y.name));
    };
  }

  /**
   * Replaces everything previously imported from one source with `tables`. With `partial`, a
   * sheet or page of the source could not be read, so a class none of whose groups appears in
   * `tables` is kept (and counted in `kept`).
   */
  importTimetable(sourceId: number, tables: NormalizedTimetable[], partial = false) {
    const stats = { entries: 0, courses: 0, groups: 0, kept: 0 };
    this.db.transaction(() => {
      const incoming = new Map<string, Published>();
      const seenCourses = new Set<number>();
      const seenGroups = new Set<number>();

      for (const table of tables) {
        const groupIds = table.groups.map((g) =>
          this.resolveGroup(this.resolveSpec(g.spec, true)!, g.year, g.series, g.name),
        );
        groupIds.forEach((id) => seenGroups.add(id));

        // Some printed sheets put several study years in one grid. A course
        // belongs to one year even when those years attend a lecture together.
        const byStudyYear = table.entries.flatMap((entry) => {
          const audiences = new Map<number, number[]>();
          for (const index of entry.groups) {
            const year = table.groups[index].year;
            const audience = audiences.get(year) ?? [];
            audience.push(index);
            audiences.set(year, audience);
          }
          return [...audiences.values()].map((groups) => ({ ...entry, groups }));
        });
        for (const e of byStudyYear) {
          const ids = [...new Set(e.groups.map((i) => groupIds[i]))].sort((a, b) => a - b);
          if (!ids.length) continue;
          const year = table.groups[e.groups[0]].year;
          const courseKey = `${this.facultyId}:${this.semesterId}:${year}:${slugify(e.courseName)}`;
          const course = this.db
            .insert(courses)
            .values({
              key: courseKey,
              semesterId: this.semesterId,
              facultyId: this.facultyId,
              name: e.courseName,
              abbreviation: e.courseAbbr,
              year,
            })
            // Keep the administrator's faculty-wide optional-course override.
            .onConflictDoUpdate({
              target: courses.key,
              set: { abbreviation: sql`coalesce(${courses.abbreviation}, ${e.courseAbbr})` },
            })
            .returning({ id: courses.id })
            .get();
          seenCourses.add(course.id);

          const key = sha(
            [sourceId, e.sheet, e.day, e.startMin, e.endMin, e.kind, slugify(e.courseName), ids.join(","), e.room ?? "", e.weeks].join("|"),
          );
          if (incoming.has(key)) continue;
          incoming.set(key, {
            semesterId: this.semesterId,
            sourceId,
            courseId: course.id,
            kind: e.kind,
            day: e.day,
            startMin: e.startMin,
            endMin: e.endMin,
            weeks: e.weeks,
            room: e.room,
            teacher: e.teacher,
            rawText: e.rawText,
            isSlotOption: e.isSlotOption,
            publishedOptional: e.publishedOptional ?? false,
            groups: ids,
          });
        }
      }

      const held = this.published(eq(entries.sourceId, sourceId));
      const known = new Set(held.map((e) => e.key));
      const gone = held.filter((e) => !incoming.has(e.key));
      const fresh = [...incoming].filter(([key]) => !known.has(key)).map(([key, row]) => ({ key, ...row }));
      const successors = classSuccessors(gone, fresh, this.sameGroups());
      // A corrected row keeps its id, and with it everything students attached to the class.
      const renamed = new Set<string>();
      for (const [old, next] of successors) {
        if (renamed.has(next.key)) continue;
        renamed.add(next.key);
        carryClass(this.db, old, { id: old.id, key: next.key });
        this.db.update(entries).set({ key: next.key }).where(eq(entries.id, old.id)).run();
      }

      const written = new Map<string, number>();
      for (const [key, { groups: attending, ...values }] of incoming) {
        const row = this.db
          .insert(entries)
          .values({ key, ...values })
          .onConflictDoUpdate({ target: entries.key, set: values })
          .returning({ id: entries.id })
          .get();
        written.set(key, row.id);
        this.db.delete(entryGroups).where(eq(entryGroups.entryId, row.id)).run();
        this.db.insert(entryGroups).values(attending.map((groupId) => ({ entryId: row.id, groupId }))).run();
        stats.entries++;
      }

      // Entries this source no longer contains.
      for (const old of gone) {
        const next = successors.get(old);
        const id = next && written.get(next.key)!;
        if (id === old.id) continue;
        // Two rows merged into one: the second one's students move onto it too.
        if (next) carryClass(this.db, old, { id: id!, key: next.key });
        else if (partial && !old.groups.some((g) => seenGroups.has(g))) {
          stats.kept++;
          continue;
        }
        this.db.delete(entries).where(eq(entries.id, old.id)).run();
      }
      stats.courses = seenCourses.size;
      stats.groups = seenGroups.size;
    });
    return stats;
  }

  importExams(sourceId: number, session: string, list: NormalizedExam[]) {
    let imported = 0;
    this.db.transaction(() => {
      const known = this.db
        .select({ name: courses.name, abbreviation: courses.abbreviation, year: courses.year })
        .from(courses)
        .where(eq(courses.facultyId, this.facultyId))
        .all();
      const examKey = (e: NormalizedExam) => sha([sourceId, e.date, e.startMin, e.room ?? "", e.rawText].join("|"));
      // A booking with a corrected room keeps its id and what students attached to it.
      const held = this.db.select().from(exams).where(eq(exams.sourceId, sourceId)).all();
      const incoming = new Map(list.map((e) => [examKey(e), e]));
      const heldKeys = new Set(held.map((x) => x.key));
      const fresh = [...incoming].filter(([key]) => !heldKeys.has(key)).map(([key, e]) => ({ ...e, key }));
      const renamed = new Set<string>();
      for (const [old, next] of examSuccessors(held.filter((x) => !incoming.has(x.key)), fresh)) {
        if (renamed.has(next.key)) continue;
        renamed.add(next.key);
        carryExam(this.db, old, { id: old.id, key: next.key });
        this.db.update(exams).set({ key: next.key }).where(eq(exams.id, old.id)).run();
      }
      const keep: string[] = [];
      for (const e of list) {
        const abbr = e.courseName === e.courseAbbr ? e.courseAbbr.toLowerCase() : null;
        const full =
          known.find((c) => abbr && c.abbreviation?.toLowerCase() === abbr && c.year === e.year) ??
          known.find((c) => abbr && c.abbreviation?.toLowerCase() === abbr);
        const key = examKey(e);
        if (keep.includes(key)) continue;
        keep.push(key);
        const values = {
          facultyId: this.facultyId,
          sourceId,
          session,
          courseName: full?.name ?? e.courseName,
          courseAbbr: e.courseAbbr,
          date: e.date,
          startMin: e.startMin,
          endMin: e.endMin,
          room: e.room,
          teacher: e.teacher,
          audience: e.audience,
          year: e.year,
          rawText: e.rawText,
        };
        const row = this.db
          .insert(exams)
          .values({ key, ...values })
          .onConflictDoUpdate({ target: exams.key, set: values })
          .returning({ id: exams.id })
          .get();
        this.db.delete(examSpecializations).where(eq(examSpecializations.examId, row.id)).run();
        const specIds = [...new Set(e.specs.map((s) => this.resolveSpec(s, false)).filter((id): id is number => id !== null))];
        if (specIds.length) {
          this.db
            .insert(examSpecializations)
            .values(specIds.map((specializationId) => ({ examId: row.id, specializationId })))
            .run();
        }
        imported++;
      }
      const stale = keep.length
        ? and(eq(exams.sourceId, sourceId), notInArray(exams.key, keep))
        : eq(exams.sourceId, sourceId);
      this.db.delete(exams).where(stale).run();
    });
    return imported;
  }

  /**
   * Removes a term's publications that the faculty page no longer links, after moving what
   * students attached to them onto the `imported` documents that replace them. While a linked
   * document cannot be imported (`complete` false), a class or exam goes only if an imported
   * one publishes it again: the same course (and activity) for every one of its audiences.
   */
  retire(kind: SourceKind, term: SemesterRef, linked: string[], imported: number[], complete: boolean) {
    this.db.transaction(() => {
      const gone = this.db.select({ id: sources.id }).from(sources).where(and(
        eq(sources.facultyId, this.facultyId), eq(sources.kind, kind),
        eq(sources.academicYear, term.academicYear), eq(sources.semester, term.number),
        notInArray(sources.url, linked),
      )).all().map((s) => s.id);
      if (!gone.length) return;

      const same = this.sameGroups();
      const classes = this.published(inArray(entries.sourceId, gone));
      const replacements = imported.length ? this.published(inArray(entries.sourceId, imported)) : [];
      const successors = classSuccessors(classes, replacements, same);
      for (const old of classes) {
        const again = old.groups.length > 0 && old.groups.every((g) => replacements.some((n) =>
          n.courseId === old.courseId && n.kind === old.kind && n.groups.some((h) => same(g, h))));
        if (!complete && !again) continue;
        const next = successors.get(old);
        if (next) carryClass(this.db, old, next);
        this.db.delete(entries).where(eq(entries.id, old.id)).run();
      }

      const sittings = (ids: number[]) => {
        const rows = ids.length ? this.db.select().from(exams).where(inArray(exams.sourceId, ids)).all() : [];
        const specs = rows.length
          ? this.db.select().from(examSpecializations).where(inArray(examSpecializations.examId, rows.map((x) => x.id))).all()
          : [];
        return rows.map((x) => ({ ...x, specs: specs.filter((s) => s.examId === x.id).map((s) => s.specializationId) }));
      };
      const oldExams = sittings(gone);
      const newExams = sittings(imported);
      const moved = examSuccessors(oldExams, newExams);
      for (const old of oldExams) {
        const ofCourse = newExams.filter((n) => (n.courseAbbr ?? n.courseName) === (old.courseAbbr ?? old.courseName) && n.year === old.year);
        const again = ofCourse.length > 0 && old.specs.every((s) => ofCourse.some((n) => n.specs.includes(s)));
        if (!complete && !again) continue;
        const next = moved.get(old);
        if (next) carryExam(this.db, old, next);
        this.db.delete(exams).where(eq(exams.id, old.id)).run();
      }

      // While incomplete, a document stays listed until nothing it published is left.
      const left = new Set([
        ...this.db.select({ id: entries.sourceId }).from(entries).where(inArray(entries.sourceId, gone)).all(),
        ...this.db.select({ id: exams.sourceId }).from(exams).where(inArray(exams.sourceId, gone)).all(),
      ].map((r) => r.id));
      const had = new Set([...classes, ...oldExams].map((r) => r.sourceId));
      this.db.delete(sources).where(inArray(sources.id, gone.filter((id) => complete || (had.has(id) && !left.has(id))))).run();
    });
  }

  /**
   * Removes courses and groups nothing refers to any more. Returns the groups whose students
   * are left without classes, for the run to report.
   */
  prune(): GroupWithoutClasses[] {
    this.db.run(sql`
      DELETE FROM courses
      WHERE faculty_id = ${this.facultyId} AND semester_id = ${this.semesterId}
        AND id NOT IN (SELECT course_id FROM entries)`);
    const specIds = this.specs.map((s) => s.id);
    if (!specIds.length) return [];
    // When the source withdraws a duplicate label and publishes one group for the
    // cohort, an existing profile still refers to that same cohort.
    const cohorts = sql`
      WITH active AS (
        SELECT DISTINCT g.id, g.specialization_id, g.year, g.series
        FROM groups g JOIN entry_groups eg ON eg.group_id = g.id JOIN entries e ON e.id = eg.entry_id
        JOIN specializations sp ON sp.id = g.specialization_id
        WHERE sp.faculty_id = ${this.facultyId} AND e.semester_id = ${this.semesterId}
      ), sole AS (
        SELECT specialization_id, year, series, min(id) AS id
        FROM active GROUP BY specialization_id, year, series HAVING count(*) = 1
      )`;
    const replaced = this.db.all<{ oldId: number; newId: number; oldName: string; newName: string }>(sql`${cohorts}
      SELECT old.id AS oldId, sole.id AS newId, old.name AS oldName, kept.name AS newName
      FROM groups old JOIN sole USING (specialization_id, year, series) JOIN groups kept ON kept.id = sole.id
      WHERE old.id <> sole.id`);
    const mine = `${this.facultyId}:${this.semesterId}:%`;
    for (const { oldId, newId, oldName, newName } of replaced) {
      // The same group under a new label takes its students, its professors' work and its
      // extra courses along. A named sibling missing from one publication ("1.2" next to
      // "1.1") keeps them: the column may be back in the next one.
      if (!relabelled(oldName, newName)) continue;
      this.db.update(users).set({ groupId: newId }).where(eq(users.groupId, oldId)).run();
      this.db.run(sql`UPDATE OR IGNORE teaching_assignments SET group_id = ${newId} WHERE group_id = ${oldId} AND course_key LIKE ${mine}`);
      this.db.run(sql`DELETE FROM teaching_assignments WHERE group_id = ${oldId} AND course_key LIKE ${mine}`);
      this.db.run(sql`UPDATE class_changes SET group_id = ${newId} WHERE group_id = ${oldId} AND course_key LIKE ${mine}`);
      this.db.run(sql`UPDATE course_events SET group_id = ${newId} WHERE group_id = ${oldId} AND course_key LIKE ${mine}`);
      this.db.run(sql`
        UPDATE user_extra_courses SET group_id = ${newId}
        WHERE group_id = ${oldId} AND course_id IN
          (SELECT id FROM courses WHERE faculty_id = ${this.facultyId} AND semester_id = ${this.semesterId})`);
    }
    const used = this.db.selectDistinct({ id: entryGroups.groupId }).from(entryGroups).all().map((r) => r.id);
    const picked = this.db
      .selectDistinct({ id: users.groupId })
      .from(users)
      .all()
      .map((r) => r.id)
      .filter((id): id is number => id !== null);
    // A group with no classes this time still holds what people attached to it.
    const attached = this.db.all<{ id: number }>(sql`
      SELECT group_id AS id FROM teaching_assignments UNION SELECT group_id FROM class_changes
      UNION SELECT group_id FROM course_events UNION SELECT group_id FROM user_extra_courses`).map((r) => r.id);
    const keepIds = [...new Set([...used, ...picked, ...attached])];
    this.db
      .delete(groups)
      .where(
        keepIds.length
          ? and(inArray(groups.specializationId, specIds), notInArray(groups.id, keepIds))
          : inArray(groups.specializationId, specIds),
      )
      .run();
    return groupsWithoutClasses(this.db, this.semesterId, { facultyId: this.facultyId });
  }
}
