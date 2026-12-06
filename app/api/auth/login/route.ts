import { NextResponse } from "next/server";
import {
  createSessionToken,
  isAuthConfigured,
  sessionCookieOptions,
  SESSION_COOKIE,
  verifyPassword,
} from "@/lib/team-auth";

const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60 * 1000;
/** Best-effort per instance (serverless): cukup untuk menghambat tebakan beruntun. */
const failures = new Map<string, { count: number; resetAt: number }>();

function clientKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  return forwarded?.split(",")[0]?.trim() || "unknown";
}

function retryAfterSeconds(key: string): number {
  const entry = failures.get(key);
  if (!entry) return 0;
  if (entry.resetAt <= Date.now()) {
    failures.delete(key);
    return 0;
  }
  return entry.count >= MAX_FAILURES
    ? Math.ceil((entry.resetAt - Date.now()) / 1000)
    : 0;
}

function recordFailure(key: string): void {
  const now = Date.now();
  const entry = failures.get(key);
  if (!entry || entry.resetAt <= now) {
    failures.set(key, { count: 1, resetAt: now + WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!isAuthConfigured()) {
    return NextResponse.json(
      {
        error:
          "APP_PASSWORD belum dikonfigurasi. Set di environment lalu restart/redeploy.",
      },
      { status: 503 }
    );
  }

  const key = clientKey(request);
  const wait = retryAfterSeconds(key);
  if (wait > 0) {
    return NextResponse.json(
      { error: `Terlalu banyak percobaan. Coba lagi dalam ${Math.ceil(wait / 60)} menit.` },
      { status: 429, headers: { "Retry-After": String(wait) } }
    );
  }

  let password = "";
  try {
    const body = (await request.json()) as { password?: unknown };
    password = typeof body.password === "string" ? body.password : "";
  } catch {
    return NextResponse.json({ error: "Body JSON tidak valid." }, { status: 400 });
  }

  if (!password) {
    return NextResponse.json({ error: "Password wajib diisi." }, { status: 400 });
  }

  if (!verifyPassword(password)) {
    recordFailure(key);
    return NextResponse.json({ error: "Password salah." }, { status: 401 });
  }

  failures.delete(key);
  const token = await createSessionToken();
  const response = NextResponse.json({ ok: true });
  response.cookies.set(SESSION_COOKIE, token, sessionCookieOptions());
  return response;
}
