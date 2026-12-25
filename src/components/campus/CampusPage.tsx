"use client";

import { ArrowRight, ArrowUpRight, ChevronDown, LocateFixed, MapPin, Route as RouteIcon, X } from "lucide-react";
import Image from "next/image";
import entrancePhoto from "../../../services/campuspath/examples/b419.jpg";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/i18n/client";
import { campusHref, routeGoal, routeLink, routeTitle, sharedHref, type CampusLink } from "@/lib/campuspath/links";
import { roomKey, type TimetableRoom } from "@/lib/campuspath/rooms";
import type { Place } from "@/lib/schedule";
import { isClassroom, type CampusPlace, type Classroom, type Question, type Route } from "@/lib/campuspath/types";
import { Mascot } from "../Mascot";
import { campusApi, CampusApiError, type PlanBody } from "./api";
import { ClassroomBrowser } from "./ClassroomBrowser";
import { reveal, roomFacts } from "./format";
import { Journey, type JourneyContext } from "./Journey";
import { RouteView, type RouteKind } from "./RouteView";
import { ShareDialog } from "./ShareDialog";
import { StartPicker } from "./StartPicker";
import { Thumb } from "./Thumb";

/** A starting point: a tour checkpoint (number) or a classroom (id), with what to call it. */
interface Start {
  index: number | string;
  name: string;
  area?: string;
}

/** What to plan; the starting point is added when the request is sent. */
interface PlanInput {
  prompt: string;
  destination?: number | string;
  /** The building the timetable names for the room. */
  hint?: string;
  /** The student's faculty: settles a timetable room whose building is not named. */
  faculty?: string;
  /**
   * The request is for a room of the student's timetable, with the building it is placed in
   * (null when none is known). Such a room is never a typo: when the tour does not know it,
   * the page leads to the building instead of asking for another code.
   */
  timetable?: Place | null;
  /** Start at the building entrance nearest the room, whatever is chosen in the planner. */
  auto?: boolean;
  /** A starting place a link named in words. */
  from?: string;
}

const START_KEY = "upt.campus.start";

function toStart(place: CampusPlace): Start {
  return { index: place.index, name: place.name, area: place.area };
}

function rememberStart(start: Start | null) {
  try {
    if (start) localStorage.setItem(START_KEY, JSON.stringify(start));
    else localStorage.removeItem(START_KEY);
  } catch {}
}

function recalledStart(): Start | null {
  try {
    const value = JSON.parse(localStorage.getItem(START_KEY) ?? "null") as Start | null;
    if (value && (typeof value.index === "number" || typeof value.index === "string") && typeof value.name === "string") return value;
  } catch {}
  return null;
}

/**
 * A destination-first planner and its walkthrough. A request without
 * a starting point is a door-to-door journey: to the nearest building entrance on a map, then
 * inside on the walkthrough. The address bar follows the route (`/campus?to=…&dest=…`, with
 * `from=` when the student chose a start), and such an address opens it.
 */
