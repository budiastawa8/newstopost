const MAX_BYTES = 8 * 1024 * 1024;
const MAX_EDGE = 1600;
const ALLOWED_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

function fileMime(file: File): string {
  if (ALLOWED_TYPES.has(file.type)) return file.type;
  const name = file.name.toLowerCase();
  if (name.endsWith(".png")) return "image/png";
  if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg";
  if (name.endsWith(".webp")) return "image/webp";
  return "";
}

export function isAllowedUserPhoto(file: File): string | null {
  if (!fileMime(file)) {
    return "Format foto harus PNG, JPG, atau WEBP.";
  }
  if (file.size > MAX_BYTES) {
    return "Ukuran foto maksimal 8 MB.";
  }
  return null;
}

/** Baca foto user, perkecil agar muat di slide, kembalikan data URL. */
export async function readUserPhotoAsDataUrl(file: File): Promise<string> {
  const mime = fileMime(file);
  if (!mime) {
    throw new Error("Format foto harus PNG, JPG, atau WEBP.");
  }

  const bitmap = await createImageBitmap(file, {
    imageOrientation: "from-image",
  });

  try {
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) {
      throw new Error("Gagal memproses foto.");
    }
    context.drawImage(bitmap, 0, 0, width, height);
    const outputMime = mime === "image/png" ? "image/png" : "image/jpeg";
    return canvas.toDataURL(
      outputMime,
      outputMime === "image/jpeg" ? 0.86 : undefined
    );
  } finally {
    bitmap.close();
  }
}
