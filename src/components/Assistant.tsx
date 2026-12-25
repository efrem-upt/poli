"use client";

import Link from "next/link";
import { Check, ChevronRight } from "lucide-react";
import { readChecklist, updateChecklist } from "@/lib/guide-checklist";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { setLocaleAction } from "@/app/actions/locale";
import { useLocale, useT } from "@/i18n/client";
import { DATE_LOCALE, isLocale } from "@/i18n/config";
import type { AssistantChoice, AssistantLink, DayPreview } from "@/lib/assistant/choices";
import type { ReplyCard } from "@/lib/assistant/reply-card";
import { optionIndex } from "@/lib/assistant/selection";
import { PreviewActions, type TimeEdit } from "./AssistantTimeEditor";
import { AssistantReplyCard } from "./AssistantReplyCard";
import { SCHEDULE_CHANGED } from "./Calendar";
import { DayPreviewCard } from "./DayPreview";
import { useLocation } from "./LocationProvider";
import { ASK_ASSISTANT, Mascot } from "./Mascot";
import { recorderSupported, startRecording, type Recording } from "./voiceRecorder";

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  pending?: boolean;
  /** Tappable options offered with this reply. */
  choices?: AssistantChoice[];
  /** A proposed calendar change to accept. */
  preview?: DayPreview;
  /** Buttons that open a page of the app. */
  links?: AssistantLink[];
  card?: ReplyCard;
  /** The stored message's id, which accepting a preview refers to. */
  dbId?: number;
}

type VoiceLang = "ro-RO" | "en-GB";

/* The Web Speech API is not in TypeScript's DOM library; this is the part used here. */
interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

function recognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as Record<string, unknown>;
  return (w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null) as (new () => SpeechRecognitionLike) | null;
}

/** The date badge of a slot card: day of month and short month name. */
function DateBadge({ date, locale }: { date: string; locale: string }) {
  const d = new Date(`${date}T12:00:00Z`);
  const month = new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" }).format(d).replace(".", "");
  return (
    <span className="flex h-10 w-10 shrink-0 flex-col items-center justify-center rounded-lg bg-brand-600 text-white" aria-hidden>
      <span className="text-[10px] font-medium uppercase leading-none opacity-80">{month}</span>
      <span className="text-base font-semibold leading-tight">{d.getUTCDate()}</span>
    </span>
  );
}

function Choices({ choices, locale, label, onPick }: { choices: AssistantChoice[]; locale: string; label: string; onPick: (c: AssistantChoice) => void }) {
  return (
    <div className="flex flex-wrap gap-1.5 pl-8" role="group" aria-label={label}>
      {choices.map((choice, i) => (
        <button key={i} type="button" onClick={() => onPick(choice)}
          className={`flex min-h-10 items-center gap-2 border text-left focus-visible:outline-2 focus-visible:outline-brand-500 ${choice.date
            ? "w-full rounded-xl border-brand-200 bg-white px-2.5 py-2 shadow-sm hover:bg-brand-50"
            : "rounded-full border-brand-200 bg-brand-50 px-3 py-1 text-xs font-semibold text-brand-800 hover:border-brand-500"}`}>
          {choice.date && <DateBadge date={choice.date} locale={locale} />}
          <span className="min-w-0 flex-1 break-words">
            <span className={choice.date ? "block text-sm font-semibold text-slate-900" : ""}>{choice.label}</span>
            {choice.date && choice.start && !choice.label.includes(choice.start) && <span className="block text-xs tabular-nums text-slate-600">
              {choice.start}{choice.end && `–${choice.end}`}
            </span>}
          </span>
          <ChevronRight size={14} aria-hidden className="shrink-0 text-brand-600" />
        </button>
      ))}
    </div>
  );
}

