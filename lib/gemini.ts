import {
  GoogleGenerativeAI,
  type GenerationConfig,
} from "@google/generative-ai";
import {
  DEFAULT_PARAGRAPH_COUNT,
  normalizeParagraphCount,
  type ParagraphCount,
} from "@/lib/paragraph-count";
import { isVercel, SUMMARIZE_BUDGET_MS } from "@/lib/runtime";
import {
  resolveMotionPacing,
  type MotionPacing,
} from "@/lib/motion-brief";
import type {
  FreeDesignCopyResult,
  FreeDesignCopyTone,
  MotionCopyResult,
  MotionNarrationLine,
  SummarizeResult,
} from "@/lib/types";

const MAX_TEXT_CHARS = isVercel ? 8_000 : 12_000;
const MIN_HASHTAGS = 5;
const MAX_HASHTAGS = 12;
/** Di Vercel retry panjang = 504 FUNCTION_INVOCATION_TIMEOUT. */
const MAX_ATTEMPTS_PER_MODEL = isVercel ? 2 : 3;
/** Timeout per panggilan; thinking model sering >15s saat padat. */
const PER_CALL_TIMEOUT_MS = isVercel ? 22_000 : 45_000;

/**
 * Urutan model: lite dulu (lebih stabil saat high-demand), lalu 3.6.
 * Hindari 3.8 sebagai default (sering overload → retry lama).
 * Override dengan GEMINI_MODEL di env (tetap dicoba pertama).
 */
const MODEL_CANDIDATES = [
  process.env.GEMINI_MODEL?.trim(),
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.6-flash",
  ...(isVercel ? [] : ["gemini-3.8-flash"]),
].filter((id, index, arr): id is string => Boolean(id) && arr.indexOf(id) === index);

type GeminiGenerationConfig = {
  temperature: number;
  responseMimeType: "application/json";
  maxOutputTokens?: number;
  /** Diteruskan ke REST API (SDK lama belum mengetik field ini). */
  thinkingConfig?: { thinkingLevel: "minimal" | "low" };
};

/**
 * Gemini 3.x selalu thinking. Flash-lite default sudah minimal — jangan override
 * (beberapa model menolak thinkingLevel yang tidak didukung → 400).
 * Untuk 3.6/3.8 turunkan dari default medium ke low agar lebih cepat.
 */
function buildGenerationConfig(
  modelId: string,
  temperature: number
): GenerationConfig {
  const config: GeminiGenerationConfig = {
    temperature,
    responseMimeType: "application/json",
    maxOutputTokens: 4_096,
  };

  if (/gemini-3\./i.test(modelId) && !/flash-lite/i.test(modelId)) {
    config.thinkingConfig = { thinkingLevel: "low" };
  }

  // SDK lama belum mengetik thinkingConfig; REST API Gemini 3 menerimanya.
  return config as unknown as GenerationConfig;
}

function getApiKey(): string {
  const key = process.env.GEMINI_API_KEY;
  if (!key || !key.trim()) {
    throw Object.assign(
      new Error("GEMINI_API_KEY belum dikonfigurasi di environment."),
      { status: 503 }
    );
  }
  return key.trim();
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
  return JSON.parse(candidate) as unknown;
}

function normalizeHashtag(tag: string): string | null {
  const cleaned = tag.trim().replace(/\s+/g, "");
  if (!cleaned) return null;
  const withHash = cleaned.startsWith("#") ? cleaned : `#${cleaned}`;
  if (!/^#[\p{L}\p{N}_]+$/u.test(withHash)) return null;
  return withHash;
}

/** Ambil string poin dari berbagai bentuk respons Gemini. */
function coercePointStrings(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        if (typeof item === "string") return item.replace(/\s+/g, " ").trim();
        if (!item || typeof item !== "object") return "";
        const record = item as {
          text?: unknown;
          point?: unknown;
          summary?: unknown;
          onScreen?: unknown;
          vo?: unknown;
          content?: unknown;
        };
        for (const key of [
          "text",
          "point",
          "summary",
          "onScreen",
          "vo",
          "content",
        ] as const) {
          const value = record[key];
          if (typeof value === "string" && value.trim()) {
            return value.replace(/\s+/g, " ").trim();
          }
        }
        return "";
      })
      .filter((p) => p.length > 0);
  }

  if (typeof raw === "string" && raw.trim()) {
    return raw
      .split(/\n+/)
      .map((line) => line.replace(/^[-*•\d.)\s]+/, "").trim())
      .filter((line) => line.length > 0);
  }

  return [];
}

