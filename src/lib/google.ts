import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, lte } from "drizzle-orm";
import { getDb } from "@/db";
import { googleEventLinks, googleExceptions, googleSyncState, users } from "@/db/schema";
import type { Locale } from "@/i18n/config";
import { settings } from "@/i18n/messages/settings";
import type { User } from "./auth";
import type { CalendarFields, GoogleEvent, GoogleSyncMode } from "./calendar-types";
import { call, GoogleError, token } from "./google-api";
import { equalField, fieldNames, googleBody, remoteFields } from "./google-event";
import {
  acceptChanges, forgetLink, isClassUid, leftOutWeeks, linkKey, sameExclusions, sameSeries, saveInstance, snapshot,
  sourceFields, withoutWeeks, type Link, type SavedInstance,
} from "./google-reconcile";
import { publishCalendar, type Api } from "./google-publish";
import { campusDate } from "./calendar-timing";
import type { ExportItem } from "./export";
import { TIME_ZONE, mondayOf } from "./time";

export { appUrl, consentUrl, exchangeCode, googleConfigured, GoogleError } from "./google-api";
const INTERVAL = 60_000;
const LEASE = 90_000;
type Result = { events: number; calendarId: string };
type EventPage = { items?: GoogleEvent[]; nextPageToken?: string; nextSyncToken?: string };
const absent = (e: unknown) => e instanceof GoogleError && (e.status === 404 || e.status === 410);

/**
 * A per-date edit on a week a professor changed would show that class twice in Google. It is
 * taken down there but kept here, and put back if the professor withdraws the change.
 */
async function syncReplacedInstances(userId: string, links: Link[], items: Map<string, ExportItem>,
  pathFor: (googleId: string) => string, api: Api) {
  const series = new Map(links.filter(l => isClassUid(l.uid) && l.remote?.status !== "cancelled").map(l => [l.googleId, l.uid]));
  let writes = 0;
  for (const row of getDb().select().from(googleExceptions).where(eq(googleExceptions.userId, userId)).all()) {
    const item = items.get(series.get(row.parentId) ?? "");
    let edit: SavedInstance = row.event;
    if (!item || !edit.originalStartTime || edit.status === "cancelled") continue;
    const hide = !!item.replacedWeeks?.includes(mondayOf(campusDate(edit.originalStartTime)));
    if (hide === !!edit.hiddenByPoli) continue;
    let body: object = { status: "cancelled" };
    if (!hide) {
      const fields: Record<string, unknown> = googleBody(remoteFields(edit), true);
      delete fields.recurrence; // An instance has no repeat rule of its own.
      body = { ...fields, status: "confirmed" };
    }
    const path = pathFor(row.googleId);
    const asSaved = (event: GoogleEvent) => snapshot({ ...event, recurringEventId: row.parentId,
      originalStartTime: event.originalStartTime ?? row.event.originalStartTime });
    let written: GoogleEvent | undefined;
    try {
      try { written = await api<GoogleEvent>("PATCH", path, body, hide ? edit.etag : "*"); }
      catch (e) {
        if (!(e instanceof GoogleError) || e.status !== 412) throw e;
        // The student edited this date since the download: that edit is the one to keep.
        const latest = await api<GoogleEvent>("GET", path);
        if (latest.status !== "cancelled") edit = asSaved(latest);
        written = await api<GoogleEvent>("PATCH", path, body, latest.etag);
      }
      writes++;
    } catch (e) { if (!absent(e)) throw e; }
    const kept: SavedInstance = { ...edit, etag: written?.etag ?? edit.etag, hiddenByPoli: hide };
    saveInstance(userId, row.googleId, !hide && written ? asSaved(written) : kept);
  }
  return writes;
}

