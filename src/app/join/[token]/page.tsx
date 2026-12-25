import { randomBytes } from "node:crypto";
import type { Metadata } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { cache } from "react";
import { Brand } from "@/components/Brand";
import { GroupEventSummary, RsvpButtons } from "@/components/GroupEventSummary";
import { InvitationForm } from "@/components/InvitationForm";
import { InvitationRefresh } from "@/components/InvitationRefresh";
import { LanguageSwitch } from "@/components/LanguageSwitch";
import { ShareInvitation } from "@/components/ShareInvitation";
import { getT } from "@/i18n/server";
import { getUser } from "@/lib/auth";
import { eventIsOver, publicEvent } from "@/lib/group-events";
import { publicRsvp } from "./actions";
import { GUEST_COOKIE } from "./guest-cookie";

const loadInvitation = cache(async (token: string) => {
  const user = await getUser();
  const guestKey = (await cookies()).get(GUEST_COOKIE)?.value;
  return { user, guestKey, event: publicEvent(token, user?.id, guestKey) };
});

export async function generateMetadata({ params }: Pick<PageProps<"/join/[token]">, "params">): Promise<Metadata> {
  const t = await getT();
  const { event } = await loadInvitation((await params).token);
  // Keep invitation tokens out of referrers while allowing a same-origin form POST before hydration.
  return { title: event ? t.contacts.guest.title : t.landing.notFound.title, robots: { index: false, follow: false }, referrer: "strict-origin" };
}

export default async function GuestPage({ params }: PageProps<"/join/[token]">) {
  const { token } = await params;
  const { user, guestKey, event } = await loadInvitation(token);
  if (!event) notFound();
  const messages = await getT();
  const t = messages.contacts.guest;
  const errors = messages.contacts.errors;
  const over = eventIsOver(event);
  const professor = user?.role === "professor";
  // Bind one fresh key to this form so a retried first submission keeps the same seat.
  const firstGuestKey = !user && !guestKey ? randomBytes(32).toString("base64url") : "";
  return (
    <main className="mx-auto w-full max-w-xl space-y-4 px-4 py-8 sm:py-14">
      <div className="flex items-center justify-between gap-3">
        <Brand />
        <LanguageSwitch />
      </div>
      <article className="card space-y-5 p-5 sm:p-7">
        <GroupEventSummary event={event} />
        <InvitationRefresh deadline={event.status === "pending" ? event.deadline : undefined} />
        {over && <p className="rounded-xl bg-slate-50 px-3 py-2 text-sm text-slate-700">{errors.over}</p>}
        {professor && <p className="rounded-xl bg-slate-50 px-3 py-2 text-sm text-slate-700">{errors.professorAccount}</p>}
        {!professor && event.status !== "expired" && !over && <>
          <InvitationForm action={publicRsvp.bind(null, token, firstGuestKey)} className="flex flex-wrap items-center gap-3">
            {!user && event.response === null && <label className="w-full">
              <span className="label">{t.yourName}</span><input name="name" className="field" autoComplete="name" maxLength={100} required />
            </label>}
            <RsvpButtons response={event.response} />
            {user && !event.accountParticipant && event.response === "accepted" &&
              <button className="btn-primary" name="response" value="accepted">{t.addToAccount}</button>}
          </InvitationForm>
          {!user && <p className="text-sm text-slate-600">
            {event.response ? t.savedInBrowser : t.joinAsGuest}{" "}
            <Link className="font-medium text-brand-700 underline" href={`/login?invite=${token}`}>{t.signIn}</Link>
          </p>}
          {!user && guestKey && event.response && <ShareInvitation path={`/join/${token}/manage/${guestKey}`} personal />}
        </>}
        {!professor && user && event.accountParticipant && <Link className="btn-secondary" href={`/contacts/events/${event.id}`}>{t.viewInContacts}</Link>}
      </article>
    </main>
  );
}
