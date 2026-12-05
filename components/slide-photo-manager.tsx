"use client";

import { useRef, useState, type ChangeEvent } from "react";
import { ChevronDown, ChevronUp, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { proxiedImageUrl } from "@/lib/aspect";
import { MAX_TOTAL_SLIDES } from "@/lib/build-slides";
import {
  getCoverImageUrl,
  getPhotoSlideUrls,
  isImageInUse,
  isUserUploadedImage,
  sameImageUrl,
  unusedImages,
} from "@/lib/slide-photos";
import type { SlideModel } from "@/lib/types";
import {
  isAllowedUserPhoto,
  readUserPhotoAsDataUrl,
} from "@/lib/user-photo";
import { cn } from "@/lib/utils";

const MAX_USER_PHOTOS = 8;

export interface SlidePhotoManagerProps {
  slides: SlideModel[];
  imagePool: string[];
  generationKey?: string;
  disabled?: boolean;
  onSetCover: (imageUrl: string) => void;
  onMovePhoto: (photoOrdinal: number, direction: -1 | 1) => void;
  onSetPhoto: (photoOrdinal: number, imageUrl: string) => void;
  onAddUserPhotos: (dataUrls: string[]) => void;
  onRemoveUserPhoto: (imageUrl: string) => void;
  onAddPhotoSlide: (imageUrl: string) => void;
  onError: (message: string | null) => void;
}

function Thumb({
  url,
  cacheKey,
  selected,
  disabled,
  label,
  badge,
  onClick,
}: {
  url: string;
  cacheKey?: string;
  selected?: boolean;
  disabled?: boolean;
  label?: string;
  badge?: string;
  onClick?: () => void;
}) {
  const src = proxiedImageUrl(url, cacheKey);
  return (
    <button
      type="button"
      disabled={disabled || !onClick}
      onClick={onClick}
      className={cn(
        "relative h-16 w-16 shrink-0 overflow-hidden rounded-md border bg-zinc-100",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400",
        selected
          ? "border-zinc-900 ring-2 ring-zinc-900 ring-offset-1"
          : "border-zinc-200",
        onClick && !disabled
          ? "hover:border-zinc-400"
          : "cursor-default disabled:opacity-100",
        disabled && onClick ? "disabled:cursor-not-allowed disabled:opacity-50" : null
      )}
      title={label}
      aria-label={label}
      aria-pressed={selected}
    >
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt="" className="h-full w-full object-cover" />
      ) : (
        <span className="flex h-full items-center justify-center text-[10px] text-zinc-400">
          —
        </span>
      )}
      {selected || badge ? (
        <span className="absolute inset-x-0 bottom-0 bg-zinc-900/80 px-0.5 py-0.5 text-center text-[9px] font-medium text-white">
          {selected ? "Cover" : badge}
        </span>
      ) : null}
    </button>
  );
}

/** Pilih foto cover, ganti isi slide foto, dan atur urutan slide foto. */
function thumbKey(prefix: string, url: string, index: number): string {
  if (url.startsWith("data:")) {
    return `${prefix}-user-${index}-${url.length}`;
  }
  return `${prefix}-${url}`;
}

