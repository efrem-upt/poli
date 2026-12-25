import { load } from "cheerio";
import { jsx } from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import CampusRoute from "@/app/(app)/campus/page";
import { POST } from "@/app/api/campus/routes/route";
import { Journey } from "@/components/campus/Journey";
import { getDb } from "@/db";
import { faculties } from "@/db/schema";
import { LocaleProvider } from "@/i18n/client";
import { messages } from "@/i18n/messages";
import { getLocale, getT } from "@/i18n/server";
import { getUser, requireOnboardedUser, type User } from "@/lib/auth";
import { mediaFile, qrCode } from "@/lib/campuspath/client";
import { pickByHint } from "@/lib/campuspath/links";
import type { Classroom, Route, Step } from "@/lib/campuspath/types";

vi.mock("@/lib/auth", async (load) => ({ ...(await load<typeof import("@/lib/auth")>()), getUser: vi.fn(), requireOnboardedUser: vi.fn() }));
vi.mock("@/i18n/server", async (load) => ({ ...(await load<typeof import("@/i18n/server")>()), getLocale: vi.fn(), getT: vi.fn() }));

/** Records what the QR call asks of each protocol, and answers with a picture. */
const qrRequests = vi.hoisted(() => {
  const sent: { protocol: string; options: Record<string, unknown> }[] = [];
  const request = (protocol: string) => (options: Record<string, unknown>, onResponse: (res: unknown) => void) => {
    sent.push({ protocol, options });
    const listeners: Record<string, (chunk?: Buffer) => void> = {};
    return {
      on: () => {},
      end: () => {
        onResponse({ statusCode: 200, headers: { "content-type": "image/svg+xml" }, on: (event: string, listener: (chunk?: Buffer) => void) => (listeners[event] = listener) });
        listeners.data?.(Buffer.from("<svg/>"));
        listeners.end?.();
      },
    };
  };
  return { sent, http: request("http"), https: request("https") };
});
vi.mock("node:http", async (load) => ({ ...(await load<typeof import("node:http")>()), request: qrRequests.http }));
vi.mock("node:https", async (load) => ({ ...(await load<typeof import("node:https")>()), request: qrRequests.https }));

let student: User;

beforeAll(() => {
  vi.stubEnv("DATABASE_PATH", ":memory:");
  const faculty = getDb().insert(faculties)
    .values({ name: "Facultatea de Automatică și Calculatoare", slug: "ac", shortName: "AC", lat: 45.7474, lng: 21.2262 })
    .returning().get();
  student = { id: "student", facultyId: faculty.id, role: "student" } as User;
});

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubEnv("CAMPUSPATH_URL", "http://campuspath.test");
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(getUser).mockResolvedValue(student);
  vi.mocked(requireOnboardedUser).mockResolvedValue(student as Awaited<ReturnType<typeof requireOnboardedUser>>);
  vi.mocked(getLocale).mockResolvedValue("en");
  vi.mocked(getT).mockResolvedValue(messages.en);
});
afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  qrRequests.sent.length = 0;
});
afterAll(() => vi.unstubAllEnvs());

/** A classroom as the service sends it; only the id places it. */
function room(id: string, code: string, name = code): Classroom {
  return {
    index: `room:${id}`, code, name, label: name, area: "as the service words it", faculties: [], level: null,
    coverage: "unmapped", reach: "none", checkpoint: null, checkpointName: null, thumb: null, url: null, aliases: [], sources: [],
  };
}

const unmapped = (destination: Classroom): Route => ({ steps: [], duration: 0, lang: "en", coverage: "unmapped", destination, video: null });

async function plan(body: Record<string, unknown>, answer: unknown, status = 200) {
  fetchMock.mockResolvedValueOnce(Response.json(answer, { status }));
  const response = await POST(new Request("http://app.test/api/campus/routes", { method: "POST", body: JSON.stringify(body) }));
  expect(response.status).toBe(200);
  return (await response.json()) as { building: { name: string } | null };
}

const ELECTRO = "Clădirea Electro (AC, ETcTI, IEE)";

describe("the building of a room without an indoor route", () => {
  it("is not guessed from the room's code or name when the catalogue has not confirmed one", async () => {
    // "A326" also fits Electro's room numbering, which an AC student's rules would apply.
    for (const destination of [room("ct-orar-a326", "A326"), room("sc-orar-a214", "A214")]) {
      expect((await plan({ prompt: destination.code }, unmapped(destination))).building).toBeNull();
    }
    // The building the timetable names is all there is for such a room.
    const named = await plan({ prompt: "A326", hint: "Facultatea de Construcții" }, unmapped(room("ct-orar-a326", "A326")));
    expect(named.building?.name).toBe("Facultatea de Construcții");
  });

  it("is the catalogue's site, not a word in the room's name or a building named before the choice", async () => {
    const lab = room("imf-tehnologia-constructiei-de-masini", "", "Tehnologia construcției de mașini");
    expect((await plan({ prompt: "", destination: lab.index }, unmapped(lab))).building?.name).toBe("Clădirea SPM");
    const picked = await plan({ prompt: "A110", hint: ELECTRO }, unmapped(room("chimie-a110", "A110")));
    expect(picked.building?.name).toBe("Facultatea de Chimie (inclusiv Chimie Parc)");
    // The Hunedoara campus is nobody's building but its own faculty's.
    expect((await plan({ prompt: "A15" }, unmapped(room("hunedoara-a15", "A15")))).building).toBeNull();
  });

  it("still comes from the request when the service only asks a question", async () => {
    const answer = { field: "destination", key: "ask.unknown", message: "Not among the rooms.", options: [], needsChoice: false };
    expect((await plan({ prompt: "B491" }, answer, 422)).building?.name).toBe(ELECTRO);
  });

  it("is not read from the code of a link that pins the classroom", async () => {
    const opened = async (search: Record<string, string>) =>
      ((await CampusRoute({ params: Promise.resolve({}), searchParams: Promise.resolve(search) })).props as { timetablePlace: { name: string } | null }).timetablePlace;
    expect((await opened({ to: "A326" }))?.name).toBe(ELECTRO);
    expect(await opened({ to: "A326", dest: "room:ct-orar-a326" })).toBeNull();
    expect((await opened({ to: "A326", dest: "room:ct-orar-a326", building: "Facultatea de Construcții" }))?.name).toBe("Facultatea de Construcții");
  });
});

