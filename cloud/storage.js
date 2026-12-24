// Uploaded files in an R2 bucket; server/src/storage.js is the same thing on disk.
import { Buffer } from 'node:buffer';

export function bucketStorage(bucket) {
  return {
    path: (...names) => names.join('/'),
    // A stream, so a large video is never held in memory, unless the caller asks for the whole file.
    async read(path, { whole = false } = {}) {
      const object = await bucket.get(path);
      if (!object) return null;
      return whole ? Buffer.from(await object.arrayBuffer()) : object.body;
    },
    async write(path, bytes) {
      await bucket.put(path, bytes);
    },
    remove: (path) => bucket.delete(path),
    async list(folder, prefix) {
      const { objects } = await bucket.list({ prefix: `${folder}/${prefix}` });
      return objects.map((object) => object.key.slice(folder.length + 1));
    },
    // No image resizing here: previews are the original.
    thumbnail: async () => null,
  };
}
