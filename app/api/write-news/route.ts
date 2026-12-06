import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api-error";
import { generateNewsArticle, type NewsWriterInput } from "@/lib/gemini";
import { ROUTE_HARD_BUDGET_MS } from "@/lib/runtime";
import type { ApiErrorBody } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const TONES = new Set(["formal", "santai", "tegas"]);

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export async function POST(request: Request) {
  const deadlineMs = Date.now() + ROUTE_HARD_BUDGET_MS;
  try {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json(
        { error: "Body JSON tidak valid." } satisfies ApiErrorBody,
        { status: 400 }
      );
    }

    const input: NewsWriterInput = {
      what: str(body.what),
      who: str(body.who),
      when: str(body.when),
      where: str(body.where),
      why: str(body.why),
      how: str(body.how),
      extra: str(body.extra),
      tone: TONES.has(str(body.tone))
        ? (body.tone as NewsWriterInput["tone"])
        : "formal",
      words: Number(body.words) || 300,
    };

    const article = await generateNewsArticle(input, deadlineMs);
    return NextResponse.json(article);
  } catch (error) {
    return jsonError(error);
  }
}