/** Text prepared for speech: no URLs or markdown punctuation. */
function speakable(text: string): string {
  return text.replace(/https?:\/\/\S+/g, "").replace(/[*_#`>]/g, "").replace(/\s+/g, " ").trim();
}

const RO_WORDS = new Set(["si", "la", "de", "ai", "este", "esti", "cu", "pentru", "sau", "nu", "un", "o", "maine", "azi", "ora", "ce", "care", "pe", "din", "sunt", "poti", "vrei", "ai", "am", "intre", "dupa"]);
const EN_WORDS = new Set(["the", "you", "and", "is", "at", "to", "your", "on", "of", "are", "have", "with", "for", "what", "when", "can", "next", "free", "from"]);

/**
 * The language to read a reply in, judged by its common words rather than by accents,
 * so an English answer that names a Romanian course is still read in English.
 */
function replyLang(text: string, fallback: VoiceLang): VoiceLang {
  let ro = 0;
  let en = 0;
  for (const w of text.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").split(/[^a-z]+/)) {
    if (RO_WORDS.has(w)) ro++;
    if (EN_WORDS.has(w)) en++;
  }
  return ro > en ? "ro-RO" : en > ro ? "en-GB" : fallback;
}

function pickVoice(voices: SpeechSynthesisVoice[], lang: VoiceLang): SpeechSynthesisVoice | null {
  const norm = (v: SpeechSynthesisVoice) => v.lang.replace("_", "-").toLowerCase();
  return voices.find((v) => norm(v) === lang.toLowerCase()) ?? voices.find((v) => norm(v).startsWith(lang.slice(0, 2))) ?? null;
}

/** Shows **words** in bold; any other asterisks are left as they are. */
function Emphasised({ text }: { text: string }) {
  const parts = text.split(/\*\*([^*\n]+)\*\*/g);
  return <>{parts.map((part, i) => (i % 2 ? <strong key={i} className="font-semibold">{part}</strong> : <span key={i}>{part}</span>))}</>;
}

function Linkified({ text, mapLabel }: { text: string; mapLabel: string }) {
  const parts = text.split(/(https?:\/\/[^\s)]+)/g);
  return (
    <>
      {parts.map((part, i) =>
        /^https?:\/\//.test(part) ? (
          <a key={i} href={part} target="_blank" rel="noreferrer" className="font-medium underline">
            {part.includes("google.com/maps") ? mapLabel : part}
          </a>
        ) : (
          <Emphasised key={i} text={part} />
        ),
      )}
    </>
  );
}

