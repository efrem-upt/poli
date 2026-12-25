import "server-only";

export const GUEST_COOKIE = "upt_guest";

export function guestCookie(token: string, key: string) {
  return {
    name: GUEST_COOKIE, value: key, path: `/join/${token}`, httpOnly: true,
    sameSite: "lax" as const, secure: process.env.NODE_ENV === "production", maxAge: 365 * 86400,
  };
}

export const eventGuestCookieName = (eventId: string) => `${GUEST_COOKIE}_${eventId}`;

/**
 * The same key, readable outside the join link: an invited person who joined as a guest and
 * then answers in Contacts, in this browser, keeps one seat.
 */
export function eventGuestCookie(eventId: string, key: string) {
  return { ...guestCookie("", key), name: eventGuestCookieName(eventId), path: "/" };
}
