import { load as parse } from "cheerio";
import { eq } from "drizzle-orm";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Assistant } from "@/components/Assistant";
import { BookingForm } from "@/components/BookingForm";
import { Calendar } from "@/components/Calendar";
import { CourseChoicesForm } from "@/components/CourseChoicesForm";
import { EventDialog } from "@/components/EventDialog";
import { NextUp, nowAndNext } from "@/components/NextUp";
import { PersonalEventDialog } from "@/components/PersonalEventDialog";
import { PoliChat } from "@/components/PoliChat";
import { ProfilePicker } from "@/components/ProfilePicker";
import { SponsoredComposer } from "@/components/SponsoredComposer";
import { TimetableReviewForm } from "@/components/TimetableReviewForm";
import { startRecording, type Recording } from "@/components/voiceRecorder";
import { saveCoursesAction } from "@/app/onboarding/actions";
import { getDb } from "@/db";
import { courses, entries, entryGroups, faculties, groups, specializations, userCourses, users } from "@/db/schema";
import { DEFAULT_LOCALE } from "@/i18n/config";
import { messages } from "@/i18n/messages";
import { requireUser } from "@/lib/auth";
import { courseChoices, currentSemester, type CalEvent, type ReviewCourse } from "@/lib/schedule";

/*
 * There is no DOM here, so a component that has to be clicked runs as a plain function, with just
 * enough of React's hooks to keep its state between renders. Outside `mount` the real hooks run.
 */
type Slot = { value?: unknown; set?: (next: unknown) => void; deps?: unknown[]; cleanup?: unknown };
type Frame = { slots: Slot[]; cursor: number; effects: (() => void)[]; dirty: boolean };
const harness = vi.hoisted(() => ({ frame: null as unknown }));

vi.mock("react", async (load) => {
  const real = await load<Record<string, unknown>>();
  const frame = () => harness.frame as Frame;
  const slot = () => (frame().slots[frame().cursor++] ??= {});
  const same = (a?: unknown[], b?: unknown[]) => !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  const memo = (make: () => unknown, deps: unknown[]) => {
    const s = slot();
    if (!same(s.deps, deps)) Object.assign(s, { value: make(), deps });
    return s.value;
  };
  const effect = (run: () => unknown, deps?: unknown[]) => {
    const s = slot();
    if (same(s.deps, deps)) return;
    frame().effects.push(() => {
      if (typeof s.cleanup === "function") s.cleanup();
      s.cleanup = run();
      s.deps = deps;
    });
  };
  const hooks: Record<string, (...args: never[]) => unknown> = {
    useState: (initial: unknown) => {
      const s = slot();
      const owner = frame();
      if (!("value" in s)) s.value = typeof initial === "function" ? initial() : initial;
      s.set ??= (next) => {
        const value = typeof next === "function" ? next(s.value) : next;
        if (Object.is(value, s.value)) return;
        s.value = value;
        owner.dirty = true;
      };
      return [s.value, s.set];
    },
    useRef: (initial: unknown) => (slot().value ??= { current: initial }),
    useMemo: memo,
    useCallback: (fn: unknown, deps: unknown[]) => memo(() => fn, deps),
    useEffect: effect,
    useLayoutEffect: effect,
    useContext: (context: { _currentValue: unknown }) => context._currentValue,
    useActionState: (_action: unknown, initial: unknown) => [initial, () => {}, false],
    useTransition: () => [false, (run: () => void) => run()],
  };
  return {
    ...real,
    ...Object.fromEntries(Object.entries(hooks).map(([name, stub]) =>
      [name, (...args: never[]) => (harness.frame ? stub(...args) : (real[name] as typeof stub)(...args))])),
  };
});

const router = vi.hoisted(() => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", async (load) => ({
  ...(await load<typeof import("next/navigation")>()),
  useRouter: () => router,
  redirect: (path: string) => { throw new Error(`Redirect to ${path}`); },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", { spy: true });
vi.mock("@/components/voiceRecorder", () => ({ recorderSupported: () => true, startRecording: vi.fn() }));
process.env.DATABASE_PATH = ":memory:";

type Element = ReactElement<Record<string, unknown>>;

function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement(node)) return [];
  const element = node as Element;
  return [element, ...elements(element.props.children as ReactNode)];
}

function text(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  return isValidElement(node) ? text((node as Element).props.children as ReactNode) : "";
}

const mounted: Frame[] = [];

