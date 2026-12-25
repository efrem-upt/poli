import "server-only";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { googleEventLinks, googleExceptions, personalEvents } from "@/db/schema";
import type { CalendarFields, CalendarTiming, GoogleEvent } from "./calendar-types";
import { isProfessorUid } from "./class-changes";
import { campusDate, instant, occurrenceKey, personalTimes, sameTiming } from "./calendar-timing";
import type { Locale } from "@/i18n/config";
import type { User } from "./auth";
import { sourceItems, startsInWeeks, type ExportItem } from "./export";
import { equalField, fieldNames, localFields, remoteFields } from "./google-event";
import { TIME_ZONE, mondayOf } from "./time";

export type Link = typeof googleEventLinks.$inferSelect;
export const linkKey = (userId: string, uid: string) => and(eq(googleEventLinks.userId, userId), eq(googleEventLinks.uid, uid));
const personalKey = (userId: string, id: number) => and(eq(personalEvents.userId, userId), eq(personalEvents.id, id));
const personalId = (uid: string) => /^personal-(\d+)$/.test(uid) ? Number(uid.slice(9)) : undefined;
/** The link of a weekly (or dated) class of the timetable, not of one week moved on its own. */
export const isClassUid = (uid: string) => /^entry-\d+$/.test(uid);

/**
 * A stored per-date edit. `hiddenByPoli` marks one Poli took down in Google because a
 * professor's change replaces that date: it is put back when the change is withdrawn.
 */
export type SavedInstance = GoogleEvent & { hiddenByPoli?: boolean };

export function saveInstance(userId: string, googleId: string, event: SavedInstance) {
  getDb().update(googleExceptions).set({ event })
    .where(and(eq(googleExceptions.userId, userId), eq(googleExceptions.googleId, googleId))).run();
}

/* ───────────────────────────── The weeks left out of a series ───────────────────────────── */

/** The weeks of a class that Poli publishes apart from its series. */
export const leftOutWeeks = (item?: ExportItem) => [...(item?.replacedWeeks ?? []), ...(item?.movedWeeks ?? [])];

const isExdate = (line: string) => /^EXDATE[;:]/i.test(line);

/** The values of one EXDATE line, each with the `occurrenceKey` of what it leaves out. */
function exdateValues(line: string, zone = TIME_ZONE) {
  const colon = line.indexOf(":");
  const timeZone = /;TZID=([^;]+)/i.exec(line.slice(0, colon))?.[1] ?? zone;
  return line.slice(colon + 1).split(",").map(value => ({ value, key: value.length === 8
    ? value.slice(0, 4) + "-" + value.slice(4, 6) + "-" + value.slice(6) : occurrenceKey({ dateTime: value, timeZone }) }));
}

/** The occurrences a series leaves out. */
function exclusions(timing?: Partial<CalendarTiming> | null) {
  return new Set((timing?.recurrence ?? []).filter(isExdate)
    .flatMap(line => exdateValues(line, timing?.start?.timeZone).map(v => v.key)));
}

export function sameExclusions(a: Partial<CalendarTiming>, b: Partial<CalendarTiming>) {
  const x = exclusions(a);
  const y = exclusions(b);
  return x.size === y.size && [...x].every(key => y.has(key));
}

/** The same start, end and repeat rule, whichever single dates are left out. */
export function sameSeries(a: CalendarTiming, b: CalendarTiming) {
  const rule = (t: CalendarTiming) => ({ ...t, recurrence: t.recurrence?.filter(line => !isExdate(line)) });
  return sameTiming(rule(a), rule(b));
}

/** A series of the student's own without the weeks Poli publishes differently. */
export function withoutWeeks(timing: CalendarTiming, weeks: string[]): CalendarTiming {
  const starts = timing.recurrence?.length ? startsInWeeks(timing, weeks) : [];
  if (!starts.length) return timing;
  const zone = timing.start.timeZone ?? TIME_ZONE;
  const line = timing.start.date
    ? "EXDATE;VALUE=DATE:" + starts.map(s => s.date!.replaceAll("-", "")).join(",")
    : "EXDATE;TZID=" + zone + ":" + starts.map(s => instant(s).setZone(zone).toFormat("yyyyMMdd'T'HHmmss")).join(",");
  return { ...timing, recurrence: [...timing.recurrence!, line] };
}

