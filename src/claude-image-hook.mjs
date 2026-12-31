// Only bytes from an already-authorized native Read result enter this module.
// Never re-open tool_input.file_path: doing so could read different or denied data.
export const IMAGE_HOOK_INPUT_BYTES = 29 * 1024 * 1024;
const MAX_BYTES = 20 * 1024 * 1024;
// Native Read may already have re-encoded a large PNG as a sub-512,000-byte JPEG.
const MIN_BYTES = 64 * 1024;
const MAX_DIMENSION = 1280;
const types = new Set(["image/png", "image/jpeg", "image/webp"]);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

// Some PNG decoders expose only the default frame. APNG requires the animation
// control chunk before the first image data chunk, not inside compressed pixels.
function isAnimatedPng(bytes) {
  for (let offset = 8; offset + 12 <= bytes.length; offset += 12 + bytes.readUInt32BE(offset)) {
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (type === "acTL") return true;
    if (type === "IDAT") break;
  }
  return false;
}

export async function compressClaudeReadImage(response) {
  const file = response?.file;
  if (response?.type !== "image" || !object(file) || !types.has(file.type)
    || typeof file.base64 !== "string" || !Number.isSafeInteger(file.originalSize) || file.originalSize < 0) return null;
  const encoded = file.base64;
  const dimensions = file.dimensions;
  const bigDimensions = object(dimensions) && [dimensions.displayWidth, dimensions.displayHeight]
    .some(value => Number.isSafeInteger(value) && value > MAX_DIMENSION);
  if (!encoded.length || encoded.length > Math.ceil(MAX_BYTES / 3) * 4
    || encoded.length % 4 !== 0 || (!bigDimensions && Buffer.byteLength(encoded, "base64") < MIN_BYTES)
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return null;
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.length > MAX_BYTES || bytes.toString("base64") !== encoded) return null;
  try {
    const { default: sharp } = await import("sharp");
    sharp.cache(false);
    const decoder = sharp(bytes, { limitInputPixels: 25000000 }).timeout({ seconds: 3 });
    const metadata = await decoder.metadata();
    if (!['png', 'jpeg', 'webp'].includes(metadata.format) || (metadata.pages ?? 1) > 1
      || (metadata.format === "png" && isAnimatedPng(bytes))) return null;
    const { data, info } = await decoder.rotate().resize({ width: MAX_DIMENSION, height: MAX_DIMENSION,
      fit: "inside", withoutEnlargement: true }).webp({ quality: 80 }).toBuffer({ resolveWithObject: true });
    // A conversion must actually reduce transport bytes. No extra image is added.
    if (data.length >= bytes.length) return null;
    const rotated = [5, 6, 7, 8].includes(metadata.orientation);
    return { ...response, file: { ...file, type: "image/webp", base64: data.toString("base64"),
      dimensions: { ...dimensions,
        originalWidth: dimensions?.originalWidth ?? (rotated ? metadata.height : metadata.width),
        originalHeight: dimensions?.originalHeight ?? (rotated ? metadata.width : metadata.height),
        displayWidth: info.width, displayHeight: info.height } } };
  } catch { return null; }
}