export function CampusPage({
  initial,
  timetablePlace,
  rooms,
  faculty,
  hasSemester,
  admin,
  mapsKey,
}: {
  initial: CampusLink;
  /** The place behind the building a link names. */
  timetablePlace: Place | null;
  rooms: TimetableRoom[];
  /** The student's faculty, by name. A room's building is a guess when it is this one. */
  faculty: string | null;
  hasSemester: boolean;
  admin: boolean;
  /** A Google Maps Embed API key, if configured; otherwise the keyless embed is used. */
  mapsKey: string | null;
}) {
  const messages = useT();
  const t = messages.campus;
  const [prompt, setPrompt] = useState(initial.to ?? "");
  const [start, setStart] = useState<Start | null>(null);
  /** A starting place a link named in words, sent as `from` until a checkpoint is chosen. */
  const [startText, setStartText] = useState<string | null>(null);
  const [result, setResult] = useState<{ route: Route; kind: RouteKind; id: number } | null>(null);
  const [context, setContext] = useState<JourneyContext>({
    building: initial.building, at: initial.at, date: initial.date, course: initial.course,
    requestedRoom: initial.course || initial.building || timetablePlace ? initial.to : undefined, timetablePlace,
  });
  const [question, setQuestion] = useState<Question | null>(null);
  const [buildingOnly, setBuildingOnly] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"route" | "example" | null>(initial.to ? "route" : null);
  const [unavailable, setUnavailable] = useState(false);
  const [picker, setPicker] = useState<{ locate: boolean; reason?: string } | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [origin, setOrigin] = useState("");
  const generation = useRef(0);
  const pending = useRef<PlanInput | null>(null);
  /** Resubmit the pending request once a starting point is picked. */
  const resume = useRef(false);
  /** What "Try again" asks for: the last route request, or the example. */
  const retry = useRef<{ input: PlanInput; from: Start | null } | "example" | null>(null);
  const resultBox = useRef<HTMLDivElement>(null);
  const promptBox = useRef<HTMLTextAreaElement>(null);
  const contextRef = useRef(context);
  const focusNextResult = useRef(false);

  useEffect(() => {
    if (!focusNextResult.current || busy || picker || (!result && !question && !buildingOnly && !unavailable && !error)) return;
    const selector = question ? "#campus-question" : unavailable ? "#campus-down-title" : error ? "[role=alert]" : buildingOnly ? "#campus-journey-title" : "h2";
    const heading = resultBox.current?.querySelector<HTMLElement>(selector);
    if (heading) {
      focusNextResult.current = false;
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
  }, [busy, result, question, buildingOnly, unavailable, error, picker]);

  const chooseStart = useCallback((next: Start | null) => {
    setStart(next);
    setStartText(null);
    rememberStart(next);
  }, []);

  const failWith = useCallback(
    (e: unknown) => {
      if (e instanceof CampusApiError && e.unavailable) {
        setUnavailable(true);
        return;
      }
      const message = e instanceof CampusApiError ? e.message : "";
      setError(message || (e instanceof CampusApiError && e.status === 0 ? messages.common.status.offline : messages.common.status.somethingWrong));
    },
    [messages],
  );

  const showRoute = useCallback((route: Route, kind: RouteKind) => {
    setResult((previous) => ({ route, kind, id: (previous?.id ?? 0) + 1 }));
    setUnavailable(false);
    // Keep the address bar on the route in view, so it can be copied, bookmarked or put in a timetable.
    const href = kind === "example" ? campusHref({}) : campusHref({ ...routeLink(route), ...contextRef.current });
    if (window.location.pathname + window.location.search !== href) window.history.replaceState(null, "", href);
  }, []);

  const applyContext = useCallback((next: JourneyContext) => {
    contextRef.current = next;
    setContext(next);
  }, []);

  const plan = useCallback(
    async (input: PlanInput, override?: Start | null, quiet = false) => {
      const mine = ++generation.current;
      const from = input.auto ? null : override !== undefined ? override : start;
      pending.current = input;
      retry.current = { input, from };
      setResult(null);
      setUnavailable(false);
      setQuestion(null);
      setBuildingOnly(false);
      setError(null);
      setFormError(null);
      focusNextResult.current = !quiet;
      setBusy("route");
      if (!quiet) reveal(resultBox.current);
      const body: PlanBody = { prompt: input.prompt, destination: input.destination, hint: input.hint, faculty: input.faculty };
      const fromText = input.auto ? null : (input.from ?? startText);
      if (from) body.start = from.index;
      else if (fromText) body.from = fromText;
      // No starting point: the journey starts at the entrance nearest the room.
      else body.start = "auto";
      const finishAtBuilding = (place: Place | null) => {
        const next = {
          ...contextRef.current, requestedRoom: input.prompt, timetablePlace: place,
          building: place?.name ?? contextRef.current.building,
        };
        applyContext(next);
        setBuildingOnly(true);
        const href = campusHref({ to: input.prompt, from: from ? String(from.index) : fromText ?? undefined, ...next });
        window.history.replaceState(null, "", href);
      };
      try {
        const answer = await campusApi.plan(body);
        if (mine !== generation.current) return;
        if ("question" in answer) {
          const q = answer.question;
          if (q.field === "start" && q.needsChoice && !q.options.length) {
            // A start that was sent and has no view needs saying why another one is asked for.
            const reason = q.key === "ask.start_room" ? q.message : undefined;
            if (reason) setError(reason);
            resume.current = true;
            setPicker({ locate: false, reason });
          } else if (q.options.length) {
            setQuestion(q);
          } else {
            // A room of the timetable is never a typo: not finding it needs no message.
            const silent = q.key === "ask.unknown" && q.field === "destination" && input.timetable !== undefined;
            if (!silent) setError(q.message);
            // With no building to show, a message stands alone: the journey card would hide it.
            if (silent || input.timetable) finishAtBuilding(answer.building ?? input.timetable ?? null);
          }
          return;
        }
        if (answer.building && (!contextRef.current.timetablePlace || contextRef.current.timetablePlace.guessed)) {
          applyContext({ ...contextRef.current, requestedRoom: input.prompt, building: answer.building.name, timetablePlace: answer.building });
        }
        const route = answer.route;
        showRoute(route, "yours");
        const used = route.origin ?? route.steps[0];
        if (used && !route.automatic) chooseStart(toStart(used));
      } catch (e) {
        if (mine !== generation.current) return;
        failWith(e);
        // The timetable's building still shows, beside what went wrong. Without one, the journey
        // card would hide the message and its "Try again".
        if (input.timetable) finishAtBuilding(input.timetable);
      } finally {
        if (mine === generation.current) setBusy(null);
      }
    },
    [start, startText, showRoute, chooseStart, failWith, applyContext],
  );

  const loadExample = useCallback(async () => {
    const mine = ++generation.current;
    retry.current = "example";
    pending.current = null;
    setUnavailable(false);
    setQuestion(null);
    setBuildingOnly(false);
    setError(null);
    setFormError(null);
    setResult(null);
    focusNextResult.current = true;
    setBusy("example");
    try {
      const route = await campusApi.example();
      if (mine !== generation.current) return;
      showRoute(route, "example");
    } catch (e) {
      if (mine === generation.current) failWith(e);
    } finally {
      if (mine === generation.current) setBusy(null);
    }
  }, [showRoute, failWith]);

  // Linked destinations open directly. A plain visit waits for the student to choose a room.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    /* eslint-disable react-hooks/set-state-in-effect -- one-time restore from the address and this device */
    setOrigin(window.location.origin);
    let first: Start | null = null;
    if (initial.from && /^\d+$/.test(initial.from)) {
      first = { index: Number(initial.from), name: `#${initial.from}` };
      setStart(first);
      // Name it properly; the planner does too when the route arrives.
      campusApi
        .checkpoint(Number(initial.from))
        .then((place) => place && setStart((s) => (s && s.index === place.index ? toStart(place) : s)))
        .catch(() => {});
    } else if (initial.from) {
      setStartText(initial.from);
    } else {
      setStart(recalledStart());
    }
    /* eslint-enable react-hooks/set-state-in-effect */
    if (initial.to) {
      // Without `from`, a link (from a class in the calendar) asks for the door-to-door journey.
      const input: PlanInput = {
        prompt: initial.to,
        destination: initial.dest,
        // A class whose building the timetable does not name is placed in the student's faculty
        // as a guess. That guess must not outvote a building the room really is in.
        hint: initial.building && initial.building !== faculty ? initial.building : undefined,
        faculty: faculty ?? undefined,
        // Only a link from the timetable or calendar names a class or its building. Anything
        // else may hold a typo, which the student has to hear about.
        timetable: initial.building || initial.course ? timetablePlace : undefined,
        auto: !initial.from,
        from: first ? undefined : initial.from,
      };
      void plan(input, first, true);
    }
  }, [initial, plan, faculty, timetablePlace]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim()) {
      setFormError(t.planner.emptyPrompt);
      promptBox.current?.focus();
      return;
    }
    const destination = prompt.trim();
    if (context.requestedRoom && roomKey(destination) === roomKey(context.requestedRoom)) {
      // Asked as the first time: a plain link's typo must not pass for a timetable room now.
      const timetable = pending.current ? pending.current.timetable : context.timetablePlace;
      void plan({ prompt: destination, timetable, hint: context.timetablePlace?.guessed ? undefined : context.building, faculty: faculty ?? undefined });
      return;
    }
    const room = rooms.find((r) => roomKey(r.room) === roomKey(destination));
    if (room) {
      goToRoom(room);
      return;
    }
    applyContext({});
    void plan({ prompt: destination });
  };

  const goToRoom = (room: TimetableRoom) => {
    setBrowsing(false);
    setPrompt(room.room);
    const place = room.building && room.where ? { name: room.building, ...room.where, approximate: room.approximate, guessed: room.guessed } : null;
    applyContext({ requestedRoom: room.room, building: room.building ?? undefined, timetablePlace: place });
    void plan({ prompt: room.room, hint: room.guessed ? undefined : (room.building ?? undefined), faculty: faculty ?? undefined, timetable: place });
  };

  const takeRoom = (room: Classroom) => {
    setBrowsing(false);
    setPrompt(room.code || room.label);
    applyContext({});
    void plan({ prompt: room.code || room.label, destination: room.index });
  };

  const answer = (option: CampusPlace) => {
    const q = question;
    const input = pending.current;
    if (!q || !input) return;
    if (q.field === "start") {
      const next = toStart(option);
      chooseStart(next);
      void plan({ ...input, auto: false }, next);
    } else {
      if (context.requestedRoom && isClassroom(option)) {
        applyContext({ ...context, building: option.area, timetablePlace: null });
      }
      void plan({ ...input, destination: option.index });
    }
  };

  const pickStart = (place: CampusPlace) => {
    const next = toStart(place);
    chooseStart(next);
    setPicker(null);
    if (resume.current && pending.current) {
      resume.current = false;
      void plan({ ...pending.current, auto: false }, next);
    }
  };

  /** "Start from somewhere else": choose a start, then the same destination again. */
  const startElsewhere = () => {
    resume.current = true;
    setPicker({ locate: false });
  };

  const shareLink = result && result.route.steps.length ? origin + sharedHref(routeLink(result.route)) : "";
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(shareLink);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setSharing(true);
      setError(t.share.copyFailed);
    }
  };

  const retryAll = () => {
    setUnavailable(false);
    setError(null);
    const last = retry.current;
    if (last && last !== "example") void plan(last.input, last.from);
    else void loadExample();
  };

  const startLabel = start?.name ?? startText;
  const eventRoom = context.requestedRoom;

  const planner = (
    <section key="planner" aria-labelledby="campus-plan-title" className="card p-5 sm:p-6 lg:sticky lg:top-20">
      <h2 id="campus-plan-title" className="mb-5 flex items-center gap-2 text-xl font-semibold tracking-tight text-slate-900">
        <RouteIcon size={22} className="text-brand-600" aria-hidden />{t.planner.title}
      </h2>
      <form onSubmit={submit} className="mt-3 space-y-4" noValidate>
        <div>
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="campus-prompt" className="label mb-0">
              {t.planner.where}
            </label>
            <button type="button" className="text-sm font-medium text-brand-700 hover:underline focus-visible:outline-2 focus-visible:outline-brand-500" onClick={() => setBrowsing(true)} aria-haspopup="dialog">
              {t.planner.browse}
            </button>
          </div>
          <textarea
            id="campus-prompt"
            ref={promptBox}
            rows={2}
            maxLength={1000}
            className="field mt-1 resize-none text-base sm:text-sm"
            placeholder={t.planner.placeholder}
            value={prompt}
            aria-describedby={formError ? "campus-form-error" : undefined}
            aria-invalid={!!formError}
            onChange={(e) => {
              setPrompt(e.target.value);
              setFormError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          {formError && (
            <p id="campus-form-error" role="alert" className="mt-2 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">
              {formError}
            </p>
          )}
        </div>

        <div>
          <div className="flex items-center justify-between gap-2">
            <span id="campus-start-label" className="label mb-0">
              {t.planner.start}
            </span>
            <button
              type="button"
              className="inline-flex items-center gap-1 text-sm font-medium text-brand-700 hover:underline focus-visible:outline-2 focus-visible:outline-brand-500"
              onClick={() => setPicker({ locate: true })}
              aria-haspopup="dialog"
            >
              <LocateFixed size={15} aria-hidden />
              {t.planner.locate}
            </button>
          </div>
          <div className="mt-1 flex gap-1.5">
            <button
              type="button"
              aria-labelledby="campus-start-label campus-start-value"
              aria-haspopup="dialog"
              onClick={() => setPicker({ locate: false })}
              className={`field flex min-w-0 flex-1 items-center gap-2 text-left ${startLabel ? "" : "text-slate-500"}`}
            >
              <MapPin size={16} className="shrink-0 text-brand-600" aria-hidden />
              {/* Wraps: on one line, a long label widened the whole page on a narrow screen. */}
              <span id="campus-start-value" className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                {startLabel ?? t.planner.chooseStart}
              </span>
              <ChevronDown size={15} aria-hidden />
            </button>
            {startLabel && (
              <button
                type="button"
                className="btn-ghost px-2.5"
                onClick={() => chooseStart(null)}
                aria-label={t.planner.clearStart}
                title={t.planner.clearStart}
              >
                <X size={16} aria-hidden />
              </button>
            )}
          </div>
          <p className="mt-1 text-xs text-slate-500">{start?.area ?? t.planner.startHint}</p>
        </div>

        <button type="submit" className="btn-primary w-full py-2.5" disabled={busy === "route"}>
          {busy === "route" ? t.planner.submitting : t.planner.submit}<ArrowRight size={17} aria-hidden />
        </button>
      </form>
    </section>
  );

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <header className="page-heading">
        <h1>{t.page.heading}</h1>
        {!eventRoom && <p className="mt-2 text-slate-600">{t.page.lead}</p>}
      </header>

      <div className={`grid items-start gap-5 ${eventRoom ? "lg:grid-cols-[minmax(0,1.5fr)_minmax(18rem,.75fr)]" : "lg:grid-cols-[minmax(20rem,.82fr)_minmax(0,1.18fr)]"}`}>
        {!eventRoom && planner}
        <div ref={resultBox} className="min-w-0 scroll-mt-20 space-y-4">
          <Journey
            route={result?.kind === "yours" ? result.route : null}
            context={context}
            mapsKey={mapsKey}
            buildingOnly={buildingOnly}
            onStartElsewhere={startElsewhere}
          >
            {busy && (
              <p role="status" className="flex items-center gap-2 rounded-2xl bg-white/80 px-4 py-3 text-sm text-slate-700 ring-1 ring-slate-200">
                <span className="typing-dots text-brand-500" aria-hidden>
                  <span />
                  <span />
                  <span />
                </span>
                {busy === "example" ? t.route.loading : t.planner.submitting}
              </p>
            )}
            {unavailable ? (
              <section className="card flex flex-col items-center gap-3 p-6 text-center" aria-labelledby="campus-down-title">
                <Mascot size={72} />
                <h2 id="campus-down-title" className="text-lg font-semibold text-slate-900">
                  {t.unavailable.title}
                </h2>
                <p className="max-w-md text-sm text-slate-600">{t.unavailable.body}</p>
                {admin && (
                  <p className="max-w-lg rounded-2xl bg-slate-50 px-4 py-3 text-left text-xs text-slate-700 ring-1 ring-slate-200">
                    <strong className="font-semibold">{t.unavailable.adminLabel}: </strong>
                    {t.unavailable.adminHint}
                  </p>
                )}
                <button type="button" className="btn-primary" onClick={retryAll}>
                  {t.unavailable.retry}
                </button>
              </section>
            ) : (
              <>
                {error && (
                  <p role="alert" className="rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-900 ring-1 ring-amber-200">
                    {error}
                  </p>
                )}
                {question && (
                  <section className="card p-4 sm:p-5" aria-labelledby="campus-question">
                    <div className="flex items-start gap-3">
                      <Mascot size={44} />
                      <div className="min-w-0 flex-1">
                        <h2 id="campus-question" className="font-semibold text-slate-900">
                          {question.message}
                        </h2>
                        <p className="text-sm text-slate-600">{t.question.choose}</p>
                      </div>
                    </div>
                    <ul className="mt-3 space-y-1.5">
                      {question.options.map((option) => (
                        <li key={String(option.index)}>
                          <button
                            type="button"
                            onClick={() => answer(option)}
                            className="flex w-full items-center gap-3 rounded-2xl border border-slate-200 p-2 text-left transition hover:border-brand-200 hover:bg-brand-50/60 focus-visible:outline-2 focus-visible:outline-brand-500"
                          >
                            <Thumb src={option.thumb} />
                            <span className="min-w-0 flex-1">
                              <span className="block break-words text-sm font-semibold text-slate-900">{option.name}</span>
                              <span className="block text-xs text-slate-500">
                                {(isClassroom(option) ? roomFacts(option, t) : [option.area, t.picker.checkpoint(option.index)]).join(" · ")}
                              </span>
                            </span>
                            <span aria-hidden className="text-brand-600">→</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                    <button type="button" className="btn-ghost mt-2 text-sm" onClick={() => {
                      setQuestion(null);
                      applyContext({});
                      promptBox.current?.focus();
                    }}>
                      {t.question.dismiss}
                    </button>
                  </section>
                )}
                {result ? (
                  <RouteView
                    key={result.id}
                    route={result.route}
                    kind={result.kind}
                    inJourney={result.kind === "yours"}
                    onRetry={retryAll}
                    onShare={() => setSharing(true)}
                    onCopy={copy}
                    copied={copied}
                  />
                ) : (
                  !busy && !question && !buildingOnly && !error && !eventRoom && (
                    <section className="campus-example">
                      <Image src={entrancePhoto} alt="" fill sizes="(min-width: 1024px) 640px, 100vw" className="object-cover" />
                      <div className="campus-example-copy">
                        <p className="text-xs font-semibold uppercase tracking-wider text-white/85">{t.route.kindExample}</p>
                        <h2 className="mt-1 text-2xl font-semibold tracking-tight sm:text-3xl">{t.route.exampleName}</h2>
                        <button type="button" className="btn mt-4 bg-white text-brand-900 hover:bg-brand-50" onClick={loadExample}>
                          {t.route.openExample}<ArrowRight size={16} aria-hidden />
                        </button>
                      </div>
                    </section>
                  )
                )}
              </>
            )}
          </Journey>
          <p className="px-1 text-xs text-slate-500">
            {t.page.credit}{" "}
            <a href="https://visit360.upt.ro/" target="_blank" rel="noopener noreferrer" className="font-medium text-brand-700 hover:underline">
              {t.page.tourLink} <ArrowUpRight size={12} className="inline" aria-hidden />
            </a>
          </p>
        </div>
        {eventRoom && planner}
      </div>

      <StartPicker open={!!picker} locate={!!picker?.locate} reason={picker?.reason} onClose={() => {
        setPicker(null);
        resume.current = false;
      }} onPick={pickStart} />
      {browsing && <ClassroomBrowser rooms={rooms} hasSemester={hasSemester} onClose={() => setBrowsing(false)} onTake={takeRoom} onTimetableRoom={goToRoom} />}
      {result && (
        <ShareDialog
          open={sharing}
          onClose={() => setSharing(false)}
          link={shareLink}
          title={routeTitle(result.route)}
          goal={routeGoal(result.route)}
          onCopy={copy}
          copied={copied}
        />
      )}
    </div>
  );
}