function fitPointsToCount(
  points: string[],
  count: ParagraphCount,
  fallbacks: string[] = []
): string[] {
  const merged: string[] = [];
  for (const point of [...points, ...fallbacks]) {
    const clean = point.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    if (merged.some((existing) => existing === clean)) continue;
    merged.push(clean);
    if (merged.length >= count) break;
  }

  if (merged.length === 0) {
    throw new Error(
      `Jumlah paragraf ringkasan harus tepat ${count}.`
    );
  }

  // Jika kurang, pecah poin terpanjang / ulangi dengan sedikit variasi aman
  while (merged.length < count) {
    const source = merged[merged.length - 1];
    const parts = source.split(/(?<=[.!?])\s+/).filter((p) => p.trim().length > 12);
    if (parts.length >= 2 && merged.length + parts.length - 1 <= count + 2) {
      merged.pop();
      for (const part of parts) {
        if (merged.length >= count) break;
        merged.push(part.trim());
      }
      continue;
    }
    merged.push(source);
  }

  return merged.slice(0, count);
}

function validateSummarizePayload(
  value: unknown,
  paragraphCount: ParagraphCount,
  fallbackPoints: string[] = []
): SummarizeResult {
  if (!value || typeof value !== "object") {
    throw new Error("Respons Gemini bukan objek JSON.");
  }

  const record = value as {
    points?: unknown;
    caption?: unknown;
    hashtags?: unknown;
  };

  const points = fitPointsToCount(
    coercePointStrings(record.points),
    paragraphCount,
    fallbackPoints
  );

  const caption =
    typeof record.caption === "string" ? record.caption.trim() : "";
  if (caption.length < 20) {
    throw new Error("Caption terlalu pendek atau kosong.");
  }

  if (!Array.isArray(record.hashtags)) {
    throw new Error("Field hashtags tidak ditemukan.");
  }

  const hashtags = record.hashtags
    .filter((tag): tag is string => typeof tag === "string")
    .map(normalizeHashtag)
    .filter((tag): tag is string => Boolean(tag));

  const unique = [...new Set(hashtags)].slice(0, MAX_HASHTAGS);
  if (unique.length < MIN_HASHTAGS) {
    throw new Error(`Hashtag minimal ${MIN_HASHTAGS} buah.`);
  }

  // Highlight judul dipilih manual di UI (bukan Gemini)
  return { points, caption, hashtags: unique, titleHighlights: [] };
}

function geminiErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}

function isAuthGeminiError(error: unknown): boolean {
  const status = (error as { status?: number })?.status;
  if (status === 401 || status === 403) return true;
  return /API[_ ]?key|API_KEY_INVALID|PERMISSION_DENIED|not valid|401|403/i.test(
    geminiErrorMessage(error)
  );
}

function isCapacityGeminiError(error: unknown): boolean {
  const status = (error as { status?: number })?.status;
  if (status === 429 || status === 503) return true;
  return /503|429|high demand|unavailable|resource.?exhausted|overloaded|quota|try again later/i.test(
    geminiErrorMessage(error)
  );
}

function isTimeoutGeminiError(error: unknown): boolean {
  const status = (error as { status?: number })?.status;
  if (status === 504) return true;
  return /timeout|aborted|deadline|ETIMEDOUT|hang up/i.test(
    geminiErrorMessage(error)
  );
}

function isRetryableGeminiError(error: unknown): boolean {
  return isCapacityGeminiError(error) || isTimeoutGeminiError(error);
}

/** Respons JSON Gemini yang belum valid — boleh dicoba ulang. */
function isValidationGeminiError(error: unknown): boolean {
  return /paragraf|poin|Caption|Hashtag|Headline|JSON|Respons Gemini|hook|facts|outro|\.vo|onScreen|menggantung|Field |bukan objek/i.test(
    geminiErrorMessage(error)
  );
}

function shouldRetryGeminiAttempt(error: unknown): boolean {
  return isRetryableGeminiError(error) || isValidationGeminiError(error);
}

/**
 * Capacity/503: segera pindah model (retry di model yang sama sering sia-sia).
 * Validation/timeout: boleh retry di model yang sama.
 */
function maxAttemptsForError(error: unknown): number {
  if (isCapacityGeminiError(error)) return 1;
  return MAX_ATTEMPTS_PER_MODEL;
}

/**
 * GoogleGenerativeAIFetchError juga punya `.status` numerik.
 * Jangan rethrow mentah ke client — map ke pesan app yang jelas.
 */