describe("a faculty hint", () => {
  it("does not count 'Inginerie' alone as a match", () => {
    const chimie = { ...room("chimie-c303", "C303"), area: "Chimie · Bd. Vasile Pârvan 6", faculties: ["Inginerie Chimică"] };
    const constructii = { ...room("constructii-c303", "C303"), area: "Construcții · Str. Traian Lalescu 2A", faculties: ["Științe ale Comunicării"] };
    const electrical = "Facultatea de Inginerie Electrică și Energetică";
    expect(pickByHint([chimie, constructii], electrical)).toBeNull();
    const electro = { ...room("electro-c303", "C303"), area: "Electro · Bd. Vasile Pârvan 2", faculties: ["Inginerie Electrică și Energetică"] };
    expect(pickByHint([chimie, electro], electrical)?.index).toBe("room:electro-c303");
    expect(pickByHint([chimie, electro], "Facultatea de Inginerie Hunedoara")).toBeNull();
  });
});

describe("the QR code's call to the service", () => {
  const ask = () => qrCode({ link: "https://app.example.com/campus?to=B419", format: "svg", host: "app.example.com" });

  it("speaks TLS to an https service, checking the service's certificate", async () => {
    vi.stubEnv("CAMPUSPATH_URL", "https://campus.example.com");
    expect((await ask()).body.toString()).toBe("<svg/>");
    vi.stubEnv("CAMPUSPATH_URL", "https://10.0.0.5:8443/walks");
    await ask();
    expect(qrRequests.sent.map((r) => r.protocol)).toEqual(["https", "https"]);
    expect(qrRequests.sent[0].options).toMatchObject({ hostname: "campus.example.com", port: 443, servername: "campus.example.com", headers: { Host: "app.example.com" } });
    // An address is not a TLS server name.
    expect(qrRequests.sent[1].options).toMatchObject({ port: "8443", servername: "", path: expect.stringMatching(/^\/walks\/api\/qr\?/) });
  });

  it("keeps plain HTTP for the managed service", async () => {
    vi.stubEnv("CAMPUSPATH_URL", "http://127.0.0.1:8765");
    await ask();
    expect(qrRequests.sent).toMatchObject([{ protocol: "http", options: { port: "8765" } }]);
  });
});

describe("the media proxy", () => {
  const KEY = "2096d2c5366c9e70453ee895";

  it("lets the browser keep the file, never an error", async () => {
    const cached = async (status: number) => {
      fetchMock.mockResolvedValueOnce(new Response(status === 304 ? null : "x", { status }));
      return (await mediaFile(KEY, "mp4", new Headers())).headers.get("Cache-Control");
    };
    for (const status of [200, 206, 304]) expect(await cached(status)).toBe("private, max-age=86400");
    for (const status of [404, 416, 500]) expect(await cached(status)).toBe("no-store");
  });
});

describe("the map to the entrance", () => {
  const step = (index: number, name: string, extra: Partial<Step> = {}): Step => ({
    index, name, label: name, area: "AC", floor: null, named: true, thumb: null, url: "", time: 0,
    instruction: "", arrivalYaw: null, yaw: 0, pitch: 0, kind: "walk", ...extra,
  });
  const walk: Route = {
    steps: [step(357, "Construcții", { pin: { lat: 45.7456, lon: 21.2299, name: "Construcții" } }), step(389, "Stair landing")],
    duration: 6, lang: "en", video: null,
  };
  const shown = (route: Route) => load(renderToStaticMarkup(jsx(LocaleProvider, { locale: "en", children: jsx(Journey, {
    route, context: {}, mapsKey: null, onStartElsewhere: () => {}, children: null,
  }) }))).text();

  it("calls an entrance the closest one only when the planner chose it", () => {
    const t = messages.en.campus;
    const chosen = shown(walk);
    expect(chosen).toContain(t.journey.entrance("Construcții"));
    expect(chosen).not.toContain(t.journey.entranceHint);
    expect(chosen).not.toContain(t.lost.mapHint);
    expect(shown({ ...walk, automatic: true })).toContain(t.journey.entranceHint);
  });
});
