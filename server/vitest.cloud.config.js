import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

// The same route tests, on the router of the Cloudflare version. ws.test.js needs a listening server.
export default defineConfig({
  resolve: { alias: [{ find: '../src/app.js', replacement: fileURLToPath(new URL('./test/cloud-app.js', import.meta.url)) }] },
  test: { exclude: [...configDefaults.exclude, 'test/ws.test.js', 'test/db.test.js', 'test/cleanup.test.js'] },
});