function mount<P extends object>(component: (props: P) => ReactNode, initial: P) {
  const frame: Frame = { slots: [], cursor: 0, effects: [], dirty: false };
  mounted.push(frame);
  let props = initial;
  let tree: ReactNode = null;
  const render = (changes?: Partial<P>) => {
    props = { ...props, ...changes };
    do {
      Object.assign(frame, { cursor: 0, effects: [], dirty: false });
      harness.frame = frame;
      try { tree = component(props); } finally { harness.frame = null; }
      frame.effects.forEach((run) => run());
    } while (frame.dirty);
  };
  render();
  const find = (test: (element: Element) => boolean) => elements(tree).find(test);
  const get = (test: (element: Element) => boolean) => {
    const found = find(test);
    if (!found) throw new Error("No such element");
    return found;
  };
  const fire = (element: Element, handler: string, event?: unknown) => (element.props[handler] as (event?: unknown) => unknown)(event);
  return { render, find, get, fire };
}

/** Lets resolved requests run their course. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const m = messages[DEFAULT_LOCALE];
const labelled = (label: string) => (e: Element) => e.props["aria-label"] === label;
const button = (label: string) => (e: Element) => e.type === "button" && text(e) === label;
const offline = () => Promise.reject(new TypeError("Failed to fetch"));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const recognitions: FakeRecognition[] = [];
class FakeRecognition {
  onresult: ((e: unknown) => void) | null = null;
  onend: (() => void) | null = null;
  constructor() { recognitions.push(this); }
  start = vi.fn();
  stop = vi.fn();
  abort = vi.fn(() => this.onend?.());
  hear(words: string) {
    this.onresult?.({ results: [Object.assign([{ transcript: words }], { isFinal: true })] });
  }
}

const synth = {
  speaking: false, pending: false,
  getVoices: () => [], addEventListener: () => {}, removeEventListener: () => {},
  cancel: vi.fn(), resume: vi.fn(), speak: vi.fn(),
};
const confirm = vi.fn(() => false);

beforeEach(() => {
  vi.stubGlobal("window", Object.assign(new EventTarget(), {
    speechSynthesis: synth, SpeechRecognition: FakeRecognition, confirm, setTimeout, clearTimeout,
  }));
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("SpeechSynthesisUtterance", class { constructor(public text: string) {} });
  vi.clearAllMocks();
  recognitions.length = 0;
});

afterEach(() => {
  for (const frame of mounted.splice(0)) for (const s of frame.slots) if (typeof s.cleanup === "function") s.cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function event(changes: Partial<CalEvent>): CalEvent {
  return {
    id: "e", type: "class", kind: "course", title: "Algorithms", abbr: null, date: "2027-03-08", startMin: 600, endMin: 720,
    room: null, teacher: null, note: null, place: null, seriesKey: "e", courseKey: "e", attendance: null, ...changes,
  } as CalEvent;
}
const allDay = (changes: Partial<CalEvent>) => event({ type: "personal", kind: "personal", startMin: 0, endMin: 1440, allDay: true, ...changes });

describe("Enter in the timetable review", () => {
  it("saves: the first submit button is not an added course's Remove", () => {
    const course: ReviewCourse = {
      courseId: 1, name: "Physics", abbr: null, isOptional: false, selectable: true, enrolled: true, slots: [], chosenSlotId: null,
      fixedCount: 1, extraGroupId: 2, slotsAreExtra: false, hiddenSlotIds: [],
      extraGroup: { groupId: 2, label: "2.1", specialization: "SW", year: 2 },
      activities: [{ entryId: 7, kind: "course", day: 1, startMin: 480, endMin: 600, weeks: "all", room: null, teacher: null, hidden: false, moved: null }],
    };
    const html = parse(renderToStaticMarkup(createElement(TimetableReviewForm, { courses: [course] })));
    const first = html("form button[type=submit]").first();
    expect(first.attr()).toMatchObject({ name: "confirm", value: "0", tabindex: "-1" });
    expect(first.attr("formaction")).toBeUndefined();
    expect(html("form button[type=submit]")).toHaveLength(4);
  });
});

describe("the Now and Next card", () => {
  const now = { date: "2027-03-08", minutes: 660 };
  const birthday = allDay({ id: "birthday", title: "Birthday" });
  const lecture = event({ id: "lecture" });
  const hackathon = allDay({ id: "hackathon", title: "Hackathon", date: "2027-03-09" });
  const lab = event({ id: "lab", date: "2027-03-09", startMin: 480, endMin: 600 });
  const ids = ({ current, next }: ReturnType<typeof nowAndNext>) => [current?.id, next?.id];

  it("puts classes before whole-day entries of the same day", () => {
    expect(ids(nowAndNext([birthday, lecture, hackathon, lab], now))).toEqual(["lecture", "lab"]);
    // A middle day of a longer timed entry covers the whole day too.
    const trip = event({ id: "trip", startMin: 0, endMin: 1440 });
    expect(ids(nowAndNext([trip, lecture], now))).toEqual(["lecture", undefined]);
  });

  it("still shows a whole-day entry when nothing is timed, and on an earlier day than the next class", () => {
    expect(ids(nowAndNext([birthday, lab], now))).toEqual(["birthday", "lab"]);
    expect(ids(nowAndNext([hackathon, event({ id: "later", date: "2027-03-10" })], now))).toEqual([undefined, "hackathon"]);
    expect(ids(nowAndNext([], now))).toEqual([undefined, undefined]);
  });

  it("says All day instead of 00:00 to 24:00", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-08T09:00:00Z"));
    const card = renderToStaticMarkup(createElement(NextUp, { initial: [birthday, hackathon] }));
    expect(card).toContain(m.calendar.personal.allDay);
    expect(card).not.toContain("00:00");
    expect(card).not.toContain("24:00");
  });
});

describe("a required course removed in Timetable settings", () => {
  let student: typeof users.$inferSelect;
  let courseId: number;
  let slot: number;
  const pick = () => getDb().select().from(userCourses).where(eq(userCourses.userId, "student")).get();
  const submit = (form: Record<string, string>) => {
    const data = new FormData();
    for (const [name, value] of Object.entries(form)) data.set(name, value);
    return expect(saveCoursesAction(data)).rejects.toThrow("Redirect to /settings");
  };

  beforeAll(() => {
    const db = getDb();
    const semester = currentSemester()!;
    const faculty = db.insert(faculties).values({ slug: "eng", name: "Engineering" }).returning().get();
    const spec = db.insert(specializations).values({ name: "Software", slug: "sw", degree: "bachelor", facultyId: faculty.id }).returning().get();
    const group = db.insert(groups).values({ specializationId: spec.id, year: 1, name: "1.1" }).returning().get();
    courseId = db.insert(courses).values({ key: "prog", name: "Programming", facultyId: faculty.id, semesterId: semester.id }).returning().get().id;
    [slot] = [2, 4].map((day) => {
      const id = db.insert(entries).values({ key: `lab-${day}`, courseId, kind: "lab", day, startMin: 600, endMin: 720,
        semesterId: semester.id, rawText: "lab", isSlotOption: true }).returning().get().id;
      db.insert(entryGroups).values({ entryId: id, groupId: group.id }).run();
      return id;
    });
    student = db.insert(users).values({ id: "student", name: "Ana", email: "a@example.org", passwordHash: "x", feedToken: "s",
      facultyId: faculty.id, specializationId: spec.id, year: 1, groupId: group.id, onboardedAt: "2026-11-21T12:00:00Z" }).returning().get();
  });
  beforeEach(() => { vi.mocked(requireUser).mockResolvedValue(student); });

  it("keeps a followed course's lab time as picked", async () => {
    await submit({ returnTo: "/settings", [`slot-${courseId}`]: String(slot) });
    expect(pick()).toMatchObject({ enrolled: true, slotEntryId: slot });
  });

  it("stays removed, with its lab time, when the course choices are saved again", async () => {
    getDb().update(userCourses).set({ enrolled: false }).where(eq(userCourses.userId, "student")).run();
    const choices = courseChoices(student, currentSemester()!);
    const form = renderToStaticMarkup(createElement(CourseChoicesForm, { choices, returnTo: "/" }));
    expect(form).not.toContain(`slot-${courseId}`);
    await submit({ returnTo: "/settings" });
    expect(pick()).toMatchObject({ enrolled: false, slotEntryId: slot });
  });
});

describe("a weekly personal event", () => {
  it("repeats on the weekday of the date picked first", async () => {
    const request = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", request);
    const view = mount(PersonalEventDialog, { defaultDate: "2027-03-08", onClose: vi.fn() });
    const date = () => view.get((e) => e.type === "input" && e.props.type === "date");
    view.fire(date(), "onChange", { target: { value: "2027-03-11" } });
    view.render();
    // A half-typed date gives an empty value, which names no weekday.
    view.fire(date(), "onChange", { target: { value: "" } });
    view.render();
    view.fire(view.get(button(m.calendar.personal.weekly)), "onClick");
    view.render();
    expect(view.get((e) => e.type === "select").props.value).toBe(4);
    await view.fire(view.get((e) => e.type === "form"), "onSubmit", { preventDefault: () => {} });
    const [, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({ action: "addPersonal", day: 4 });
  });
});

describe("changing a class from its dialog", () => {
  const props = () => ({ event: event({ entryId: 5, kind: "lab" }), onHidden: vi.fn(), onClose: vi.fn() });

  it("refreshes the cards the server renders", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
    const view = mount(EventDialog, props());
    await view.fire(view.get(button(m.calendar.event.hide)), "onClick");
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it("says in the interface language that the server could not be reached", async () => {
    vi.stubGlobal("fetch", vi.fn(offline));
    const view = mount(EventDialog, props());
    await view.fire(view.get(button(m.calendar.event.hide)), "onClick");
    view.render();
    expect(text(view.get((e) => e.props.role === "alert"))).toBe(m.common.status.offline);
    expect(router.refresh).not.toHaveBeenCalled();
  });
});

describe("forms that keep their choices after a refusal", () => {
  it.each([
    ["sponsored event", () => mount(SponsoredComposer, { id: "draft", faculties: [], today: "2027-03-08" })],
    ["study profile", () => mount(ProfilePicker, {
      data: { faculties: [], specializations: [], groups: [] },
      initial: { facultyId: null, specializationId: null, year: null, groupId: null }, action: vi.fn(),
    })],
  ])("stops React resetting the %s form", (_name, show) => {
    const view = show();
    const preventDefault = vi.fn();
    view.fire(view.get((e) => e.type === "form"), "onReset", { preventDefault });
    expect(preventDefault).toHaveBeenCalled();
  });
});

describe("the calendar", () => {
  const show = (events: CalEvent[] = []) => mount(Calendar, {
    initialEvents: events, initialHolidays: [], initialFrom: "2027-03-08", initialTo: "2027-03-14", initialWeek: 3,
    today: "2027-03-09", hasGroup: true,
  });

  it("shows a failed load only over the dates that failed", async () => {
    vi.stubGlobal("fetch", vi.fn(offline));
    const view = show();
    const alert = () => view.find((e) => e.props.role === "alert");
    view.fire(view.get(labelled(m.calendar.toolbar.next)), "onClick");
    view.render();
    await settle();
    view.render();
    expect(text(alert())).toBe(m.common.status.offline);
    view.fire(view.get(labelled(m.calendar.toolbar.previous)), "onClick");
    view.render();
    expect(alert()).toBeUndefined();
  });

  it("moves today's highlight on when a tab is resumed after midnight", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-09T21:58:00Z"));
    vi.stubGlobal("fetch", vi.fn(offline));
    const view = show();
    const highlighted = (date: string) => String(view.get((e) => e.type === "button" && e.key === date).props.className).includes("text-brand-700");
    expect(highlighted("2027-03-09")).toBe(true);
    vi.setSystemTime(new Date("2027-03-09T22:03:00Z"));
    document.dispatchEvent(new Event("visibilitychange"));
    view.render();
    expect([highlighted("2027-03-09"), highlighted("2027-03-10")]).toEqual([false, true]);
    expect(view.get((e) => typeof e.type === "function" && e.type.name === "WeekAgenda").props.today).toBe("2027-03-10");
  });

  it("gives an all-day entry no start time in the month view", () => {
    vi.stubGlobal("fetch", vi.fn(offline));
    const view = show([allDay({ id: "trip", title: "Field trip", date: "2027-03-10" }), event({ date: "2027-03-11" })]);
    view.fire(view.get(button(m.calendar.toolbar.views.month)), "onClick");
    view.render();
    const month = renderToStaticMarkup(view.get((e) => typeof e.type === "function" && e.type.name === "MonthGrid"));
    expect(month).toContain(">Field trip</span>");
    expect(month).not.toContain("00:00");
    expect(month).toContain("10:00 Algorithms");
  });
});

describe("the chat with Poli", () => {
  const tr = m.assistant;
  const reply = () => new Response([
    { type: "text", text: "Which one?" },
    { type: "done", engine: "claude", choices: [{ label: "A", reply: "A" }] },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  let answer = deferred<Response>();
  let transcript = deferred<Response>();
  let engine = "claude";
  const request = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/assistant/transcribe") return transcript.promise;
    if (init?.method === "POST") return answer.promise;
    return Response.json({ messages: [], engine });
  });
  const asked = () => request.mock.calls.filter(([url, init]) => url === "/api/assistant" && init?.method === "POST");

  beforeEach(() => {
    answer = deferred<Response>();
    transcript = deferred<Response>();
    engine = "claude";
    vi.stubGlobal("fetch", request);
  });

  async function chat() {
    const view = mount(Assistant, { open: true });
    await settle();
    view.render();
    const talk = async () => {
      view.fire(view.get(labelled(tr.input.talk)), "onClick");
      await settle();
      view.render();
    };
    const close = () => view.render({ open: false });
    return { ...view, talk, close };
  }

  it("is told when the panel is closed", () => {
    const view = mount(PoliChat, {});
    expect(view.get((e) => e.type === Assistant).props.open).toBe(false);
  });

  it("closes the microphone with the panel and sends nothing it heard", async () => {
    const view = await chat();
    await view.talk();
    recognitions[0].hear("move my lab");
    view.close();
    await settle();
    expect(recognitions[0].abort).toHaveBeenCalled();
    expect(asked()).toHaveLength(0);
  });

  it("neither reads a late reply aloud nor listens again once closed", async () => {
    const view = await chat();
    await view.talk();
    recognitions[0].hear("when am I free");
    recognitions[0].onend?.();
    view.render();
    view.close();
    answer.resolve(reply());
    await settle();
    expect(asked()).toHaveLength(1);
    expect(synth.speak).not.toHaveBeenCalled();
    expect(recognitions).toHaveLength(1);
  });

  it("reads the same reply aloud while open", async () => {
    const view = await chat();
    await view.talk();
    recognitions[0].hear("when am I free");
    recognitions[0].onend?.();
    answer.resolve(reply());
    await settle();
    expect(synth.speak).toHaveBeenCalledOnce();
  });

  it("drops a microphone that opens after the panel was closed, and opens only one at a time", async () => {
    engine = "gemini";
    const opening = deferred<Recording>();
    vi.mocked(startRecording).mockReturnValue(opening.promise);
    const view = await chat();
    await view.talk();
    await view.talk();
    expect(startRecording).toHaveBeenCalledOnce();
    view.close();
    const recording = { stop: vi.fn(), cancel: vi.fn(), autoStops: true };
    opening.resolve(recording);
    await settle();
    expect(recording.cancel).toHaveBeenCalled();
  });

  it("leaves a question still being transcribed unsent, in the box", async () => {
    engine = "gemini";
    let heard: (audio: Blob) => unknown = () => {};
    vi.mocked(startRecording).mockImplementation(async (done) => {
      heard = (audio) => done(audio, "silence");
      return { stop: vi.fn(), cancel: vi.fn(), autoStops: true };
    });
    const view = await chat();
    await view.talk();
    heard(new Blob(["sound"], { type: "audio/webm" }));
    view.close();
    transcript.resolve(Response.json({ text: "da" }));
    await settle();
    view.render();
    expect(asked()).toHaveLength(0);
    expect(view.get((e) => e.type === "textarea").props.value).toBe("da");
  });

  it("asks before clearing a chat that only looks empty", async () => {
    const view = await chat();
    await view.fire(view.get((e) => e.props.title === tr.clearTitle), "onClick");
    expect(confirm).toHaveBeenCalledWith(tr.clearConfirm);
    expect(request.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
  });
});

describe("a meeting's start typed outside the free window", () => {
  const today = "2027-03-08";
  function show(date: string) {
    const form = mount(BookingForm, {
      slots: [{ date, startMin: 14 * 60, endMin: 18 * 60 }], range: { from: today, to: "2027-03-14" }, contactIds: [],
      asOf: { date: today, minutes: 600 },
    });
    const time = form.get((e) => typeof e.type === "function" && e.type.name === "BookingTime");
    const view = mount(time.type as (props: object) => ReactNode, time.props);
    const input = (name: string) => view.get((e) => e.type === "input" && e.props.name === name);
    const type = (value: string) => {
      view.fire(input("start"), "onChange", { target: { value } });
      view.render();
    };
    const alert = () => view.find((e) => e.props.role === "alert");
    return { input, type, alert };
  }
  const message = m.contacts.booking.startOutside("14:00–18:00");

  it.each(["18:00", "22:00", "09:00"])("says what is wrong once, with no limit that cannot be met: %s", (start) => {
    const { input, type, alert } = show("2027-03-10");
    type(start);
    expect(text(alert())).toBe(message);
    expect(input("duration").props.max).toBeUndefined();
    const field = { setCustomValidity: vi.fn() };
    (input("start").props.ref as (element: typeof field) => void)(field);
    expect(field.setCustomValidity).toHaveBeenCalledWith(message);
  });

  it("gives no latest reply before the earliest one for a time already past", () => {
    const { input, type } = show(today);
    type("08:00");
    expect(input("deadline").props.max).toBeUndefined();
  });

  it("limits the duration to what is left of the window", () => {
    const { input, type, alert } = show("2027-03-10");
    type("17:30");
    expect(alert()).toBeUndefined();
    expect(input("duration").props.max).toBe(30);
    expect(input("deadline").props.max).toBe("2027-03-10T17:30");
  });
});