async function syncAccount(id: string, requestLocale?: Locale): Promise<Result> {
  const db = getDb();
  const account = () => db.select().from(users).where(eq(users.id, id)).get();
  const user = account();
  const locale = user?.locale ?? requestLocale ?? "en";
  const t = settings[locale].export.google;
  if (!user?.googleRefreshToken) throw new GoogleError(t.notConnected, 401, true);
  const key = eq(googleSyncState.userId, id);
  const lease = randomUUID();
  const owns = and(key, eq(googleSyncState.lease, lease));
  db.insert(googleSyncState).values({ userId: id }).onConflictDoNothing().run();
  const state = db.update(googleSyncState).set({ lease, leaseUntil: Date.now() + LEASE })
    .where(and(key, lte(googleSyncState.leaseUntil, Date.now()))).returning().get();
  if (!state) throw new GoogleError(t.inProgress, 409, true);

  // SQLite also serializes workers in different Node processes. Renew around each network
  // request and fence all subsequent writes if the user disconnects or a lease expires.
  const guard = () => {
    if (!db.update(googleSyncState).set({ leaseUntil: Date.now() + LEASE }).where(owns).run().changes) {
      throw new GoogleError(t.tryAgain, 409, true);
    }
  };
  try {
    let access: string;
    try {
      access = (await token({ grant_type: "refresh_token", refresh_token: user.googleRefreshToken })).access_token;
    } catch (e) {
      if (e instanceof GoogleError && e.reason === "invalid_grant") {
        guard();
        disconnectGoogle(id);
        throw new GoogleError(t.revoked, 401, true);
      }
      throw e;
    }
    async function api<T>(method: string, path: string, body?: unknown, etag?: string): Promise<T> {
      guard();
      try { return await call<T>(access, method, path, body, etag); }
      finally { guard(); }
    }
    let calendarId = user.googleCalendarId;
    let cursor = state.mode === "two_way" ? state.cursor : null;
    if (calendarId) {
      const path = "/calendars/" + encodeURIComponent(calendarId);
      try {
        const calendar = await api<{ summary: string }>("GET", path);
        if (calendar.summary === "UPT Orar") await api("PATCH", path, { summary: "Poli" });
      } catch (e) {
        if (!absent(e)) throw e;
        calendarId = null;
      }
    }
    if (!calendarId) {
      const created = await api<{ id: string }>("POST", "/calendars", { summary: "Poli", timeZone: TIME_ZONE });
      if (!created.id) throw new Error("Google Calendar did not return a calendar ID.");
      calendarId = created.id;
      cursor = null;
      db.transaction(tx => {
        const previous = tx.select().from(googleEventLinks).where(eq(googleEventLinks.userId, id)).all();
        tx.delete(googleEventLinks).where(eq(googleEventLinks.userId, id)).run();
        // A missing calendar does not turn Google-origin personal copies into Poli publications.
        for (const link of previous) {
          if (link.uid.startsWith("personal-") && (link.origin === "google" || (!link.origin && link.remote))) {
            tx.insert(googleEventLinks).values({ userId: id, uid: link.uid, base: link.base,
              googleId: randomUUID().replaceAll("-", ""), origin: "google" }).run();
          }
        }
        tx.delete(googleExceptions).where(eq(googleExceptions.userId, id)).run();
        tx.update(googleSyncState).set({ cursor: null }).where(owns).run();
        tx.update(users).set({ googleCalendarId: calendarId }).where(eq(users.id, id)).run();
      });
    }
    const basePath = "/calendars/" + encodeURIComponent(calendarId) + "/events";
    const pathFor = (googleId: string) => basePath + "/" + encodeURIComponent(googleId);
    const finish = (events: number): Result => {
      db.transaction(tx => {
        guard();
        tx.update(users).set({ googleSyncedAt: new Date().toISOString() }).where(eq(users.id, id)).run();
        tx.update(googleSyncState).set({ failures: 0, nextAttempt: Date.now() + INTERVAL }).where(owns).run();
      });
      return { events, calendarId };
    };
    // A 412 means the event changed after the download. Fetch that change and perform
    // the three-way comparison again before retrying any conditional write.
    let count = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      const events = new Map<string, GoogleEvent>();
      let pageToken: string | undefined;
      let next: string | undefined;
      try {
        do {
          const q = new URLSearchParams({ maxResults: "250", singleEvents: "false", showDeleted: "true" });
          if (cursor) q.set("syncToken", cursor);
          if (pageToken) q.set("pageToken", pageToken);
          const page = await api<EventPage>("GET", basePath + "?" + q);
          for (const event of page.items ?? []) events.set(event.id, event);
          pageToken = page.nextPageToken;
          next = page.nextSyncToken;
        } while (pageToken);
      } catch (e) {
        if (cursor && e instanceof GoogleError && e.status === 410) { cursor = null; attempt--; continue; }
        throw e;
      }
      if (!next) throw new Error("Google Calendar did not return a synchronization token.");
      const active = account()!;
      if (state.mode === "one_way") {
        try { return finish(await publishCalendar(active, locale, [...events.values()], basePath, api)); }
        catch (e) {
          if (e instanceof GoogleError && !e.known && (e.status === 409 || e.status === 412 || absent(e))) continue;
          throw e;
        }
      }
      db.transaction(tx => {
        guard();
        acceptChanges(active, locale, [...events.values()], !cursor);
        tx.update(googleSyncState).set({ cursor: next }).where(owns).run();
      });
      cursor = next;
      const links = db.select().from(googleEventLinks).where(eq(googleEventLinks.userId, id)).all();
      const { fields: local, items } = sourceFields(active, locale, links);
      const linked = new Set(links.map(l => l.uid));
      for (const [uid, fields] of local) {
        if (linked.has(uid)) continue;
        // Allocate before POST. A lost response can be recovered using the same Google ID.
        links.push(db.insert(googleEventLinks).values({ userId: id, uid, googleId: randomUUID().replaceAll("-", ""), origin: "poli", base: fields }).returning().get());
      }
      let raced = false;
      for (const link of links) {
        const where = linkKey(id, link.uid);
        const path = pathFor(link.googleId);
        const fields = local.get(link.uid);
        try {
          if (!fields) {
            // A class the student deleted stays deleted while no date of it is left to publish.
            if (link.remote?.status === "cancelled" && (link.uid.startsWith("personal-") || isClassUid(link.uid))) continue;
            if (link.remote?.status !== "cancelled") {
              // Even a pending POST might have reached Google before the previous process exited.
              try { await api("DELETE", path, undefined, link.remote?.etag ?? "*"); }
              catch (e) { if (!absent(e)) throw e; guard(); }
            }
            if (link.uid.startsWith("personal-")) {
              db.update(googleEventLinks).set({ remote: { id: link.googleId, status: "cancelled" }, pending: null }).where(where).run();
            } else db.transaction(() => forgetLink(id, link));
          } else if (!link.remote) {
            db.update(googleEventLinks).set({ pending: fields }).where(where).run();
            const event = await api<GoogleEvent>("POST", basePath, {
              id: link.googleId, ...googleBody(fields), extendedProperties: { private: { uptOrar: link.uid } },
            });
            db.update(googleEventLinks).set({ base: fields, pending: null, remote: snapshot(event) }).where(where).run();
            count++;
          } else if (link.remote.status !== "cancelled") {
            const changed: Partial<CalendarFields> = {};
            const overrides = { ...link.overrides };
            for (const key of fieldNames) {
              // When only the weeks left out of a series changed, the student's own time for it stays.
              if (key === "timing" && overrides.timing && sameSeries(fields.timing, link.base.timing)) {
                const wanted = withoutWeeks(overrides.timing, leftOutWeeks(items.get(link.uid)));
                if (!sameExclusions(wanted, link.remote)) changed.timing = wanted;
                continue;
              }
              if (equalField(key, fields, link.base)) continue;
              Object.assign(changed, { [key]: fields[key] });
              delete overrides[key];
            }
            if (!Object.keys(changed).length) {
              if (!equalField("timing", fields, link.base)) db.update(googleEventLinks).set({ base: { ...link.base, timing: fields.timing } }).where(where).run();
              continue;
            }
            db.update(googleEventLinks).set({ pending: changed }).where(where).run();
            const event = await api<GoogleEvent>("PATCH", path, googleBody(changed, true), link.remote.etag);
            db.update(googleEventLinks).set({ base: fields, pending: null, remote: snapshot(event), overrides }).where(where).run();
            count++;
          }
        } catch (e) {
          if (!(e instanceof GoogleError) || !([409, 412].includes(e.status ?? 0) || absent(e))) throw e;
          let latest: GoogleEvent;
          try { latest = await api<GoogleEvent>("GET", path); }
          catch (readError) {
            if (!absent(readError)) throw readError;
            guard();
            latest = { id: link.googleId, status: "cancelled" };
          }
          if (!link.remote && latest.status !== "cancelled" && latest.extendedProperties?.private?.uptOrar !== link.uid) throw e;
          db.transaction(() => acceptChanges(account()!, locale, [latest], false));
          raced = true;
          break;
        }
      }
      if (raced) continue;
      return finish(count + await syncReplacedInstances(id, links, items, pathFor, api));
    }
    throw new GoogleError(t.tryAgain, 409, true);
  } catch (e) {
    const failures = state.failures + 1;
    db.update(googleSyncState).set({ failures, nextAttempt: Date.now() + Math.min(900_000, INTERVAL * 2 ** Math.min(failures - 1, 4)) }).where(owns).run();
    throw e;
  } finally {
    db.update(googleSyncState).set({ lease: null, leaseUntil: 0 }).where(and(key, inArray(googleSyncState.lease, [lease, "stopping:" + lease]))).run();
  }
}

