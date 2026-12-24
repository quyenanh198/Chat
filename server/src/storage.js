import { access, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import sharp from 'sharp';

// Image extensions we downscale into a webp thumbnail for the in-bubble
// preview. GIFs are excluded on purpose (a static thumb would kill the
// animation) and HEIC because sharp's prebuilt binaries can't decode it —
// both fall back to serving the original.
const THUMBABLE_EXTS = new Set(['.jpg', '.png', '.webp']);
const THUMB_SUFFIX = '.thumb.webp';
const THUMB_MAX_DIM = 520;

function thumbPathFor(mediaPath) {
  return `${mediaPath}${THUMB_SUFFIX}`;
}

// Returns the path of a downscaled webp thumbnail for `mediaPath`, creating
// it on first use (lazy — old messages get thumbs the first time someone
// scrolls past them). Returns null when the format isn't thumbable or sharp
// fails; callers then serve the original file instead.
async function ensureThumb(mediaPath) {
  if (!THUMBABLE_EXTS.has(extname(mediaPath).toLowerCase())) return null;
  const thumbPath = thumbPathFor(mediaPath);
  try {
    await access(thumbPath);
    return thumbPath;
  } catch {
    // not generated yet — fall through and build it
  }
  try {
    await sharp(mediaPath)
      .rotate() // honor EXIF orientation (phone photos)
      .resize(THUMB_MAX_DIM, THUMB_MAX_DIM, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 72 })
      .toFile(thumbPath);
    return thumbPath;
  } catch {
    return null;
  }
}

// Uploaded files in a folder. cloud/storage.js is the same thing on R2. A file is known by the path that
// `path()` returned, which is also what the database keeps.
export function diskStorage(dir) {
  return {
    path: (...names) => join(dir, ...names),
    // null when the file is not there.
    read: (path) => readFile(path).catch(() => null),
    async write(path, bytes) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
    },
    async remove(path) {
      await rm(path, { force: true });
      await rm(thumbPathFor(path), { force: true });
    },
    // Names in `folder` that start with `prefix`.
    list: async (folder, prefix) => (await readdir(join(dir, folder)).catch(() => [])).filter((name) => name.startsWith(prefix)),
    // Path of a small preview, or null when there is none and the original has to do.
    thumbnail: ensureThumb,
  };
}
