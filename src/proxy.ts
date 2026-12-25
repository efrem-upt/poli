import { NextResponse, type NextRequest } from "next/server";

/**
 * Refuses a change that another site asks a signed-in browser to make. A page on a sibling
 * subdomain counts as the same site, so its requests carry the session cookie. Requests
 * without the header do not come from a current browser, and reads change nothing.
 */
function guardApi(request: NextRequest) {
  const site = request.headers.get("sec-fetch-site");
  if (["GET", "HEAD", "OPTIONS"].includes(request.method) || !site || site === "same-origin" || site === "none") {
    return NextResponse.next();
  }
  return new NextResponse(null, { status: 403 });
}

/**
 * The home address serves two audiences: signed-in students get their calendar, and
 * everyone else the public welcome page. Only the presence of the session cookie is
 * checked here; the pages themselves verify it.
 */
export function proxy(request: NextRequest) {
  if (request.nextUrl.pathname !== "/") return guardApi(request);
  if (request.cookies.has("upt_session")) return NextResponse.next();
  return NextResponse.rewrite(new URL("/welcome", request.url));
}

export const config = { matcher: ["/", "/api/:path*"] };