function dropExclusions(timing: CalendarTiming, drop: (key: string) => boolean): CalendarTiming {
  if (!timing.recurrence) return timing;
  return { ...timing, recurrence: timing.recurrence.flatMap(line => {
    if (!isExdate(line)) return [line];
    const values = exdateValues(line, timing.start.timeZone);
    const kept = values.filter(v => !drop(v.key));
    if (kept.length === values.length) return [line];
    return kept.length ? [line.slice(0, line.indexOf(":") + 1) + kept.map(v => v.value).join(",")] : [];
  }) };
}

const weekOf = (key: string) => mondayOf(key.length === 10 ? key : campusDate({ dateTime: key }));

export function sourceFields(user: User, locale: Locale, links: Link[]) {
  const items = new Map(sourceItems(user, locale).map(item => [item.uid, item]));
  const fields = new Map([...items].map(([uid, item]) => [uid, localFields(item)]));
  for (const link of links) {
    const local = fields.get(link.uid);
    // Changing Poli's export default must preserve reminders the student manages in Google.
    if (local && (link.origin === "google" || link.overrides?.reminders)) {
      local.reminders = link.base.reminders;
    }
  }
  return { fields, items };
}

function personalPatch(fields: Partial<CalendarFields>) {
  return {
    ...(fields.summary !== undefined ? { title: fields.summary } : {}),
    ...(fields.location !== undefined ? { location: fields.location || null } : {}),
    ...(fields.description !== undefined ? { description: fields.description || null } : {}),
    ...(fields.timing ? { ...personalTimes(fields.timing), calendarTiming: fields.timing } : {}),
  };
}

export function forgetLink(userId: string, link: Link) {
  const db = getDb();
  db.delete(googleExceptions).where(and(eq(googleExceptions.userId, userId), eq(googleExceptions.parentId, link.googleId))).run();
  db.delete(googleEventLinks).where(linkKey(userId, link.uid)).run();
}

/** Only retain event fields needed by Poli. Invitations, attachments and conference details stay at Google. */
export function snapshot(e: GoogleEvent): GoogleEvent {
  if (!e.id || (e.status !== "cancelled" && !e.etag)) throw new Error("Google Calendar returned an incomplete event.");
  const { id, etag, status, summary, location, description, start, end, recurrence, endTimeUnspecified, reminders, recurringEventId, originalStartTime } = e;
  return { id, etag, status, summary, location, description, start, end, recurrence, endTimeUnspecified, reminders, recurringEventId, originalStartTime };
}

