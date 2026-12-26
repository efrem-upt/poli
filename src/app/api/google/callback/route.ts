import { eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { getLocale } from "@/i18n/server";
import { getUser } from "@/lib/auth";
import { appUrl, connectGoogle, exchangeCode, GoogleError, syncToGoogle } from "@/lib/google";

/** Google redirects here after consent; store the grant and run the first sync. */
export async function GET(request: Request) {
  const base = appUrl(request);
  const back = (result: string) => NextResponse.redirect(`${base}/timetable-settings?google=${result}#export`);
  const user = await getUser();
  if (!user) return NextResponse.redirect(`${base}/login`);

  const url = new URL(request.url);
  const jar = await cookies();
  const expected = jar.get("upt_google_state")?.value;
  jar.delete("upt_google_state");
  // The state cookie ties the callback to the browser that started the flow.
  if (!expected || url.searchParams.get("state") !== expected) return back("failed");
  const code = url.searchParams.get("code");
  if (!code) return back(url.searchParams.get("error") === "access_denied" ? "denied" : "failed");

  try {
    const grant = await exchangeCode(code, request);
    // A password reset while Google was answering signed this browser out: connect nothing.
    const now = getDb().select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, user.id)).get();
    if (now?.passwordHash !== user.passwordHash) return back("failed");
    connectGoogle(user.id, grant);
  } catch (err) {
    console.error("Google Calendar connect failed", err);
    return back("failed");
  }
  try {
    await syncToGoogle(user, user.locale ?? (await getLocale()));
  } catch (err) {
    console.error("Google Calendar first sync failed", err);
    // A revoked grant has already disconnected the account. After anything else it stays
    // connected, and the settings page says that the sync failed and will be tried again.
    if (err instanceof GoogleError && err.status === 401) return back("failed");
  }
  return back("synced");
}
