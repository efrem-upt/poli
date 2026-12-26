import Anthropic from "@anthropic-ai/sdk";
import { ApiError as GeminiApiError } from "@google/genai";
import { and, desc, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { chatMessages } from "@/db/schema";
import { checklistIds } from "@/lib/guide-checklist";
import { getUser } from "@/lib/auth";
import { getLocale, getT } from "@/i18n/server";
import type { Messages } from "@/i18n/messages";
import { assistant } from "@/i18n/messages/assistant";
import { parseChoices, parseLinks, parsePreview, publicPreview } from "@/lib/assistant/choices";
import { eventEditorTime, optionIndex } from "@/lib/assistant/selection";
import { askClaude, ClaudeNoAnswer, claudeConfigured, forgetSession } from "@/lib/assistant/claude";
import { askGemini, geminiConfigured } from "@/lib/assistant/gemini";
import { askLocal } from "@/lib/assistant/local";
import { acceptPreview } from "@/lib/assistant/accept";
import { isYes, savePending, takePending } from "@/lib/assistant/confirm";
import { latestMessage, reviewTime } from "@/lib/assistant/preview";
import type { AssistantChunk } from "@/lib/assistant/prompt";
import { parseReplyCard } from "@/lib/assistant/reply-card";
import type { ToolContext } from "@/lib/assistant/tools";
import { doneSoFar } from "@/lib/assistant/toolkit";
import { beginTurn, discardRunningTurn, endTurn, runningTurn, turnDiscarded } from "@/lib/assistant/turns";

type Engine = "gemini" | "claude" | "basic";

/** Gemini when its key is set, else Claude when configured, else the built-in keyword assistant. */
function activeEngine(): Engine {
  return geminiConfigured() ? "gemini" : claudeConfigured() ? "claude" : "basic";
}

function completedReply(text: string, details: Record<string, unknown>) {
  const lines = [{ type: "text", text }, { type: "done", engine: activeEngine(), ...details }];
  return new Response(lines.map((line) => JSON.stringify(line) + "\n").join(""), { headers: {
    "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store",
  } });
}

/** A short explanation of why the AI engine failed, shown above the built-in assistant's answer. */
function failureNotice(engine: Engine, err: unknown, t: Messages["assistant"]["api"]): string {
  if (engine === "gemini") {
    if (err instanceof GeminiApiError) {
      if (err.status === 400 && /api key/i.test(err.message)) return t.geminiKey;
      if (err.status === 401 || err.status === 403) return t.geminiKey;
      if (err.status === 429) return t.geminiQuota;
      if (err.status === 404) return t.geminiModel;
      return t.geminiError(err.status);
    }
    return t.geminiUnreachable;
  }
  if (err instanceof ClaudeNoAnswer) return t.claudeNoAnswer;
  if (err instanceof Anthropic.AuthenticationError) return t.claudeKey;
  if (err instanceof Anthropic.RateLimitError) return t.claudeLimit;
  if (err instanceof Anthropic.APIError) return t.claudeError(String(err.status ?? "network"));
  return t.claudeUnreachable;
}

/**
 * Chat endpoint. Streams newline-delimited JSON:
 *   {"type":"tool","name":…}  the assistant is looking something up
 *   {"type":"text","text":…}  a piece of the reply
 *   {"type":"done","engine":"gemini"|"claude"|"basic","changed":bool,"choices"?:[…],"links"?:[…],
 *    "card"?:{…},"open"?:"/path","locale"?:"ro"|"en","notice"?:…}
 * `choices` are tappable options (time slots, "Yes, add it") to show under the reply, `links`
 * buttons that open a page of the app. `open` asks the browser to go to a page and `locale`
 * to switch the interface language, when the student asked the assistant for that.
 */
export async function POST(request: Request) {
  const tr = (await getT()).assistant;
  const t = tr.api;
  const user = await getUser();
  if (!user) return Response.json({ error: t.notSignedIn }, { status: 401 });
  // Poli is a student feature, here and in the routes below this folder.
  if (user.role === "professor") return Response.json({ error: t.studentsOnly }, { status: 403 });

  const body = (await request.json().catch(() => null)) as {
    message?: unknown;
    spoken?: unknown;
    choiceMessageId?: unknown;
    checklist?: unknown;
    location?: { lat?: unknown; lng?: unknown };
  } | null;
  const message = typeof body?.message === "string" ? body.message.trim().slice(0, 2000) : "";
  if (!message) return Response.json({ error: t.emptyMessage }, { status: 400 });
  const spoken = body?.spoken === true;
  const lat = Number(body?.location?.lat);
  const lng = Number(body?.location?.lng);
  const locale = await getLocale();
  const ctx: ToolContext = {
    user,
    origin: new URL(request.url).origin,
    checklist: Array.isArray(body?.checklist) ? checklistIds(body.checklist) : undefined,
    location: Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null,
    changed: false,
    locale,
  };

  const db = getDb();
  const last = latestMessage(user.id);
  const index = body?.choiceMessageId === undefined ? optionIndex(message) : undefined;
  let pickedEvent: string | undefined;
  if (index !== undefined) {
    if (last?.role === "assistant") {
      ctx.pickedReply = parseChoices(last.choices)?.[index]?.reply;
      const card = parseReplyCard(last.card);
      const row = card?.type === "move" ? card.events[index] : undefined;
      if (card?.type === "move" && row) {
        const time = eventEditorTime(row, card.proposed);
        if (row.move.scope !== "choose" && time.end > time.start && (time.date !== row.date || time.start !== row.start || time.end !== row.end)) {
          const result = reviewTime(user, { ...time, id: last.id, occurrence: row.move.occurrence }, locale, message);
          if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
          return completedReply(result.reply, { changed: false, preview: result.preview, messageId: result.id });
        }
        ctx.card = { ...card, events: [row], count: 1 };
        pickedEvent = tr.preview.pickTime(row.title, row.start);
      }
    }
  }
  if (body?.choiceMessageId !== undefined) {
    if (last?.role !== "assistant" || last.id !== body.choiceMessageId || !parseChoices(last.choices)?.some((c) => c.reply === message)) {
      return Response.json({ error: t.staleChoice }, { status: 409 });
    }
  }
  // A short spoken or typed confirmation accepts the same stored proposal as its button.
  if (/^(?:yes|accept|confirm|save it|yes,? (?:please|move it|save it)|da|acceptă|confirmă|da,? (?:te rog|mută-l|salvează))[.!\s]*$/iu.test(message)) {
    if (last?.role === "assistant" && parsePreview(last.preview)?.status === "pending") {
      const saved = acceptPreview(user, last.id, ctx.locale, message);
      if (!saved.ok) return Response.json({ error: saved.error }, { status: saved.status });
      return completedReply(saved.reply, { changed: true, acceptedId: last.id });
    }
  }
  // The answer to the previous question is still being written (the page was reloaded, or this
  // is a second tab). A second turn on top of it would answer the first question twice.
  const answering = runningTurn(user.id);
  if (answering !== null) return Response.json({ error: t.stillAnswering, answering }, { status: 409 });
  const turn = db.insert(chatMessages).values({ userId: user.id, role: "user", content: message }).returning({ id: chatMessages.id }).get();
  beginTurn(user.id, turn.id);
  // Only this message can answer what the reply above asked to do (see confirm.ts). The yes is read
  // from the student's own words, or from the button a "the first one" points to.
  ctx.awaiting = takePending(user.id, last);
  if (ctx.awaiting && isYes(ctx.pickedReply ?? message, ctx.awaiting.verb)) ctx.approved = ctx.awaiting.effect;
  ctx.confirmPreview = (proposal) => {
    if (last?.role !== "assistant" || !last.preview) return;
    const saved = acceptPreview(user, last.id, locale, message, { userMessageId: turn.id, proposal });
    if (saved.ok) { ctx.acceptedId = last.id; return saved.reply; }
  };

  const encoder = new TextEncoder();
  // The student may reload or close the page while Poli is answering. The turn is already
  // under way (and paid for, and its tools may have acted), so it is finished and saved
  // whoever is still listening: the answer is in the conversation when they come back.
  let listening = true;
  const answer = async (controller: ReadableStreamDefaultController) => {
      const send = (obj: unknown) => {
        if (!listening) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
        } catch {
          listening = false;
        }
      };
      let reply = "";
      let engine: Engine = "basic";
      let notice: string | undefined;

      const ai = activeEngine();
      if (pickedEvent) {
        reply = pickedEvent;
        engine = ai;
        send({ type: "text", text: reply });
      } else if (ai !== "basic") {
        try {
          const chunks: AsyncGenerator<AssistantChunk> = ai === "gemini" ? askGemini(user, message, ctx, spoken) : askClaude(user, message, ctx, spoken);
          for await (const chunk of chunks) {
            if (chunk.type === "text") reply += (reply ? "\n\n" : "") + chunk.text;
            send(chunk);
          }
          engine = ai;
        } catch (err) {
          ctx.card = undefined;
          ctx.choices = undefined;
          ctx.preview = undefined;
          ctx.pending = undefined;
          // Claude: start a fresh session next time; a stale one is the usual cause.
          if (ai === "claude") forgetSession(user);
          console.error(`Assistant: ${ai} request failed`, err);
          notice = failureNotice(ai, err, t);
          // Tools may already have acted. The built-in assistant knows nothing of that and would
          // answer as if nothing had happened, so say it instead.
          const done = doneSoFar(ctx);
          if (done) {
            reply += (reply ? "\n\n" : "") + done;
            send({ type: "text", text: done });
          }
        }
      }
      if (engine === "basic" && !reply) {
        reply = askLocal(ctx.pickedReply ?? message, ctx);
        if (ctx.card) ctx.card.textIsTranscript = true;
        send({ type: "text", text: reply });
      }
      // Whatever the model wrote, the student is shown in the server's words exactly what a yes would
      // do. The built-in assistant asks its own question with its own buttons.
      if (ctx.pending && engine !== "basic") {
        const confirm = assistant[ctx.locale ?? "en"].confirm;
        const asked = `${ctx.pending.question} ${confirm.how}`;
        reply += (reply ? "\n\n" : "") + asked;
        send({ type: "text", text: asked });
        ctx.choices = [{ label: confirm.yes, reply: confirm.yes }, { label: confirm.no, reply: confirm.no }];
      }
      // Choices and previews only make sense next to the reply that offered them.
      const preview = reply ? ctx.preview : undefined;
      const choices = reply && !preview ? ctx.choices : undefined;
      const links = engine !== "basic" && reply && ctx.links?.length ? ctx.links : undefined;
      const card = reply && !preview && !choices && !ctx.changed ? ctx.card : undefined;

      // Cleared meanwhile: an answer with no question above it is not put back into the conversation.
      const saved = reply && !turnDiscarded(turn.id)
        ? db
            .insert(chatMessages)
            .values({
              userId: user.id,
              role: "assistant",
              content: reply,
              choices: choices ? JSON.stringify(choices) : null,
              preview: preview ? JSON.stringify(preview) : null,
              links: links ? JSON.stringify(links) : null,
              card: card ? JSON.stringify(card) : null,
            })
            .returning({ id: chatMessages.id })
            .get()
        : undefined;
      if (saved && ctx.pending) savePending(user.id, saved.id, ctx.pending);
      send({
        type: "done",
        engine,
        changed: ctx.changed,
        acceptedId: ctx.acceptedId,
        messageId: saved?.id,
        choices,
        preview: publicPreview(preview),
        links,
        card,
        open: reply ? ctx.open : undefined,
        locale: ctx.setLocale,
        checklistEdits: ctx.checklistEdits,
        notice,
      });
      if (listening) {
        try {
          controller.close();
        } catch {
          // The browser went away between the last line and the end of the stream.
        }
      }
  };
  const stream = new ReadableStream({
    cancel() {
      listening = false;
    },
    async start(controller) {
      try {
        await answer(controller);
      } finally {
        endTurn(user.id, turn.id);
      }
    },
  });
  return new Response(stream, {
    headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" },
  });
}