/** A whole Google's page set is applied synchronously in the caller's SQLite transaction. */
export function acceptChanges(user: User, locale: Locale, events: GoogleEvent[], full: boolean) {
  const db = getDb();
  const links = db.select().from(googleEventLinks).where(eq(googleEventLinks.userId, user.id)).all();
  const { fields: sources, items } = sourceFields(user, locale, links);
  const byId = new Map(links.map(link => [link.googleId, link]));
  const byUid = new Map(links.map(link => [link.uid, link]));
  const received = new Set(events.map(e => e.id));
  // An expired cursor needs a fresh listing. A missing previously acknowledged resource is a deletion.
  const resources = full ? [...events, ...links.filter(l => l.remote && l.remote.status !== "cancelled" && !received.has(l.googleId))
    .map(l => ({ id: l.googleId, status: "cancelled" } as GoogleEvent))] : events;
  const exceptions = db.select().from(googleExceptions).where(eq(googleExceptions.userId, user.id)).all();
  const existingExceptions = new Map(exceptions.map(e => [e.googleId, e]));
  for (const event of resources) {
    const previousException = existingExceptions.get(event.id);
    const parentId = event.recurringEventId ?? previousException?.parentId;
    if (parentId) {
      const saved = snapshot({ ...event, recurringEventId: parentId, originalStartTime: event.originalStartTime ?? previousException?.event.originalStartTime });
      if (!saved.originalStartTime) continue;
      const parent = byId.get(parentId);
      // Cancelling a date Poli's series leaves out is Poli's doing, or Google following it,
      // not the student deleting the class: their own edit of that date is kept.
      if (event.status === "cancelled" && parent && isClassUid(parent.uid)) {
        const prior: SavedInstance | undefined = previousException?.event;
        if (prior?.hiddenByPoli && prior.etag === event.etag) continue;
        const arriving = events.find(e => e.id === parentId);
        const key = occurrenceKey(saved.originalStartTime);
        if (exclusions(parent.remote).has(key) || (arriving && exclusions(arriving as Partial<CalendarTiming>).has(key))) {
          if (prior && prior.status !== "cancelled") saveInstance(user.id, event.id, { ...prior, etag: event.etag, hiddenByPoli: true });
          continue;
        }
      }
      db.insert(googleExceptions).values({ userId: user.id, googleId: event.id, parentId, event: saved })
        .onConflictDoUpdate({ target: [googleExceptions.userId, googleExceptions.googleId], set: { parentId, event: saved } }).run();
      continue;
    }
    let link = byId.get(event.id);
    if (link && !link.origin && event.status !== "cancelled") {
      const origin = event.extendedProperties?.private?.uptOrar === link.uid ? "poli" : "google";
      db.update(googleEventLinks).set({ origin }).where(linkKey(user.id, link.uid)).run();
    }
    if (link?.remote?.etag && event.etag === link.remote.etag && event.status === link.remote.status) continue;
    if (event.status === "cancelled") {
      if (!link) continue;
      // What a professor set is published again: forgetting the link creates a fresh copy.
      if (isProfessorUid(link.uid)) { forgetLink(user.id, link); continue; }
      const id = personalId(link.uid);
      if (id !== undefined) db.delete(personalEvents).where(personalKey(user.id, id)).run();
      db.update(googleEventLinks).set({ remote: snapshot(event), pending: null }).where(linkKey(user.id, link.uid)).run();
      continue;
    }
    const fields = remoteFields(event);
    if (!link) {
      const tagged = event.extendedProperties?.private?.uptOrar;
      if (tagged && !byUid.has(tagged) && !sources.has(tagged)) continue;
      let uid: string;
      let base: CalendarFields;
      let origin: "poli" | "google";
      if (tagged && sources.has(tagged) && !byUid.has(tagged)) {
        origin = "poli";
        uid = tagged;
        base = sources.get(uid)!;
      } else {
        origin = "google";
        const row = db.insert(personalEvents).values({
          userId: user.id, title: fields.summary, ...personalTimes(fields.timing), ...personalPatch(fields),
        }).returning({ id: personalEvents.id }).get();
        uid = "personal-" + row.id;
        base = { ...fields, reminders: { useDefault: true } };
        sources.set(uid, base);
      }
      link = db.insert(googleEventLinks).values({ userId: user.id, uid, googleId: event.id, base, origin }).returning().get();
      byUid.set(uid, link);
      byId.set(event.id, link);
    }
    if (!sources.has(link.uid) && link.remote?.status === "cancelled" && personalId(link.uid) !== undefined) {
      const restored = db.insert(personalEvents).values({
        userId: user.id, title: fields.summary, ...personalTimes(fields.timing), ...personalPatch(fields),
      }).returning().get();
      const uid = "personal-" + restored.id;
      const base = { ...fields, reminders: { useDefault: true } };
      link = db.update(googleEventLinks).set({ uid, base, remote: null, overrides: null }).where(linkKey(user.id, link.uid)).returning().get();
      sources.set(uid, base);
    }
    const current = sources.get(link.uid);
    // If the local personal record has already been removed, the subsequent upload deletes its remote copy.
    if (!current) {
      db.update(googleEventLinks).set({ remote: snapshot(event) }).where(linkKey(user.id, link.uid)).run();
      continue;
    }
    const prior = link.remote && link.remote.status !== "cancelled" ? remoteFields(link.remote) : link.base;
    const base = { ...link.base };
    const overrides = link.remote?.status === "cancelled" ? {} as Partial<CalendarFields> : { ...link.overrides };
    const changes: Partial<CalendarFields> = {};
    const id = personalId(link.uid);
    for (const key of fieldNames) {
      if (link.pending && key in link.pending && equalField(key, link.pending, fields)) {
        // Google accepted an earlier write whose response was lost. Preserve any newer local edit.
        // A write of the student's own series time, less some weeks, leaves it theirs.
        if (key === "timing" && overrides.timing && sameSeries(link.pending.timing!, overrides.timing)) {
          base.timing = current.timing;
          continue;
        }
        Object.assign(base, { [key]: link.pending[key] });
        delete overrides[key];
        continue;
      }
      if (equalField(key, prior, fields)) continue;
      // A professor's date, time, room and title are written back over a Google edit.
      if (key !== "reminders" && isProfessorUid(link.uid)) {
        Object.assign(base, { [key]: fields[key] });
        delete overrides[key];
        continue;
      }
      // If both sides edited the same field since the last sync, accept the Google edit.
      // Distinct local edits keep their old baseline and are uploaded independently.
      if (id !== undefined && key !== "reminders") {
        Object.assign(changes, { [key]: fields[key] });
        Object.assign(base, { [key]: fields[key] });
      } else if (key === "timing" && isClassUid(link.uid)) {
        // Exclusions Poli wrote for changed weeks are not part of the series the student chose.
        const own = exclusions(link.overrides?.timing);
        // Compared by week: a new class hour moves every excluded instant.
        const scheduledNow = new Set([...exclusions(current.timing)].map(weekOf));
        const weeks = new Set([
          ...leftOutWeeks(items.get(link.uid)),
          ...[...exclusions(link.base.timing)].map(weekOf).filter(week => !scheduledNow.has(week)),
          ...(link.overrides?.timing ? [...exclusions(link.remote)].filter(k => !own.has(k)).map(weekOf) : []),
        ]);
        const chosen = dropExclusions(fields.timing, k => weeks.has(weekOf(k)) && !own.has(k));
        const scheduled = dropExclusions(current.timing, k => weeks.has(weekOf(k)));
        if (sameSeries(chosen, scheduled) && sameExclusions(chosen, scheduled)) {
          // Back at Poli's time: the next upload writes Poli's exclusions over Google's.
          delete overrides.timing;
          base.timing = fields.timing;
        } else {
          overrides.timing = chosen;
          base.timing = current.timing;
        }
      } else {
        Object.assign(base, { [key]: current[key] });
        if (equalField(key, fields, current)) delete overrides[key];
        else Object.assign(overrides, { [key]: fields[key] });
      }
    }
    if (id !== undefined && Object.keys(changes).length) db.update(personalEvents).set(personalPatch(changes)).where(personalKey(user.id, id)).run();
    db.update(googleEventLinks).set({ base, overrides, pending: null, remote: snapshot(event) }).where(linkKey(user.id, link.uid)).run();
  }
  if (full) {
    for (const ex of exceptions) {
      const parent = byId.get(ex.parentId);
      const start = ex.event.originalStartTime;
      // Google need not list a date the series leaves out: the student's edit of it is kept.
      if (parent && isClassUid(parent.uid) && start && exclusions(parent.remote).has(occurrenceKey(start))) continue;
      if (!received.has(ex.googleId)) db.delete(googleExceptions).where(and(eq(googleExceptions.userId, user.id), eq(googleExceptions.googleId, ex.googleId))).run();
    }
  }
}
