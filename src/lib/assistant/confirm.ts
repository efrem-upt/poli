import "server-only";
import { getSetting, setSetting } from "../settings";
import type { ToolContext } from "./toolkit";

/**
 * Sharing, sending, deleting and replacing wait for the student's own yes. The tool that would
 * do it records the exact effect, the reply shows it in the server's words, and it runs only
 * when the very next message is a yes and the same effect is asked for again. Nothing the model
 * sends can stand in for that message.
 */

/** The words of a yes may repeat the action: "send it" answers a request to send, never one to delete. */
const VERBS = {
  send: "send|invite|email|e mail|trimite|invita",
  create: "create|add|send|book|invite|creeaza|adauga|trimite|invita",
  accept: "accept|accepta",
  remove: "delete|remove|clear|sterge|elimina|scoate",
  cancel: "delete|remove|withdraw|sterge|retrage",
  save: "save|add|salveaza|adauga",
  change: "switch|change|replace|renew|schimba|inlocuieste|treci",
  sync: "sync|publish|sincronizeaza|publica",
  disconnect: "disconnect|deconecteaza",
  restore: "restore|undo|restabileste|restaureaza",
} as const;

/** Alone these could as well mean "never mind", so they count only after a yes: "yes, cancel it". */
const AFTER_YES: Partial<Record<keyof typeof VERBS, string>> = { cancel: "cancel|anuleaza", restore: "anuleaza" };

export type ConfirmVerb = keyof typeof VERBS;

export interface PendingConfirmation {
  tool: string;
  verb: ConfirmVerb;
  /** Tool, resolved target and parameters: a yes covers this and nothing else. */
  effect: string;
  /** What the call was given, so that the model can repeat it. */
  args: Record<string, unknown>;
  /** What the student is shown, in their language. */
  question: string;
}

// Without diacritics or punctuation, as `isYes` reads a message.
const YES = "yes|y|yeah|yea|yep|yup|sure|sure thing|ok|okay|confirm|confirm it|confirmed|i confirm|go ahead|do it|go for it|absolutely|of course|sounds good|looks good|da|desigur|sigur|confirma|confirma o|confirmat|de acord|bine|fa o|fa asta|da i drumul";
const MORE = "please|pls|thanks|thank you|then|now|perfect|do that|please do|i am sure|i m sure|that s right|you can|te rog|va rog|mersi|multumesc|acum|atunci|poti|to (?:my |the )?calendar|in calendar";
const OBJECT = "it|them|him|her|this|that|all|everything|the request|the event|the events|the blocks|the plan|the contact|the link|l|o|le|il|cererea|evenimentul|evenimentele|blocurile|planul|contactul|linkul|tot|toate";

/**
 * Whether the whole message says yes, in English or Romanian, with or without diacritics. Anything
 * more than that ("yes, but at 5", "da, mâine", a question) is not: the student is asked again.
 */
export function isYes(message: string, verb?: ConfirmVerb): boolean {
  if (message.length > 100 || message.includes("?")) return false;
  const said = message.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  // "Ok, thanks" closes a conversation as often as it agrees to anything.
  if (/^(?:ok|okay|bine) (?:thanks|thank you|mersi|multumesc)\b/.test(said)) return false;
  const action = verb ? [`(?:${VERBS[verb]})(?: (?:${OBJECT}))*`] : [];
  const after = verb && AFTER_YES[verb];
  const first = [...(after ? [`(?:yes|da) (?:${after})(?: (?:${OBJECT}))*`] : []), YES, ...action].join("|");
  const next = [YES, MORE, ...action].join("|");
  return new RegExp(`^(?:(?:hai|oh|ah|well|pai|please|pls|te rog|va rog) )*(?:${first})(?: (?:${next}))*$`).test(said);
}

const HELD_NOTE =
  "Nothing was done. The student is shown this question under your reply, with Yes and No buttons: ask in one short sentence without repeating the details, and do not call show_choices. Only when their next message says yes, call this tool again with the same details and confirmed: true.";

/**
 * Lets an action run when the student has just said yes to exactly it. Otherwise records it for
 * their next message and returns what to tell the model, and the caller does nothing.
 */
export function needsYes(
  ctx: ToolContext,
  action: { tool: string; verb: ConfirmVerb; target: unknown; input: Record<string, unknown>; question: string },
): Record<string, unknown> | undefined {
  const { tool, verb, input, question } = action;
  const effect = JSON.stringify([tool, action.target]);
  if (ctx.approved === effect) {
    ctx.approved = undefined;
    ctx.ran = effect;
    return undefined;
  }
  // The first call may have failed: its own result says how it went.
  if (ctx.ran === effect) return { error: "The student's yes was already used for this: go by that call's result and do not call it again." };
  const args = Object.fromEntries(Object.entries(input).filter(([key]) => key !== "confirmed"));
  // One reply asks for one yes: the question shown is the only thing it can answer.
  const replaced = ctx.pending && ctx.pending.effect !== effect ? ctx.pending.question : undefined;
  const preview = ctx.preview;
  ctx.preview = undefined;
  ctx.pending = { tool, verb, effect, args, question };
  return {
    needs_confirmation: question,
    note: HELD_NOTE,
    ...(replaced ? { no_longer_waiting: `Only one action can wait for a yes per reply. Not done and no longer asked: ${replaced}` } : {}),
    ...(preview ? { not_saved_earlier_preview: `The preview of ${preview.title} is no longer shown and was not saved. Say so, and offer it again afterwards.` } : {}),
  };
}

/** How long a question stays answerable. */
const MAX_AGE_MS = 15 * 60_000;
const key = (userId: string) => `assistant.confirm.${userId}`;

/** Remembers what the saved reply `replyId` asked. */
export function savePending(userId: string, replyId: number, pending: PendingConfirmation) {
  setSetting(key(userId), JSON.stringify({ replyId, at: Date.now(), pending }));
}

/**
 * What the reply right before the student's new message asked, while it is still fresh. Taking it
 * forgets it: only this one message can answer, and only once.
 */
export function takePending(userId: string, previous: { id: number; role: string } | undefined): PendingConfirmation | undefined {
  const stored = getSetting(key(userId));
  if (!stored) return undefined;
  setSetting(key(userId), null);
  const { replyId, at, pending } = JSON.parse(stored) as { replyId: number; at: number; pending: PendingConfirmation };
  return previous?.role === "assistant" && previous.id === replyId && Date.now() - at <= MAX_AGE_MS ? pending : undefined;
}