export function googleSyncMode(userId: string): GoogleSyncMode {
  return getDb().select({ mode: googleSyncState.mode }).from(googleSyncState).where(eq(googleSyncState.userId, userId)).get()?.mode ?? "one_way";
}

export function setGoogleSyncMode(userId: string, mode: GoogleSyncMode) {
  const changed = getDb().transaction(tx => {
    const key = eq(googleSyncState.userId, userId);
    const state = tx.select().from(googleSyncState).where(key).get();
    if (!state) {
      tx.insert(googleSyncState).values({ userId, mode }).run();
    } else if (state.mode !== mode) {
      // Fence the active request but retain its lease until it finishes. The new direction
      // always starts from a complete listing, including Google-only changes made while paused.
      const lease = state.lease && !state.lease.startsWith("stopping:") ? "stopping:" + state.lease : state.lease;
      tx.update(googleSyncState).set({ mode, cursor: null, lease, nextAttempt: 0, failures: 0 }).where(key).run();
    }
    return state?.mode !== mode;
  });
  const active = running.get(userId);
  if (active && changed) active.superseded = true;
}

const running = new Map<string, { mode: GoogleSyncMode; superseded: boolean; promise: Promise<Result> }>();
export function syncToGoogle(user: Pick<User, "id">, locale?: Locale): Promise<Result> {
  const existing = running.get(user.id);
  const mode = googleSyncMode(user.id);
  if (existing) return !existing.superseded && existing.mode === mode ? existing.promise : existing.promise.catch(() => {}).then(() => syncToGoogle(user, locale));
  const promise = syncAccount(user.id, locale).finally(() => {
    if (running.get(user.id)?.promise === promise) running.delete(user.id);
  });
  running.set(user.id, { mode, superseded: false, promise });
  return promise;
}

export function googleSyncDelayed(userId: string) {
  const state = getDb().select({ failures: googleSyncState.failures }).from(googleSyncState).where(eq(googleSyncState.userId, userId)).get();
  return Boolean(state?.failures);
}

export function connectGoogle(userId: string, refreshToken: string) {
  running.delete(userId);
  getDb().transaction(tx => {
    tx.update(users).set({ googleRefreshToken: refreshToken }).where(eq(users.id, userId)).run();
    tx.update(googleSyncState).set({ lease: null, leaseUntil: 0, nextAttempt: 0, failures: 0 }).where(eq(googleSyncState.userId, userId)).run();
  });
}

export function disconnectGoogle(userId: string) {
  running.delete(userId);
  getDb().transaction(tx => {
    // Keep the calendar ID and links so reconnecting to the same account resumes in place.
    tx.update(users).set({ googleRefreshToken: null, googleSyncedAt: null }).where(eq(users.id, userId)).run();
    tx.update(googleSyncState).set({ lease: null, leaseUntil: 0, nextAttempt: 0 }).where(eq(googleSyncState.userId, userId)).run();
  });
}