function throwMappedGeminiFailure(
  lastError: unknown,
  options: {
    overloadedMessage: string;
    invalidMessage: string;
  }
): never {
  const message = geminiErrorMessage(lastError) || "Gagal memanggil Gemini.";

  if (isAuthGeminiError(lastError) || /API key|permission|401|403/i.test(message)) {
    throw Object.assign(
      new Error(
        "GEMINI_API_KEY tidak valid. Buat key baru di Google AI Studio (aistudio.google.com/apikey), tempel ke .env.local, lalu restart server."
      ),
      { status: 401 }
    );
  }

  if (isTimeoutGeminiError(lastError)) {
    throw Object.assign(
      new Error(
        "Gemini terlalu lama merespons. Coba lagi sebentar, atau pakai model lebih ringan (GEMINI_MODEL=gemini-3.5-flash-lite)."
      ),
      { status: 504 }
    );
  }

  if (isCapacityGeminiError(lastError) || isRetryableGeminiError(lastError)) {
    throw Object.assign(new Error(options.overloadedMessage), {
      status: 503,
    });
  }

  const looksLikeValidation =
    /paragraf|poin|Caption|Hashtag|Headline|JSON|Respons Gemini|hook|facts|outro|\.vo|onScreen|menggantung/i.test(
      message
    );

  throw Object.assign(
    new Error(
      looksLikeValidation
        ? `Respons Gemini tidak valid: ${message}`
        : options.invalidMessage
    ),
    { status: 502 }
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function remainingMs(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

function buildPrompt(
  truncated: string,
  paragraphCount: ParagraphCount,
  title?: string
): string {
  const pointsExample = Array.from(
    { length: paragraphCount },
    (_, i) => `"p${i + 1}"`
  ).join(",");

  return [
    "Kamu adalah editor media sosial untuk carousel berita Instagram & Facebook.",
    "Dari teks berita, buat:",
    `1) TEPAT ${paragraphCount} paragraf ringkasan pendek Bahasa Indonesia untuk slide carousel.`,
    "   - Tiap paragraf maksimal 2 kalimat padat (~40–70 kata), faktual, tanpa emoji/numbering/markdown.",
    "2) Satu caption siap posting untuk Instagram/Facebook (Bahasa Indonesia).",
    "   - 2–4 kalimat menarik, jelas, boleh 1–2 emoji relevan (jangan berlebihan).",
    "   - Sertakan ajakan singkat (mis. swipe / simak carousel).",
    "   - Jangan cantumkan hashtag di dalam caption (hashtag terpisah).",
    "3) 5–12 hashtag relevan dengan topik artikel (campuran spesifik + umum).",
    "   - Format: diawali #, tanpa spasi, Bahasa Indonesia/Inggris yang wajar.",
    "",
    `Output HANYA JSON murni: {"points":[${pointsExample}],"caption":"...","hashtags":["#a","#b"]}`,
    `Array points HARUS berisi tepat ${paragraphCount} string.`,
    title ? `Judul: ${title}` : "",
    "Teks berita:",
    truncated,
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function generateWithModel(
  genAI: GoogleGenerativeAI,
  modelId: string,
  prompt: string,
  paragraphCount: ParagraphCount,
  deadline: number
): Promise<SummarizeResult> {
  const model = genAI.getGenerativeModel({
    model: modelId,
    generationConfig: buildGenerationConfig(modelId, 0.45),
  });

  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_MODEL; attempt += 1) {
    const left = remainingMs(deadline);
    if (left < 2_000) {
      throw Object.assign(
        new Error(
          "Waktu proses Gemini habis (batas Vercel). Coba lagi, atau set GEMINI_MODEL=gemini-3.5-flash-lite."
        ),
        { status: 504 }
      );
    }

    try {
      const result = await model.generateContent(prompt, {
        timeout: Math.min(PER_CALL_TIMEOUT_MS, left - 500),
      });
      const raw = result.response.text();
      const parsed = extractJsonObject(raw);
      return validateSummarizePayload(parsed, paragraphCount);
    } catch (error) {
      lastError = error;
      const maxAttempts = maxAttemptsForError(error);
      if (!shouldRetryGeminiAttempt(error) || attempt >= maxAttempts) {
        throw error;
      }
      const delay = Math.min(
        remainingMs(deadline) - 1_500,
        400 * 2 ** (attempt - 1) + Math.floor(Math.random() * 200)
      );
      if (delay < 200) throw error;
      await sleep(delay);
    }
  }

  throw lastError;
}

export async function summarizeArticle(
  text: string,
  title?: string,
  paragraphCountInput: number = DEFAULT_PARAGRAPH_COUNT
): Promise<SummarizeResult> {
  const paragraphCount = normalizeParagraphCount(paragraphCountInput);
  const apiKey = getApiKey();
  const truncated = text.slice(0, MAX_TEXT_CHARS);
  const genAI = new GoogleGenerativeAI(apiKey);
  const prompt = buildPrompt(truncated, paragraphCount, title);
  const deadline = Date.now() + SUMMARIZE_BUDGET_MS;

  let lastError: unknown;

  for (const modelId of MODEL_CANDIDATES) {
    if (remainingMs(deadline) < 2_000) break;
    try {
      return await generateWithModel(
        genAI,
        modelId,
        prompt,
        paragraphCount,
        deadline
      );
    } catch (error) {
      lastError = error;
      if (isAuthGeminiError(error)) {
        break;
      }
      if ((error as { status?: number }).status === 504) {
        if (remainingMs(deadline) < 3_000) throw error;
        continue;
      }
      // Coba model berikutnya untuk overload ATAU respons JSON yang belum valid
      if (!shouldRetryGeminiAttempt(error)) {
        break;
      }
    }
  }

  throwMappedGeminiFailure(lastError, {
    overloadedMessage:
      "Layanan Gemini sedang padat. Sudah dicoba beberapa model — coba lagi sebentar.",
    invalidMessage: "Gagal merangkum berita dengan Gemini.",
  });
}

type MotionCopyTone = "netral" | "santai" | "tegas";

function normalizeMotionTone(value: unknown): MotionCopyTone {
  if (value === "santai" || value === "tegas" || value === "netral") {
    return value;
  }
  return "netral";
}

function cleanNarrationLine(
  value: unknown,
  field: string
): MotionNarrationLine {
  if (!value || typeof value !== "object") {
    throw new Error(`Field ${field} tidak valid.`);
  }
  const record = value as { vo?: unknown; onScreen?: unknown };
  const vo = typeof record.vo === "string" ? record.vo.replace(/\s+/g, " ").trim() : "";
  const onScreen =
    typeof record.onScreen === "string"
      ? record.onScreen.replace(/\s+/g, " ").trim()
      : "";
  if (vo.length < 8) {
    throw new Error(`Field ${field}.vo terlalu pendek.`);
  }
  if (onScreen.length < 4) {
    throw new Error(`Field ${field}.onScreen terlalu pendek.`);
  }
  if (/…|\.\.\.$/.test(vo) || /,$/.test(vo)) {
    throw new Error(`Field ${field}.vo terasa menggantung / tidak lengkap.`);
  }
  const voClosed = /[.!?]$/.test(vo) ? vo : `${vo}.`;
  return { vo: voClosed, onScreen };
}

function validateMotionCopyPayload(
  value: unknown,
  factCount: ParagraphCount
): MotionCopyResult {
  if (!value || typeof value !== "object") {
    throw new Error("Respons Gemini bukan objek JSON.");
  }
  const record = value as {
    hook?: unknown;
    facts?: unknown;
    outro?: unknown;
  };
  const hook = cleanNarrationLine(record.hook, "hook");
  if (!Array.isArray(record.facts)) {
    throw new Error("Field facts tidak ditemukan.");
  }

  const rawFacts = record.facts.filter(
    (item) => item && typeof item === "object"
  );
  // Jika Gemini mengirim lebih banyak fakta (mis. 6 episode), ambil yang diminta
  if (rawFacts.length < factCount) {
    throw new Error(`Field facts harus berisi tepat ${factCount} item.`);
  }
  const facts = rawFacts
    .slice(0, factCount)
    .map((item, i) => cleanNarrationLine(item, `facts[${i}]`));
  const outro = cleanNarrationLine(record.outro, "outro");

  // points sering mismatch; isi dari facts.onScreen / vo bila perlu
  const summary = validateSummarizePayload(
    value,
    factCount,
    facts.map((f) => f.onScreen || f.vo)
  );

  return {
    ...summary,
    hook,
    facts,
    outro,
  };
}

function buildMotionCopyPrompt(input: {
  truncated: string;
  title?: string;
  tone: MotionCopyTone;
  cta: string;
  pacing: MotionPacing;
}): string {
  const { truncated, title, tone, cta, pacing } = input;
  const factCount = pacing.factCount;
  const factsExample = Array.from(
    { length: factCount },
    () => `{"vo":"...","onScreen":"..."}`
  ).join(",");
  const pointsExample = Array.from(
    { length: factCount },
    (_, i) => `"ringkasan ${i + 1}"`
  ).join(",");

  return [
    "Kamu adalah penulis naskah motion graphic berita + editor media sosial.",
    "Buat SEMUA teks berikut dalam Bahasa Indonesia dari artikel yang diberikan.",
    "",
    "A) Ringkasan & caption sosial (untuk panel caption IG/FB):",
    `1) TEPAT ${factCount} poin ringkasan faktual (tiap poin 1–2 kalimat lengkap, ~20–45 kata).`,
    "2) Satu caption siap posting IG/FB (2–4 kalimat, boleh 1–2 emoji, tanpa hashtag di dalam caption).",
    "3) 5–12 hashtag relevan (diawali #).",
    "",
    "B) Naskah motion graphic (untuk ElevenLabs + kartu video) — WAJIB kalimat lengkap, jangan potong di tengah klausa:",
    "4) hook:",
    "   - onScreen = judul berita PERSIS seperti yang diberikan (jangan dipotong).",
    `   - vo = 1–2 kalimat bicara natural (~${pacing.hookVoWords} kata) yang menyampaikan inti judul (boleh parafrase). Akhiri dengan titik.`,
    `5) facts: tepat ${factCount} item. Tiap item:`,
    `   - vo = 1–2 kalimat lengkap siap voiceover (~${pacing.factVoWords} kata). Faktual, selesai, tidak menggantung.`,
    "   - onScreen = frasa kartu padat (~6–14 kata) dengan makna utuh (bukan potongan klausa).",
    "6) outro:",
    `   - vo = ajakan natural berbasis CTA user: "${cta}" (~${pacing.outroVoWords} kata, 1 kalimat lengkap).`,
    "   - onScreen = CTA singkat untuk kartu akhir.",
    "",
    `Tone naskah: ${tone}.`,
    `Target durasi video: ${pacing.durationSec} detik.`,
    pacing.guidance,
    `Panjang TOTAL semua VO (hook + semua facts + outro) harus sekitar ${pacing.targetVoWordsMin}–${pacing.targetVoWordsMax} kata — sesuaikan dengan durasi, jangan terlalu pendek untuk durasi panjang.`,
    "Jangan pakai markdown, numbering, atau elipsis (…) di akhir kalimat VO.",
    "",
    `Output HANYA JSON murni: {"points":[${pointsExample}],"caption":"...","hashtags":["#a","#b"],"hook":{"vo":"...","onScreen":"..."},"facts":[${factsExample}],"outro":{"vo":"...","onScreen":"..."}}`,
    title ? `Judul berita (pakai PERSIS di hook.onScreen): ${title}` : "",
    "Teks berita:",
    truncated,
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function generateMotionCopyWithModel(
  genAI: GoogleGenerativeAI,
  modelId: string,
  prompt: string,
  factCount: ParagraphCount,
  deadline: number
): Promise<MotionCopyResult> {
  const model = genAI.getGenerativeModel({
    model: modelId,
    generationConfig: buildGenerationConfig(modelId, 0.4),
  });

  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_MODEL; attempt += 1) {
    const left = remainingMs(deadline);
    if (left < 2_000) {
      throw Object.assign(
        new Error(
          "Waktu proses Gemini habis (batas Vercel). Coba lagi, atau set GEMINI_MODEL=gemini-3.5-flash-lite."
        ),
        { status: 504 }
      );
    }

    try {
      const result = await model.generateContent(prompt, {
        timeout: Math.min(PER_CALL_TIMEOUT_MS, left - 500),
      });
      const raw = result.response.text();
      const parsed = extractJsonObject(raw);
      return validateMotionCopyPayload(parsed, factCount);
    } catch (error) {
      lastError = error;
      const maxAttempts = maxAttemptsForError(error);
      if (!shouldRetryGeminiAttempt(error) || attempt >= maxAttempts) {
        throw error;
      }
      const delay = Math.min(
        remainingMs(deadline) - 1_500,
        500 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250)
      );
      if (delay < 200) throw error;
      await sleep(delay);
    }
  }

  throw lastError;
}

export async function generateMotionCopy(input: {
  text: string;
  title?: string;
  tone?: MotionCopyTone | string;
  cta?: string;
  durationSec?: number;
  factCount?: number;
  /** Soft deadline absolut (ms epoch); default = sekarang + SUMMARIZE_BUDGET_MS. */
  deadlineMs?: number;
}): Promise<MotionCopyResult> {
  const text = input.text.trim();
  if (!text) {
    throw Object.assign(new Error("Teks berita kosong."), { status: 400 });
  }

  const tone = normalizeMotionTone(input.tone);
  const cta =
    (input.cta || "Ikuti untuk update berikutnya").trim() ||
    "Ikuti untuk update berikutnya";
  const durationSec = Math.max(8, Number(input.durationSec) || 15);
  const pacing = resolveMotionPacing(durationSec);
  const factCount = normalizeParagraphCount(
    input.factCount ?? pacing.factCount
  );
  const title = input.title?.trim() || undefined;
  const truncated = text.slice(0, MAX_TEXT_CHARS);
  const apiKey = getApiKey();
  const genAI = new GoogleGenerativeAI(apiKey);
  const prompt = buildMotionCopyPrompt({
    truncated,
    title,
    tone,
    cta,
    pacing: { ...pacing, factCount },
  });
  const defaultDeadline = Date.now() + SUMMARIZE_BUDGET_MS;
  const deadline =
    typeof input.deadlineMs === "number" && Number.isFinite(input.deadlineMs)
      ? Math.min(input.deadlineMs, defaultDeadline)
      : defaultDeadline;

  let lastError: unknown;

  for (const modelId of MODEL_CANDIDATES) {
    if (remainingMs(deadline) < 2_000) break;
    try {
      const copy = await generateMotionCopyWithModel(
        genAI,
        modelId,
        prompt,
        factCount,
        deadline
      );
      if (title) {
        copy.hook = {
          ...copy.hook,
          onScreen: title,
        };
      }
      return copy;
    } catch (error) {
      lastError = error;
      if (isAuthGeminiError(error)) {
        lastError = error;
        break;
      }
      if ((error as { status?: number }).status === 504) {
        // Timeout model: masih coba kandidat berikutnya jika ada sisa waktu
        if (remainingMs(deadline) < 3_000) throw error;
        continue;
      }
      if ((error as { status?: number }).status === 400) {
        lastError = error;
        break;
      }
      if (!shouldRetryGeminiAttempt(error)) {
        break;
      }
    }
  }

  throwMappedGeminiFailure(lastError, {
    overloadedMessage:
      "Layanan Gemini sedang padat. Sudah dicoba beberapa model — coba lagi sebentar.",
    invalidMessage: "Gagal membuat naskah Motion Graphic dengan Gemini.",
  });
}

const FREE_COPY_BRIEF_MAX = 500;

function normalizeFreeCopyTone(value: unknown): FreeDesignCopyTone {
  if (
    value === "formal" ||
    value === "santai" ||
    value === "promo" ||
    value === "natural"
  ) {
    return value;
  }
  return "natural";
}

function validateFreeDesignCopyPayload(value: unknown): FreeDesignCopyResult {
  if (!value || typeof value !== "object") {
    throw new Error("Respons Gemini bukan objek JSON.");
  }
  const record = value as { headline?: unknown; subtext?: unknown };
  const headline =
    typeof record.headline === "string" ? record.headline.trim() : "";
  if (headline.length < 4) {
    throw new Error("Headline terlalu pendek atau kosong.");
  }
  const subtext =
    typeof record.subtext === "string" ? record.subtext.trim() : "";
  return {
    headline: headline.slice(0, 160),
    subtext: subtext.slice(0, 120),
  };
}

function buildFreeDesignCopyPrompt(input: {
  brief: string;
  category: "quote" | "poster" | "promo";
  designName?: string;
  tone: FreeDesignCopyTone;
}): string {
  const categoryGuide =
    input.category === "quote"
      ? [
          "Kategori QUOTE: headline = 1 kalimat quote/inspiratif (boleh tanpa tanda kutip).",
          "Maksimal ~90 karakter. subtext = kredit/atribusi atau konteks singkat (boleh kosong).",
        ].join(" ")
      : input.category === "promo"
        ? [
            "Kategori PROMO: headline = penawaran kuat & jelas (diskon/manfaat).",
            "Maksimal ~60 karakter. subtext = CTA atau detail singkat (mis. periode, cara klaim).",
          ].join(" ")
        : [
            "Kategori POSTER: headline = judul impactful singkat.",
            "Maksimal ~70 karakter. subtext = 1 baris pendukung (boleh kosong).",
          ].join(" ");

  const toneGuide =
    input.tone === "formal"
      ? "Tone: formal, sopan, profesional."
      : input.tone === "santai"
        ? "Tone: santai, ramah, conversational."
        : input.tone === "promo"
          ? "Tone: salesy tapi tidak berlebihan, ajakan jelas."
          : "Tone: natural, jelas, enak dibaca.";

  return [
    "Kamu copywriter media sosial untuk slide Instagram/Facebook (Bahasa Indonesia).",
    "Dari brief pengguna, buat teks siap tempel ke template desain.",
    categoryGuide,
    toneGuide,
    "Tanpa emoji, tanpa markdown, tanpa hashtag.",
    'Output HANYA JSON murni: {"headline":"...","subtext":"..."}',
    input.designName ? `Nama desain: ${input.designName}` : "",
    `Brief:\n${input.brief}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function generateFreeCopyWithModel(
  genAI: GoogleGenerativeAI,
  modelId: string,
  prompt: string,
  deadline: number
): Promise<FreeDesignCopyResult> {
  const model = genAI.getGenerativeModel({
    model: modelId,
    generationConfig: buildGenerationConfig(modelId, 0.7),
  });

  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_MODEL; attempt += 1) {
    const left = remainingMs(deadline);
    if (left < 2_000) {
      throw Object.assign(
        new Error(
          "Waktu proses Gemini habis (batas Vercel). Coba lagi sebentar."
        ),
        { status: 504 }
      );
    }

    try {
      const result = await model.generateContent(prompt, {
        timeout: Math.min(PER_CALL_TIMEOUT_MS, left - 500),
      });
      const raw = result.response.text();
      const parsed = extractJsonObject(raw);
      return validateFreeDesignCopyPayload(parsed);
    } catch (error) {
      lastError = error;
      const maxAttempts = maxAttemptsForError(error);
      if (!shouldRetryGeminiAttempt(error) || attempt >= maxAttempts) {
        throw error;
      }
      const delay = Math.min(
        remainingMs(deadline) - 1_500,
        400 * 2 ** (attempt - 1) + Math.floor(Math.random() * 200)
      );
      if (delay < 200) throw error;
      await sleep(delay);
    }
  }

  throw lastError;
}

export async function generateFreeDesignCopy(input: {
  brief: string;
  category: "quote" | "poster" | "promo";
  designName?: string;
  tone?: FreeDesignCopyTone;
}): Promise<FreeDesignCopyResult> {
  const brief = input.brief.trim().slice(0, FREE_COPY_BRIEF_MAX);
  if (brief.length < 8) {
    throw Object.assign(
      new Error("Brief minimal 8 karakter."),
      { status: 400 }
    );
  }

  const tone = normalizeFreeCopyTone(input.tone);
  const apiKey = getApiKey();
  const genAI = new GoogleGenerativeAI(apiKey);
  const prompt = buildFreeDesignCopyPrompt({
    brief,
    category: input.category,
    designName: input.designName?.trim() || undefined,
    tone,
  });
  const deadline = Date.now() + SUMMARIZE_BUDGET_MS;

  let lastError: unknown;

  for (const modelId of MODEL_CANDIDATES) {
    if (remainingMs(deadline) < 2_000) break;
    try {
      return await generateFreeCopyWithModel(genAI, modelId, prompt, deadline);
    } catch (error) {
      lastError = error;
      if (isAuthGeminiError(error)) {
        break;
      }
      if ((error as { status?: number }).status === 504) {
        throw error;
      }
      if ((error as { status?: number }).status === 400) {
        break;
      }
      if (!shouldRetryGeminiAttempt(error)) {
        break;
      }
    }
  }

  throwMappedGeminiFailure(lastError, {
    overloadedMessage:
      "Layanan Gemini sedang padat atau lambat. Coba lagi sebentar.",
    invalidMessage: "Gagal membuat copy desain dengan Gemini.",
  });
}

// ---------- Penulis berita dari 5W+1H ----------

export type NewsWriterInput = {
  what: string;
  who: string;
  when: string;
  where: string;
  why: string;
  how: string;
  extra?: string;
  tone?: "formal" | "santai" | "tegas";
  /** Target jumlah kata (100–1500). */
  words?: number;
};

export type NewsWriterResult = {
  title: string;
  paragraphs: string[];
};

const NEWS_FIELD_MAX = 600;


function validateNewsWriterPayload(value: unknown): NewsWriterResult {
  if (!value || typeof value !== "object") {
    throw new Error("Respons Gemini bukan objek JSON.");
  }
  const record = value as { title?: unknown; paragraphs?: unknown };
  const title =
    typeof record.title === "string" ? record.title.replace(/\s+/g, " ").trim() : "";
  if (title.length < 8) {
    throw new Error("Headline terlalu pendek atau kosong.");
  }
  const paragraphs = coercePointStrings(record.paragraphs);
  if (paragraphs.length < 2) {
    throw new Error("Jumlah paragraf naskah kurang.");
  }
  return { title, paragraphs };
}

function buildNewsWriterPrompt(input: Required<Omit<NewsWriterInput, "extra">> & {
  extra: string;
}): string {
  return [
    "Kamu adalah jurnalis/redaktur berita Indonesia. Tulis naskah berita dalam Bahasa Indonesia baku sesuai kaidah jurnalistik dari data 5W+1H berikut.",
    "Aturan:",
    "- Gunakan HANYA fakta dari data yang diberikan. DILARANG mengarang angka, nama, jabatan, kutipan, atau detail yang tidak ada di data.",
    "- Jika ada elemen yang kosong, jangan ditebak; cukup tidak disebutkan.",
    "- Struktur piramida terbalik: paragraf pertama (lead) memuat inti what/who/when/where; paragraf berikutnya why & how, lalu konteks/penutup.",
    "- Gaya jurnalis yang lugas dan efektif: kalimat pendek (maks ~20 kata), satu gagasan per kalimat, kata kerja aktif, langsung ke inti.",
    "- Hindari basa-basi, kata klise, kalimat berbelit, kata mubazir, dan opini. Objektif, tanpa emoji, tanpa markdown, tanpa numbering.",
    "- Paragraf ringkas (1–3 kalimat).",
    "- Headline: jelas, padat, maksimal ~90 karakter, tanpa tanda kutip berlebihan.",
    `- Nuansa: ${input.tone} (tetap lugas dan efektif).`,
    `- Panjang: sekitar ${input.words} kata (toleransi ±10%), dibagi ke paragraf yang sesuai.`,
    "",
    "Data 5W+1H:",
    `WHAT (apa): ${input.what || "-"}`,
    `WHO (siapa): ${input.who || "-"}`,
    `WHEN (kapan): ${input.when || "-"}`,
    `WHERE (di mana): ${input.where || "-"}`,
    `WHY (mengapa): ${input.why || "-"}`,
    `HOW (bagaimana): ${input.how || "-"}`,
    input.extra ? `Catatan/data tambahan: ${input.extra}` : "",
    "",
    'Output HANYA JSON murni: {"title":"...","paragraphs":["paragraf 1","paragraf 2"]}',
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export async function generateNewsArticle(
  input: NewsWriterInput,
  deadlineMs?: number
): Promise<NewsWriterResult> {
  const clip = (v: string | undefined) => (v ?? "").trim().slice(0, NEWS_FIELD_MAX);
  const data = {
    what: clip(input.what),
    who: clip(input.who),
    when: clip(input.when),
    where: clip(input.where),
    why: clip(input.why),
    how: clip(input.how),
    extra: clip(input.extra),
    tone: input.tone ?? "formal",
    words: Math.min(1500, Math.max(100, Math.round(Number(input.words) || 300))),
  } as const;

  if (!data.what || !data.who) {
    throw Object.assign(new Error("Isi minimal WHAT dan WHO."), { status: 400 });
  }

  const genAI = new GoogleGenerativeAI(getApiKey());
  const prompt = buildNewsWriterPrompt(data);
  const defaultDeadline = Date.now() + SUMMARIZE_BUDGET_MS;
  const deadline =
    typeof deadlineMs === "number" && Number.isFinite(deadlineMs)
      ? Math.min(deadlineMs, defaultDeadline)
      : defaultDeadline;

  let lastError: unknown;

  for (const modelId of MODEL_CANDIDATES) {
    if (remainingMs(deadline) < 2_000) break;
    try {
      const model = genAI.getGenerativeModel({
        model: modelId,
        generationConfig: buildGenerationConfig(modelId, 0.5),
      });
      for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_MODEL; attempt += 1) {
        const left = remainingMs(deadline);
        if (left < 2_000) {
          throw Object.assign(
            new Error("Waktu proses Gemini habis. Coba lagi sebentar."),
            { status: 504 }
          );
        }
        try {
          const result = await model.generateContent(prompt, {
            timeout: Math.min(PER_CALL_TIMEOUT_MS, left - 500),
          });
          return validateNewsWriterPayload(
            extractJsonObject(result.response.text())
          );
        } catch (error) {
          if (
            !shouldRetryGeminiAttempt(error) ||
            attempt >= maxAttemptsForError(error)
          ) {
            throw error;
          }
          await sleep(400 * 2 ** (attempt - 1));
        }
      }
    } catch (error) {
      lastError = error;
      if (isAuthGeminiError(error)) break;
      if ((error as { status?: number }).status === 504) {
        if (remainingMs(deadline) < 3_000) break;
        continue;
      }
      if ((error as { status?: number }).status === 400) break;
      if (!shouldRetryGeminiAttempt(error)) break;
    }
  }

  throwMappedGeminiFailure(lastError, {
    overloadedMessage:
      "Layanan Gemini sedang padat. Sudah dicoba beberapa model — coba lagi sebentar.",
    invalidMessage: "Gagal membuat naskah berita dengan Gemini.",
  });
}
