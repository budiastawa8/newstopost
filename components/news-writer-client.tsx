"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ApiErrorBody } from "@/lib/types";
import { cn } from "@/lib/utils";

type Tone = "formal" | "santai" | "tegas";

type Article = { title: string; paragraphs: string[] };

const FIELDS = [
  { key: "what", label: "What — Apa yang terjadi?", ph: "Kebakaran gudang logistik", required: true },
  { key: "who", label: "Who — Siapa yang terlibat?", ph: "PT Maju Jaya, 12 karyawan, Damkar Kota", required: true },
  { key: "when", label: "When — Kapan?", ph: "Selasa (5/12/2026) pukul 02.30 WIB", required: false },
  { key: "where", label: "Where — Di mana?", ph: "Kawasan Industri Pulogadung, Jakarta Timur", required: false },
  { key: "why", label: "Why — Mengapa?", ph: "Dugaan korsleting listrik", required: false },
  { key: "how", label: "How — Bagaimana?", ph: "Api menjalar cepat; 8 unit damkar dikerahkan, padam pukul 05.00", required: false },
] as const;

type FieldKey = (typeof FIELDS)[number]["key"];

const TONES: { value: Tone; label: string }[] = [
  { value: "formal", label: "Formal" },
  { value: "santai", label: "Santai" },
  { value: "tegas", label: "Tegas" },
];

const WORD_PRESETS = [150, 300, 500, 800];

async function readError(response: Response): Promise<string> {
  const raw = await response.text();
  try {
    const data = JSON.parse(raw) as ApiErrorBody;
    if (data.error?.trim()) return data.error;
  } catch {
    // bukan JSON
  }
  return `HTTP ${response.status}. Coba lagi sebentar.`;
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
}) {
  return (
    <div className="flex gap-1 rounded-md border border-zinc-200 bg-white p-1">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          onClick={() => onChange(o.value)}
          className={cn(
            "flex-1 rounded px-2 py-1.5 text-sm transition-colors",
            value === o.value
              ? "bg-zinc-900 text-white"
              : "text-zinc-600 hover:bg-zinc-50"
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function NewsWriterClient() {
  const [values, setValues] = useState<Record<FieldKey, string>>({
    what: "",
    who: "",
    when: "",
    where: "",
    why: "",
    how: "",
  });
  const [extra, setExtra] = useState("");
  const [tone, setTone] = useState<Tone>("formal");
  const [words, setWords] = useState(300);
  const [article, setArticle] = useState<Article | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const canSubmit = values.what.trim() && values.who.trim() && !loading;

  async function handleGenerate() {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch("/api/write-news", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...values, extra, tone, words }),
      });
      if (!response.ok) throw new Error(await readError(response));
      setArticle((await response.json()) as Article);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Gagal membuat berita.");
    } finally {
      setLoading(false);
    }
  }

  async function handleCopy() {
    if (!article) return;
    const text = `${article.title}\n\n${article.paragraphs.join("\n\n")}`;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setError("Gagal menyalin. Salin manual dari teks di bawah.");
    }
  }

  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle>Data 5W + 1H</CardTitle>
          <CardDescription>
            Isi fakta saja. AI hanya memakai data ini dan tidak mengarang detail.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {FIELDS.map((f) => (
            <div key={f.key} className="space-y-1.5">
              <Label htmlFor={`nw-${f.key}`}>
                {f.label}
                {f.required ? <span className="text-red-500"> *</span> : null}
              </Label>
              <Input
                id={`nw-${f.key}`}
                value={values[f.key]}
                maxLength={600}
                placeholder={f.ph}
                onChange={(e) =>
                  setValues((prev) => ({ ...prev, [f.key]: e.target.value }))
                }
              />
            </div>
          ))}

          <div className="space-y-1.5">
            <Label htmlFor="nw-extra">Catatan tambahan (opsional)</Label>
            <textarea
              id="nw-extra"
              value={extra}
              maxLength={600}
              rows={3}
              placeholder="Kutipan narasumber, korban, kerugian, dll."
              onChange={(e) => setExtra(e.target.value)}
              className="w-full rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>Gaya bahasa</Label>
              <Segmented value={tone} options={TONES} onChange={setTone} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="nw-words">Panjang (kata)</Label>
              <div className="flex gap-1">
                <Input
                  id="nw-words"
                  type="number"
                  min={100}
                  max={1500}
                  step={50}
                  value={words}
                  onChange={(e) => setWords(Number(e.target.value) || 0)}
                  className="w-24"
                />
                {WORD_PRESETS.map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setWords(n)}
                    className={cn(
                      "flex-1 rounded-md border px-2 text-sm transition-colors",
                      words === n
                        ? "border-zinc-900 bg-zinc-900 text-white"
                        : "border-zinc-200 text-zinc-600 hover:bg-zinc-50"
                    )}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <Button
            type="button"
            className="w-full"
            disabled={!canSubmit}
            onClick={handleGenerate}
          >
            {loading ? "Menulis berita…" : article ? "Tulis ulang" : "Buat naskah berita"}
          </Button>

          {error ? (
            <p role="alert" className="text-sm text-red-600">
              {error}
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Naskah berita</CardTitle>
          <CardDescription>
            Periksa fakta sebelum dipublikasikan.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {article ? (
            <div className="space-y-4">
              <h2 className="text-xl font-semibold leading-snug text-zinc-900">
                {article.title}
              </h2>
              <div className="space-y-3 text-[15px] leading-relaxed text-zinc-800">
                {article.paragraphs.map((p, i) => (
                  <p key={i}>{p}</p>
                ))}
              </div>
              <Button type="button" variant="outline" onClick={handleCopy}>
                {copied ? "Tersalin ✓" : "Salin naskah"}
              </Button>
            </div>
          ) : (
            <p className="text-sm text-zinc-400">
              Hasil akan muncul di sini setelah data diisi dan tombol ditekan.
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