/** Recent conversation, oldest first. */
export async function GET() {
  const user = await getUser();
  if (!user) return Response.json({ error: (await getT()).assistant.api.notSignedIn }, { status: 401 });
  if (user.role === "professor") return Response.json({ error: (await getT()).assistant.api.studentsOnly }, { status: 403 });
  const rows = getDb()
    .select({ id: chatMessages.id, role: chatMessages.role, content: chatMessages.content, choices: chatMessages.choices, preview: chatMessages.preview, links: chatMessages.links, card: chatMessages.card })
    .from(chatMessages)
    .where(eq(chatMessages.userId, user.id))
    .orderBy(desc(chatMessages.id))
    .limit(30)
    .all()
    .reverse()
    .map((m) => ({ ...m, choices: parseChoices(m.choices), preview: publicPreview(parsePreview(m.preview)), links: parseLinks(m.links), card: parseReplyCard(m.card) }));
  // `answering`: the question whose answer is still being written, for a page that was reloaded meanwhile.
  return Response.json({ messages: rows, engine: activeEngine(), answering: runningTurn(user.id) });
}

export async function DELETE() {
  const user = await getUser();
  if (!user) return Response.json({ error: (await getT()).assistant.api.notSignedIn }, { status: 401 });
  if (user.role === "professor") return Response.json({ error: (await getT()).assistant.api.studentsOnly }, { status: 403 });
  discardRunningTurn(user.id);
  getDb().delete(chatMessages).where(and(eq(chatMessages.userId, user.id))).run();
  forgetSession(user);
  return Response.json({ ok: true });
}