export function Assistant({ onClose, open = true }: {
  onClose?: () => void;
  /** False while the chat panel is closed: it then neither listens nor speaks. */
  open?: boolean;
} = {}) {
  const t = useT();
  const tr = t.assistant;
  const locale = useLocale();
  const router = useRouter();
  const { position, status: locationStatus, enable: enableLocation, disable: disableLocation } = useLocation();
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  /** The question whose answer the server is still writing, after a reload. */
  const [answering, setAnswering] = useState<number | null>(null);
  const [activity, setActivity] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [engine, setEngine] = useState<"gemini" | "claude" | "basic" | null>(null);
  const [listening, setListening] = useState(false);
  const [speak, setSpeak] = useState(false);
  // Voice follows the interface language unless the student switches it under the microphone.
  const [lang, setLang] = useState<VoiceLang>(locale === "ro" ? "ro-RO" : "en-GB");
  const [voiceLocale, setVoiceLocale] = useState(locale);
  if (voiceLocale !== locale) {
    setVoiceLocale(locale);
    setLang(locale === "ro" ? "ro-RO" : "en-GB");
  }
  const [voiceSupported, setVoiceSupported] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const recognition = useRef<SpeechRecognitionLike | null>(null);
  // With Gemini, speech is recorded and transcribed by the server instead of the browser.
  const recording = useRef<Recording | null>(null);
  // Bumped when listening is cancelled, so a microphone still opening or a question still
  // being transcribed is dropped.
  const micToken = useRef(0);
  const openingMic = useRef<number | null>(null);
  const openRef = useRef(open);
  const engineRef = useRef(engine);
  useEffect(() => {
    engineRef.current = engine;
  }, [engine]);
  const serverVoice = engine === "gemini";
  const scroller = useRef<HTMLDivElement>(null);
  const historyReady = useRef<Promise<void> | null>(null);
  // Bumped whenever speech is started or cancelled, so a finished utterance only runs
  // its follow-up (re-opening the mic) if nothing interrupted it.
  const speechToken = useRef(0);
  // The latest `send`, for speech-recognition callbacks created before it changed.
  const sendRef = useRef<(text: string, spoken?: boolean) => void>(() => {});
  // Voices load asynchronously in most browsers.
  const voices = useRef<SpeechSynthesisVoice[]>([]);
  // Chrome can garbage-collect an utterance nothing refers to, cutting it off silently.
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const missingVoiceNoted = useRef(false);
  // Read at send time, so a question asked right after sharing uses the fresh fix.
  const positionRef = useRef(position);
  useEffect(() => {
    positionRef.current = position;
  }, [position]);

  const loadHistory = useCallback(() => {
    historyReady.current ??= fetch("/api/assistant")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data) return;
        setEngine(data.engine);
        setAnswering(typeof data.answering === "number" ? data.answering : null);
        const history = data.messages.map((m: Omit<Message, "id"> & { id: number }) => ({
          ...m, id: String(m.id), dbId: m.id,
        }));
        // A student may already have typed while history was loading.
        setMessages((current) => [...history, ...current]);
      })
      .catch(() => {});
    return historyReady.current;
  }, []);

  /** Closes an open microphone without sending what it heard: a tap, or closing the chat, wins over speech. */
  const cancelListening = useCallback(() => {
    micToken.current++;
    if (recording.current) {
      recording.current.cancel();
      recording.current = null;
      setListening(false);
    }
    const rec = recognition.current;
    if (!rec) return;
    rec.onend = () => {
      setListening(false);
      recognition.current = null;
    };
    rec.abort();
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- feature detection must wait for the browser
    setVoiceSupported(!!recognitionCtor() || recorderSupported());
    const synth = "speechSynthesis" in window ? window.speechSynthesis : null;
    const loadVoices = () => {
      if (synth) voices.current = synth.getVoices();
    };
    loadVoices();
    synth?.addEventListener("voiceschanged", loadVoices);
    void loadHistory();
    const token = speechToken;
    return () => {
      token.current++;
      cancelListening();
      synth?.removeEventListener("voiceschanged", loadVoices);
      synth?.cancel();
    };
  }, [loadHistory, cancelListening]);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });
  }, [messages, activity]);

  /** Stops speech; returns whether anything was speaking. */
  const stopSpeaking = useCallback(() => {
    speechToken.current++;
    const synth = "speechSynthesis" in window ? window.speechSynthesis : null;
    if (!synth || !(synth.speaking || synth.pending)) return false;
    synth.cancel();
    return true;
  }, []);

  useEffect(() => {
    openRef.current = open;
    if (open) return;
    cancelListening();
    stopSpeaking();
  }, [open, cancelListening, stopSpeaking]);

  const say = useCallback(
    (text: string, then?: () => void) => {
      // A reply that arrives after the chat was closed is not read, and nothing follows it.
      if (!openRef.current) return;
      if (!("speechSynthesis" in window)) {
        setNotice(tr.errors.cannotReadAloud);
        then?.();
        return;
      }
      const synth = window.speechSynthesis;
      const wasSpeaking = stopSpeaking();
      const token = speechToken.current;
      const target = replyLang(text, lang);
      const utterance = new SpeechSynthesisUtterance(speakable(text));
      const voice = pickVoice(voices.current.length ? voices.current : synth.getVoices(), target);
      if (voice) {
        utterance.voice = voice;
        utterance.lang = voice.lang;
      } else {
        utterance.lang = target;
        if (target === "ro-RO" && voices.current.length && !missingVoiceNoted.current) {
          missingVoiceNoted.current = true;
          setNotice(tr.errors.noRomanianVoice);
        }
      }
      utterance.onend = () => {
        if (token === speechToken.current) then?.();
      };
      utterance.onerror = (e) => {
        if (e.error === "interrupted" || e.error === "canceled") return;
        setNotice(
          e.error === "not-allowed" ? tr.errors.speechBlocked : tr.errors.speechFailed(e.error),
        );
        if (token === speechToken.current) then?.();
      };
      utteranceRef.current = utterance;
      const start = () => {
        if (token !== speechToken.current) return;
        // Chrome can be left paused after cancel(); resume() is harmless otherwise.
        synth.resume();
        synth.speak(utterance);
      };
      // Chrome silently drops speech started in the same moment as cancel().
      if (wasSpeaking) setTimeout(start, 150);
      else start();
    },
    [lang, stopSpeaking, tr],
  );

  /** Records a question and has the server transcribe it (Gemini), then sends it as spoken. */
  const record = useCallback(async () => {
    if (recording.current || openingMic.current === micToken.current) return;
    const token = (openingMic.current = micToken.current);
    stopSpeaking();
    setNotice(null);
    try {
      const opened = await startRecording(async (audio) => {
        recording.current = null;
        setListening(false);
        if (!audio) {
          setNotice(tr.errors.recognition["no-speech"]);
          return;
        }
        setTranscribing(true);
        try {
          const res = await fetch("/api/assistant/transcribe", { method: "POST", headers: { "content-type": audio.type }, body: audio });
          const data = await res.json().catch(() => ({}));
          const text = typeof data.text === "string" ? data.text.trim() : "";
          if (!res.ok) setNotice(data.error ?? tr.errors.transcribeFailed);
          else if (!text) setNotice(tr.errors.recognition["no-speech"]);
          // Closed or tapped past while it was being transcribed: the words wait in the box, unsent.
          else if (token !== micToken.current) setInput((current) => current || text);
          // A question asked by voice is answered by voice.
          else sendRef.current(text, true);
        } catch {
          setNotice(tr.errors.recordingNotSent);
        } finally {
          setTranscribing(false);
        }
      });
      // The chat was closed, or a choice tapped, while the browser was still opening the microphone.
      if (token !== micToken.current) return opened.cancel();
      recording.current = opened;
      setListening(true);
      if (!opened.autoStops) setNotice(tr.errors.tapAgain);
    } catch (err) {
      const name = (err as { name?: string }).name;
      setNotice(
        name === "NotAllowedError" || name === "SecurityError"
          ? tr.errors.recognition["not-allowed"]
          : name === "NotFoundError"
            ? tr.errors.recognition["audio-capture"]
            : tr.errors.micFailed((err as Error).message),
      );
    } finally {
      if (openingMic.current === token) openingMic.current = null;
    }
  }, [stopSpeaking, tr]);

  const listen = useCallback(() => {
    if (!openRef.current) return;
    if (engineRef.current === "gemini" && recorderSupported()) {
      void record();
      return;
    }
    const Ctor = recognitionCtor();
    if (!Ctor || recognition.current) return;
    stopSpeaking();
    const rec = new Ctor();
    rec.lang = lang;
    rec.interimResults = true;
    rec.continuous = false;
    let finalText = "";
    let heard = "";
    let failed = false;
    rec.onresult = (e) => {
      let text = "";
      for (let i = 0; i < e.results.length; i++) {
        text += e.results[i][0].transcript;
        if (e.results[i].isFinal) finalText = text;
      }
      heard = text;
      setInput(text);
    };
    rec.onerror = (e) => {
      if (e.error === "aborted") return;
      failed = true;
      setNotice(
        (tr.errors.recognition as Record<string, string>)[e.error] ??
          (e.error === "language-not-supported"
            ? tr.errors.cannotRecognise(tr.errors.languageNames[lang === "ro-RO" ? "ro" : "en"])
            : tr.errors.voiceFailed(e.error)),
      );
    };
    rec.onend = () => {
      setListening(false);
      recognition.current = null;
      // Safari often ends without marking the last result final, so fall back to what it heard.
      const question = (finalText || heard).trim();
      // A question asked by voice is answered by voice.
      if (question) sendRef.current(question, true);
      else if (!failed) setNotice(tr.errors.recognition["no-speech"]);
    };
    recognition.current = rec;
    setListening(true);
    setNotice(null);
    try {
      rec.start();
    } catch (err) {
      recognition.current = null;
      setListening(false);
      setNotice(tr.errors.micFailed((err as Error).message));
    }
  }, [lang, stopSpeaking, record, tr]);

  const send = useCallback(
    async (text: string, spoken = false, choiceMessageId?: number) => {
      const message = text.trim();
      if (!message || busy) return;
      const replyId = `a-${Date.now()}`;
      const userId = `u-${Date.now()}`;
      setMessages((m) => [...m, { id: userId, role: "user", content: message }, { id: replyId, role: "assistant", content: "", pending: true }]);
      setInput("");
      setBusy(true);
      setNotice(null);
      setActivity(tr.thinking);
      let reply = "";
      let offered: AssistantChoice[] = [];
      // Whether the question reached Poli: until then nothing is stored and it can be sent again.
      let received = false;
      try {
        await loadHistory();
        const res = await fetch("/api/assistant", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message, spoken, choiceMessageId, location: positionRef.current, checklist: readChecklist() }),
        });
        if (!res.ok || !res.body) {
          const error = await res.json().catch(() => ({}));
          if (res.status === 409) setMessages((list) => list.filter((m) => m.id !== userId));
          // Poli is still answering an earlier question (asked before a reload, or in another tab):
          // show that conversation and wait for it.
          if (typeof error.answering === "number") {
            void fetch("/api/assistant").then((r) => (r.ok ? r.json() : null)).then((data) => {
              if (!data) return;
              setMessages(data.messages.map((m: Omit<Message, "id"> & { id: number }) => ({ ...m, id: String(m.id), dbId: m.id })));
              setAnswering(typeof data.answering === "number" ? data.answering : null);
            }).catch(() => {});
          }
          throw new Error(error.error ?? (res.status === 401 ? tr.errors.sessionExpired : tr.errors.unavailable));
        }
        received = true;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            const chunk = JSON.parse(line);
            if (chunk.type === "tool") setActivity((tr.tools as Record<string, string>)[chunk.name] ?? tr.working);
            else if (chunk.type === "text") {
              reply += (reply ? "\n\n" : "") + chunk.text;
              setMessages((m) => m.map((x) => (x.id === replyId ? { ...x, content: reply, pending: false } : x)));
            } else if (chunk.type === "done") {
              setEngine(chunk.engine);
              if (chunk.notice) setNotice(chunk.notice);
              if (Array.isArray(chunk.checklistEdits)) chunk.checklistEdits.forEach(updateChecklist);
              if (chunk.changed) {
                window.dispatchEvent(new Event(SCHEDULE_CHANGED));
                router.refresh();
              }
              const choices = Array.isArray(chunk.choices) && chunk.choices.length ? (chunk.choices as AssistantChoice[]) : undefined;
              const preview = chunk.preview as DayPreview | undefined;
              if (choices) offered = choices;
              if (chunk.card?.type === "move") offered = [{ label: tr.cards.moveEvent, reply: "" }];
              if (chunk.acceptedId) setMessages((list) => list.map((x) => x.dbId === chunk.acceptedId && x.preview ? { ...x, preview: { ...x.preview, status: "accepted" } } : x));
              if (preview) offered = [{ label: tr.preview.accept, reply: "Yes" }];
              const links = Array.isArray(chunk.links) && chunk.links.length ? (chunk.links as AssistantLink[]) : undefined;
              setMessages((m) => m.map((x) => (x.id === replyId ? { ...x, choices, preview, links, card: chunk.card, dbId: chunk.messageId } : x)));
              // Things Poli did to the app itself: switch the language, open a page.
              if (isLocale(chunk.locale) && chunk.locale !== locale) {
                void setLocaleAction(chunk.locale).then(() => router.refresh());
              }
              if (typeof chunk.open === "string" && /^\/(?!\/)/.test(chunk.open)) router.push(chunk.open);
            }
          }
        }
        if (!reply) throw new Error(tr.errors.noAnswer);
        // In a spoken conversation, options read aloud are followed by listening for the pick.
        if (speak || spoken) say(reply, spoken && offered.length ? listen : undefined);
      } catch (err) {
        if (received) {
          setMessages((m) => m.filter((x) => x.id !== replyId || x.content));
        } else {
          // Nothing was sent: no question left hanging without an answer, and the text is
          // back in the box to send again.
          setMessages((m) => m.filter((x) => x.id !== replyId && x.id !== userId));
          setInput((current) => current || message);
        }
        // A dropped connection is reported by the browser in its own words ("Failed to fetch").
        setNotice(err instanceof TypeError ? tr.errors.serverUnreachable : (err as Error).message);
      } finally {
        setBusy(false);
        setActivity(null);
      }
    },
    [busy, speak, say, listen, tr, locale, router, loadHistory],
  );

  useEffect(() => {
    sendRef.current = (text, spoken) => void send(text, spoken);
  }, [send]);

  // Questions asked from elsewhere on the page (the welcome card's quick buttons).
  useEffect(() => {
    const onAsk = (e: Event) => {
      const question = (e as CustomEvent<string>).detail;
      if (question) void send(question);
    };
    window.addEventListener(ASK_ASSISTANT, onAsk);
    return () => window.removeEventListener(ASK_ASSISTANT, onAsk);
  }, [send]);

  const toggleMic = () => {
    if (!listening) listen();
    else if (recording.current) recording.current.stop();
    else recognition.current?.stop();
  };

  const pick = (choice: AssistantChoice, messageId?: number) => {
    cancelListening();
    stopSpeaking();
    void send(choice.reply, false, messageId);
  };

  const review = async (m: Message, edit: TimeEdit) => {
    if (!m.dbId || busy) return;
    cancelListening();
    stopSpeaking();
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch("/api/assistant/preview", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: m.dbId, ...edit }),
      });
      const data = await response.json();
      if (!response.ok) { setNotice(data.error ?? tr.errors.cannotSave); return; }
      setMessages((list) => [...list,
        { id: `pick-${data.id}`, role: "user", content: data.selection },
        { id: String(data.id), dbId: data.id, role: "assistant", content: data.reply, preview: data.preview },
      ]);
      if (speak) say(data.reply);
    } catch {
      setNotice(tr.errors.serverUnreachable);
    } finally {
      setBusy(false);
    }
  };

  /** Saves the previewed change exactly as shown, without another AI round trip. */
  const accept = async (m: Message) => {
    if (!m.dbId || busy) return;
    cancelListening();
    stopSpeaking();
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch("/api/assistant/accept", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: m.dbId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNotice(data.error ?? tr.errors.cannotSave);
        return;
      }
      const now = Date.now();
      setMessages((list) => [
        ...list.map((x) => (x.id === m.id && x.preview ? { ...x, preview: { ...x.preview, status: "accepted" as const } } : x)),
        { id: `u-${now}`, role: "user", content: "✓ Accepted" },
        { id: `a-${now}`, role: "assistant", content: data.reply },
      ]);
      if (data.changed) { window.dispatchEvent(new Event(SCHEDULE_CHANGED)); router.refresh(); }
      if (speak) say(data.reply);
    } catch {
      setNotice(tr.errors.serverUnreachable);
    } finally {
      setBusy(false);
    }
  };

  const clear = async () => {
    if (busy) return;
    // One tap used to delete the whole conversation, with no way back. A chat that looks empty
    // is asked about too: its history may still be loading, or have failed to load.
    if (!window.confirm(tr.clearConfirm)) return;
    stopSpeaking();
    setBusy(true);
    setNotice(null);
    try {
      await loadHistory();
      const response = await fetch("/api/assistant", { method: "DELETE" });
      if (!response.ok) throw new Error();
      setMessages([]);
    } catch {
      setNotice(tr.errors.serverUnreachable);
    } finally {
      setBusy(false);
    }
  };

  const last = messages.at(-1);

  // The page was reloaded or closed while Poli was answering: the answer is still being
  // written on the server, which says so (`answering`). Wait for it, and take no new question
  // meanwhile. A question the server is not answering any more simply has no answer.
  const pending = !busy && last?.role === "user" && last.dbId ? last.dbId : null;
  const resuming = pending !== null && answering === pending;
  const unanswered = pending !== null && !resuming;
  useEffect(() => {
    if (!resuming) return;
    let stopped = false;
    const check = async () => {
      const data = await fetch("/api/assistant").then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (stopped) return;
      if (!data) {
        timer = window.setTimeout(check, 2500);
        return;
      }
      const rows: (Omit<Message, "id"> & { id: number })[] = data.messages ?? [];
      if (rows.at(-1)?.role === "assistant" || data.answering !== pending) {
        setMessages(rows.map((m) => ({ ...m, id: String(m.id), dbId: m.id })));
        setAnswering(typeof data.answering === "number" ? data.answering : null);
        // "Poli is still answering…" from a refused send is no longer true.
        setNotice(null);
      } else {
        timer = window.setTimeout(check, 2500);
      }
    };
    let timer = window.setTimeout(check, 1500);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [resuming, pending]);

  const questionButton = (s: { emoji: string; text: string }) => (
    <button
      key={s.text}
      className="flex items-center gap-2 rounded-2xl border border-slate-200 bg-white px-3 py-2 text-left text-sm text-slate-700 transition hover:-translate-y-0.5 hover:border-brand-500 hover:text-brand-700 hover:shadow-sm"
      onClick={() => send(s.text)}
    >
      <span aria-hidden className="text-base">{s.emoji}</span>
      {s.text}
    </button>
  );

  return (
    <section className="card flex h-full min-h-0 flex-col overflow-hidden shadow-[0_24px_60px_-12px_rgba(20,36,87,0.35)]">
      <header className="flex items-center gap-2 border-b border-slate-200 bg-gradient-to-r from-brand-50 to-white px-4 py-3">
        <span className="relative">
          <Mascot size={36} />
          <span aria-hidden className={`absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-white ${busy ? "bg-amber-400" : "bg-emerald-500"}`} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="whitespace-nowrap text-base font-semibold text-slate-900">Poli</h2>
        </div>
        <button
          className={`btn px-2 text-xs ${position ? "bg-emerald-50 text-emerald-700" : "text-slate-500 hover:bg-slate-100"}`}
          onClick={position ? disableLocation : enableLocation}
          title={position ? tr.location.titleOn : tr.location.titleOff}
          aria-label={position ? tr.location.titleOn : tr.location.titleOff}
          aria-pressed={!!position}
        >
          {position ? tr.location.on : locationStatus === "asking" ? tr.location.asking : tr.location.off}
        </button>
        <button
          className={`btn px-2 text-xs ${speak ? "bg-brand-50 text-brand-700" : "text-slate-500 hover:bg-slate-100"}`}
          onClick={() => {
            if (speak) stopSpeaking();
            setSpeak(!speak);
          }}
          title={tr.speech.title}
          aria-label={tr.speech.title}
          aria-pressed={speak}
        >
          {speak ? tr.speech.on : tr.speech.off}
        </button>
        <button className="btn-ghost px-2 text-xs" disabled={busy} onClick={clear} title={tr.clearTitle}>{tr.clear}</button>
        {onClose && (
          <button className="btn-ghost px-2" onClick={onClose} aria-label={tr.close} title={tr.close}>✕</button>
        )}
      </header>

      <div ref={scroller} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {!messages.length && (
          <div className="flex flex-col items-center gap-3 pt-1 text-center text-sm text-slate-600">
            <Mascot size={72} wave />
            <div>
              <p className="font-semibold text-slate-900">{tr.empty.greeting}</p>
              <p className="mt-0.5 text-xs">{tr.empty.hint}</p>
            </div>
            <div className="grid w-full gap-2">
              {tr.suggestions.map(questionButton)}
              {(engine === "gemini" || engine === "claude") && <details className="text-left">
                <summary className="py-1 text-sm font-medium text-brand-700">{tr.moreExamples}</summary>
                <div className="mt-1 grid gap-2">{tr.advancedSuggestions.map(questionButton)}</div>
              </details>}
            </div>
          </div>
        )}
        {messages.map((m, i) => {
          const next = messages[i + 1];
          const picked = next?.role === "user" && m.choices && (m.choices.find((c) => c.reply === next.content) ?? m.choices[optionIndex(next.content) ?? -1]);
          return (
            <div key={m.id} className="space-y-2">
              {!m.preview?.textIsTranscript && <div className={`flex animate-pop gap-2 ${m.card ? "items-start" : "items-end"} ${m.role === "user" ? "justify-end" : "justify-start"}`}>
                {m.role === "assistant" && <Mascot size={26} className="mb-0.5" />}
                <div className={`min-w-0 space-y-2 ${m.card ? "flex-1" : "max-w-[85%]"}`}>
                  {!m.card?.textIsTranscript && (
                    <div className={`whitespace-pre-wrap break-words px-3.5 py-2 text-sm leading-relaxed ${m.role === "user" ? "rounded-2xl rounded-br-md bg-brand-600 text-white" : "rounded-2xl rounded-bl-md bg-brand-50 text-slate-900"}`}>
                      {m.pending ? (
                        <span className="flex items-center gap-2 text-slate-500">
                          <span className="typing-dots text-brand-500" aria-hidden><span /><span /><span /></span>
                          {activity ?? tr.thinking}
                        </span>
                      ) : (
                        <Linkified text={m.role === "user" && m.content === "✓ Accepted" ? tr.preview.accepted : m.content} mapLabel={tr.openMap} />
                      )}
                      {m.role === "assistant" && !m.pending && !m.card && (
                        <button className="ml-2 align-middle text-xs opacity-50 hover:opacity-100" onClick={() => say(m.content)} title={tr.speech.readAloud} aria-label={tr.speech.readAloud}>🔊</button>
                      )}
                    </div>
                  )}
                  {m.card && (
                    <AssistantReplyCard card={m.card} onNavigate={onClose} onRead={() => say(m.content)} canPlan={m === last && !busy}
                      busy={busy} onReview={m === last && m.dbId ? (time) => void review(m, time) : undefined}
                      transcript={m.card.textIsTranscript && <Linkified text={m.content} mapLabel={tr.openMap} />} />
                  )}
                </div>
              </div>}
              {picked && <p className="ml-8 inline-flex items-center gap-1.5 rounded-full border border-brand-200 bg-brand-50 px-2.5 py-1 text-xs text-brand-800">
                <Check size={13} aria-hidden /><span className="font-medium">{tr.cards.selected}</span> · {picked.label}
              </p>}
              {m === last && m.choices && !busy && <Choices choices={m.choices} locale={DATE_LOCALE[locale]} label={tr.choices} onPick={(c) => pick(c, m.dbId)} />}
              {m.preview && (
                <DayPreviewCard
                  preview={m.preview}
                  locale={DATE_LOCALE[locale]}
                  onRead={m.preview.textIsTranscript ? () => say(m.content) : undefined}
                  actions={
                    // Only the latest proposal can be accepted; older ones are history.
                    m === last && m.preview.status === "pending" && m.dbId ? (
                      <PreviewActions preview={m.preview} busy={busy} accept={() => void accept(m)} review={(time) => void review(m, time)} />
                    ) : undefined
                  }
                />
              )}
              {m.links && m.links.length > 0 && (
                <div className="flex flex-wrap gap-2 pl-8">
                  {m.links.map((l) => {
                    const Destination = l.href.startsWith("/api/") ? "a" : Link;
                    return <Destination
                      key={l.href}
                      href={l.href}
                      onClick={onClose}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-brand-200 bg-white px-3 py-1.5 text-xs font-semibold text-brand-700 shadow-sm transition hover:border-brand-500 hover:bg-brand-50 focus-visible:outline-2 focus-visible:outline-brand-500"
                    >
                      <span className="truncate">{l.label}</span>
                      <span aria-hidden>→</span>
                    </Destination>;
                  })}
                </div>
              )}
            </div>
          );
        })}
        {busy && activity && messages.at(-1)?.content && <p className="text-xs text-slate-400">{activity}</p>}
        {resuming && !busy && (
          <p role="status" className="flex items-center gap-2 text-sm text-slate-500">
            <span className="typing-dots text-brand-500" aria-hidden><span /><span /><span /></span>
            {tr.stillAnswering}
          </p>
        )}
        {unanswered && <p className="text-xs text-slate-500">{tr.noAnswer}</p>}
      </div>

      {notice && <p role="status" className="border-t border-amber-100 bg-amber-50 px-4 py-2 text-xs text-amber-800">{notice}</p>}

      <form
        className="flex items-end gap-2 border-t border-slate-200 p-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!resuming) void send(input);
        }}
      >
        {voiceSupported && (
          <div className="flex flex-col items-center gap-1">
            <button
              type="button"
              onClick={toggleMic}
              className={`flex h-10 w-10 items-center justify-center rounded-full text-lg transition ${listening ? "animate-pulse bg-red-500 text-white" : "bg-slate-100 text-slate-700 hover:bg-slate-200"}`}
              aria-label={listening ? tr.input.stopListening : tr.input.talk}
              title={listening ? tr.input.stopListening : tr.input.talk}
              aria-pressed={listening}
              disabled={busy || transcribing || resuming}
            >
              🎤
            </button>
            {/* Server transcription detects the language itself; the browser's needs telling. */}
            {!serverVoice && (
              <button type="button" className="text-[10px] font-medium uppercase tracking-wide text-slate-500 hover:text-brand-600" onClick={() => setLang(lang === "ro-RO" ? "en-GB" : "ro-RO")} title={tr.input.voiceLanguage} aria-label={tr.input.voiceLanguage}>
                {lang === "ro-RO" ? "RO" : "EN"}
              </button>
            )}
          </div>
        )}
        <textarea
          className="field min-h-10 flex-1 resize-none"
          rows={1}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              // The next question can be typed while Poli finishes the last one, and sent once it has.
              if (!resuming) void send(input);
            }
          }}
          placeholder={listening ? tr.input.listening : transcribing ? tr.input.transcribing : tr.input.placeholder}
          aria-label={tr.input.message}
        />
        <button className="btn-primary h-10 rounded-full px-4" disabled={busy || resuming || !input.trim()} aria-label={tr.input.send}>{tr.input.send} ➤</button>
      </form>
      {!voiceSupported && <p className="px-4 pb-2 text-[11px] text-slate-400">{tr.input.noMic}</p>}
    </section>
  );
}
