import { mkdir, mkdtemp, open, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const imagePreparationSchema = z.object({
  project: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i),
  paths: z.array(z.string().min(1).max(8192).refine(value => path.isAbsolute(value))).min(1).max(20),
  maxDimension: z.number().int().min(256).max(8192).optional(),
  quality: z.number().int().min(1).max(100).default(90),
});
const fail = code => Object.assign(new Error(code), { code });
const knownErrors = new Set(["image_file_required", "image_too_large", "image_source_changed",
  "image_format_unsupported", "image_animation_unsupported"]);

async function readImage(file) {
  const handle = await open(file, "r");
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw fail("image_file_required");
    if (!before.size) throw fail("image_format_unsupported");
    if (before.size > MAX_IMAGE_BYTES) throw fail("image_too_large");
    // Bound the read even if another process grows this source after stat.
    const bytes = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await handle.stat();
    if (length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs)
      throw fail("image_source_changed");
    return bytes.subarray(0, length);
  } finally { await handle.close(); }
}

async function writeImage(file, bytes) {
  const handle = await open(file, "wx", 0o600);
  try { await handle.writeFile(bytes); }
  catch (error) {
    await handle.close();
    await unlink(file).catch(() => {});
    throw error;
  }
  await handle.close();
}

// Explicit preparation only: native attachments, history and model requests
// are never intercepted. The MCP response contains paths, not image content.
export async function prepareImages(root, input) {
  const parsed = imagePreparationSchema.safeParse(input);
  if (!parsed.success) throw fail("invalid_image_preparation_request");
  const { project, paths, maxDimension, quality } = parsed.data;
  // Keep native codecs out of ordinary MCP startup and recovery hot paths.
  const { default: sharp } = await import("sharp");
  sharp.cache(false);
  const base = path.resolve(root, ".runtime", "image-assets", project);
  await mkdir(base, { recursive: true, mode: 0o700 });
  const batch = await mkdtemp(path.join(base, "batch-"));
  const images = [];
  for (const [index, source] of paths.entries()) {
    const sourcePath = path.resolve(source);
    try {
      const bytes = await readImage(sourcePath);
      const decoder = sharp(bytes, { limitInputPixels: 25000000 });
      const metadata = await decoder.metadata();
      if (!["png", "jpeg", "webp"].includes(metadata.format)) throw fail("image_format_unsupported");
      if ((metadata.pages ?? 1) > 1) throw fail("image_animation_unsupported");
      let output = decoder.rotate();
      if (maxDimension) output = output.resize({ width: maxDimension, height: maxDimension,
        fit: "inside", withoutEnlargement: true });
      const { data, info } = await output.webp({ quality }).toBuffer({ resolveWithObject: true });
      const file = path.join(batch, `${index + 1}.webp`);
      await writeImage(file, data);
      images.push({ ok: true, sourcePath, path: file, mimeType: "image/webp", width: info.width, height: info.height,
        sourceBytes: bytes.length, bytes: data.length, reductionPercent: Math.round((1 - data.length / bytes.length) * 10000) / 100 });
    } catch (error) {
      const code = knownErrors.has(error.code) ? error.code
        : ["ENOENT", "EACCES", "EPERM"].includes(error.code) ? "image_file_unavailable" : "image_preparation_failed";
      images.push({ ok: false, sourcePath, code });
    }
  }
  if (!images.some(image => image.ok)) await rmdir(batch).catch(() => {});
  return { images, quality, maxDimension: maxDimension ?? null, addedImageInputs: 0,
    guidance: "Original files are unchanged. These are local paths, not uploaded images. Read only the images needed with a local image tool; every embedded image still counts toward the provider limit. WebP quality is not a promised size reduction. This does not compact or edit existing history." };
}
