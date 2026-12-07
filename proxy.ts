import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'

// Auth gate for the whole app (Next 16 "proxy" — the renamed middleware).
// No valid Supabase session -> bounced to /login. Uses the anon key (not
// service-role): this only validates the session cookie, it never reads data.
// The /api/* routes are excluded in `config.matcher` below so the GitHub
// webhook (HMAC-signed) and MCP endpoint keep working — external callers can't
// "log in" and carry their own auth.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export async function proxy(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  // getUser() revalidates the token against Supabase auth — not just decoding
  // the cookie. This is the actual gate.
  const {
    data: { user },
  } = await supabase.auth.getUser()

  const isLoginRoute = request.nextUrl.pathname === '/login'

  // Not signed in and trying to reach anything but the login page -> redirect in.
  if (!user && !isLoginRoute) {
    const url = request.nextUrl.clone()
    url.pathname = '/login'
    return NextResponse.redirect(url)
  }

  // Already signed in but sitting on /login -> send to the dashboard.
  if (user && isLoginRoute) {
    const url = request.nextUrl.clone()
    url.pathname = '/'
    return NextResponse.redirect(url)
  }

  // Owner boundary: every protected page request must come from the owner (single-operator app, and
  // dashboard pages read with the service role). A signed-in non-owner is signed out here and sent to /login, so they are
  // never left stuck behind a 404. An unset owner id stays a plain 404 and signs nobody out (that would lock the owner out on a config mistake).
  if (user && !isLoginRoute) {
    // Normalize both sides (a stray newline or uppercase in the env value must not sign the owner out). A value that is not a UUID counts as unconfigured.
    const ownerId = process.env.MC_OWNER_USER_ID?.trim().toLowerCase()
    if (!ownerId || !UUID.test(ownerId)) {
      console.error('[proxy] MC_OWNER_USER_ID is not configured or not a UUID; protected pages return 404')
      return new NextResponse('Not found', { status: 404 })
    }
    if (user.id.toLowerCase() !== ownerId) {
      // signOut does not throw on an outage: it returns { error } and leaves the cookies in place. Redirecting then would loop
      // (/login sends a still-signed-in user to /), so any failure fails closed to 404.
      try {
        const { error } = await supabase.auth.signOut({ scope: 'local' }) // setAll above writes the cleared auth cookies onto supabaseResponse
        if (error) throw error
      } catch (err) {
        console.error('[proxy] non-owner sign-out failed; returning 404', err)
        return new NextResponse('Not found', { status: 404 }) // still never renders a protected page, and no redirect loop
      }
      const url = request.nextUrl.clone()
      url.pathname = '/login'
      url.search = '?error=not_owner'
      const redirect = NextResponse.redirect(url)
      supabaseResponse.cookies.getAll().forEach(c => redirect.cookies.set(c))
      return redirect
    }
  }

  // IMPORTANT: return supabaseResponse so any refreshed auth cookies are kept.
  return supabaseResponse
}

export const config = {
  matcher: [
    // Run on everything EXCEPT routes that carry their own auth or are public by
    // design — /api/* (own auth), the OAuth facade (/oauth/* + /.well-known/*,
    // which enforce OAuth 2.1/PKCE themselves and must be reachable without a
    // dashboard login) — plus Next internals and static assets.
    '/((?!api|oauth|\\.well-known|_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)',
  ],
}