export function SlidePhotoManager({
  slides,
  imagePool,
  generationKey,
  disabled,
  onSetCover,
  onMovePhoto,
  onSetPhoto,
  onAddUserPhotos,
  onRemoveUserPhoto,
  onAddPhotoSlide,
  onError,
}: SlidePhotoManagerProps) {
  const [replaceOrdinal, setReplaceOrdinal] = useState<number | null>(null);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const coverUrl = getCoverImageUrl(slides);
  const photoUrls = getPhotoSlideUrls(slides);
  const leftover = unusedImages(imagePool, slides);
  const articlePool = imagePool.filter((url) => !isUserUploadedImage(url));
  const userPhotos = imagePool.filter((url) => isUserUploadedImage(url));
  const slideRoom = slides.length < MAX_TOTAL_SLIDES;
  const busy = disabled || uploading;

  async function handleUserPhotoChange(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length === 0) return;

    const room = MAX_USER_PHOTOS - userPhotos.length;
    if (room <= 0) {
      onError(`Maksimal ${MAX_USER_PHOTOS} foto unggahan.`);
      return;
    }

    const accepted = files.slice(0, room);
    const errors: string[] = [];
    const dataUrls: string[] = [];
    setUploading(true);
    try {
      for (const file of accepted) {
        const validationError = isAllowedUserPhoto(file);
        if (validationError) {
          errors.push(`${file.name}: ${validationError}`);
          continue;
        }
        try {
          dataUrls.push(await readUserPhotoAsDataUrl(file));
        } catch (error) {
          errors.push(
            `${file.name}: ${
              error instanceof Error ? error.message : "Gagal membaca foto."
            }`
          );
        }
      }
    } finally {
      setUploading(false);
    }

    if (dataUrls.length > 0) {
      onAddUserPhotos(dataUrls);
    }
    if (files.length > accepted.length) {
      errors.push(`Hanya ${MAX_USER_PHOTOS} foto unggahan yang bisa disimpan.`);
    }
    onError(errors.length > 0 ? errors.join(" ") : null);
  }

  const replaceCandidates =
    replaceOrdinal === null
      ? []
      : imagePool.filter(
          (url) => !sameImageUrl(url, photoUrls[replaceOrdinal] ?? null)
        );

  return (
    <div className="space-y-3">
      <div>
        <p className="text-sm font-medium text-zinc-900">Atur foto</p>
        <p className="text-xs text-zinc-500">
          Pilih cover, ganti foto slide, ubah urutan, atau unggah foto sendiri
          jika gambar artikel terpotong.
        </p>
      </div>

      <div className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">
          Foto sendiri
        </p>
        <input
          ref={fileInputRef}
          id="user-slide-photos"
          type="file"
          accept="image/png,image/jpeg,image/webp"
          multiple
          className="sr-only"
          disabled={busy || userPhotos.length >= MAX_USER_PHOTOS}
          onChange={handleUserPhotoChange}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy || userPhotos.length >= MAX_USER_PHOTOS}
          onClick={() => fileInputRef.current?.click()}
        >
          <Upload className="h-4 w-4" />
          {uploading ? "Memproses…" : "Unggah foto"}
        </Button>
        <p className="text-xs text-zinc-500">
          PNG, JPG, WEBP · maks 8 MB · sampai {MAX_USER_PHOTOS} foto. Jadikan
          cover, ganti slide, atau tambah slide (maks. {MAX_TOTAL_SLIDES}).
          Crop sesuai rasio slide supaya tidak terpotong lagi.
        </p>
        {userPhotos.length > 0 ? (
          <ul className="space-y-2">
            {userPhotos.map((url, index) => {
              const isCover = sameImageUrl(url, coverUrl);
              const alreadySlide = photoUrls.some((photoUrl) =>
                sameImageUrl(photoUrl, url)
              );
              const inUse = isImageInUse(slides, url);
              return (
                <li
                  key={thumbKey("user-photo", url, index)}
                  className="flex items-center gap-2 rounded-md border border-zinc-200 bg-white p-2"
                >
                  <Thumb
                    url={url}
                    cacheKey={generationKey}
                    selected={isCover}
                    label={`Foto unggahan ${index + 1}`}
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="text-sm font-medium text-zinc-900">
                      Unggahan {index + 1}
                    </p>
                    <div className="flex flex-wrap gap-x-3 gap-y-1">
                      <button
                        type="button"
                        disabled={busy || isCover}
                        onClick={() => onSetCover(url)}
                        className="text-xs text-zinc-500 underline-offset-2 hover:text-zinc-800 hover:underline disabled:opacity-50"
                      >
                        {isCover ? "Cover saat ini" : "Jadikan cover"}
                      </button>
                      <button
                        type="button"
                        disabled={busy || !slideRoom || alreadySlide}
                        title={
                          alreadySlide
                            ? "Foto ini sudah ada di slide"
                            : !slideRoom
                              ? `Carousel sudah ${MAX_TOTAL_SLIDES} slide. Pakai Ganti foto.`
                              : "Tambah sebagai slide foto"
                        }
                        onClick={() => onAddPhotoSlide(url)}
                        className="text-xs text-zinc-500 underline-offset-2 hover:text-zinc-800 hover:underline disabled:opacity-50"
                      >
                        {alreadySlide ? "Sudah di slide" : "Tambah slide"}
                      </button>
                      <button
                        type="button"
                        disabled={busy || inUse}
                        title={
                          inUse
                            ? "Masih dipakai di slide. Ganti dulu, lalu hapus."
                            : "Hapus dari daftar"
                        }
                        onClick={() => onRemoveUserPhoto(url)}
                        className="text-xs text-zinc-500 underline-offset-2 hover:text-zinc-800 hover:underline disabled:opacity-50"
                      >
                        Hapus
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>

      {articlePool.length > 0 ? (
        <div className="space-y-2">
          <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">
            Cover dari artikel
          </p>
          <div className="flex flex-wrap gap-2">
            {articlePool.map((url, index) => (
              <Thumb
                key={thumbKey("cover-pick", url, index)}
                url={url}
                cacheKey={generationKey}
                selected={sameImageUrl(url, coverUrl)}
                disabled={disabled}
                label={
                  sameImageUrl(url, coverUrl)
                    ? "Foto cover saat ini"
                    : "Jadikan cover"
                }
                onClick={() => onSetCover(url)}
              />
            ))}
          </div>
        </div>
      ) : null}

      {photoUrls.length > 0 ? (
        <div className="space-y-2">
          <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">
            Urutan slide foto
          </p>
          <ul className="space-y-2">
            {photoUrls.map((url, ordinal) => (
              <li
                key={thumbKey("photo-row", url, ordinal)}
                className="flex items-center gap-2 rounded-md border border-zinc-200 bg-white p-2"
              >
                <Thumb
                  url={url}
                  cacheKey={generationKey}
                  badge={isUserUploadedImage(url) ? "Kamu" : undefined}
                  label={`Slide foto ${ordinal + 1}`}
                />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-zinc-900">
                    Foto {ordinal + 1}
                  </p>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() =>
                      setReplaceOrdinal((prev) =>
                        prev === ordinal ? null : ordinal
                      )
                    }
                    className="text-xs text-zinc-500 underline-offset-2 hover:text-zinc-800 hover:underline disabled:opacity-50"
                  >
                    {replaceOrdinal === ordinal ? "Batal ganti" : "Ganti foto"}
                  </button>
                </div>
                <div className="flex flex-col gap-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8 w-8 p-0"
                    disabled={disabled || ordinal === 0}
                    aria-label={`Naikkan foto ${ordinal + 1}`}
                    onClick={() => onMovePhoto(ordinal, -1)}
                  >
                    <ChevronUp className="h-4 w-4" />
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8 w-8 p-0"
                    disabled={disabled || ordinal === photoUrls.length - 1}
                    aria-label={`Turunkan foto ${ordinal + 1}`}
                    onClick={() => onMovePhoto(ordinal, 1)}
                  >
                    <ChevronDown className="h-4 w-4" />
                  </Button>
                </div>
              </li>
            ))}
          </ul>

          {replaceOrdinal !== null ? (
            <div className="space-y-1.5 rounded-md border border-dashed border-zinc-200 bg-zinc-50 p-2">
              <p className="text-xs text-zinc-600">
                Pilih foto pengganti untuk Foto {replaceOrdinal + 1}
                {leftover.length === 0 && replaceCandidates.length > 0
                  ? " (akan ditukar dengan cover/slide lain)."
                  : "."}
              </p>
              <div className="flex flex-wrap gap-2">
                {replaceCandidates.map((url, index) => (
                  <Thumb
                    key={thumbKey(`replace-${replaceOrdinal}`, url, index)}
                    url={url}
                    cacheKey={generationKey}
                    disabled={disabled}
                    selected={sameImageUrl(url, coverUrl)}
                    badge={isUserUploadedImage(url) ? "Kamu" : undefined}
                    label="Pakai di slide ini"
                    onClick={() => {
                      onSetPhoto(replaceOrdinal, url);
                      setReplaceOrdinal(null);
                    }}
                  />
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {leftover.length > 0 && replaceOrdinal === null ? (
        <p className="text-xs text-zinc-500">
          {leftover.length} foto lain belum dipakai di slide — bisa dipilih
          sebagai cover atau lewat Ganti foto.
        </p>
      ) : null}
    </div>
  );
}
