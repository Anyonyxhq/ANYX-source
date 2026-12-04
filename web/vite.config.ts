import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

/**
 * The SDK lives in ../sdk/src and is compiled from source. Its bare imports (viem, @noble/*, @scure/*) are resolved
 * as if they came from this package, so the app ships exactly one copy of each (the versions installed here).
 */
function sdkDepsFromWeb(): Plugin {
  const anchor = here("./src/main.tsx");
  return {
    name: "sdk-deps-from-web",
    enforce: "pre",
    async resolveId(id, importer, opts) {
      if (!importer || !/^(viem|@noble\/|@scure\/)/.test(id)) return null;
      if (!importer.split("\\").join("/").includes("/sdk/src/")) return null;
      return this.resolve(id, anchor, { ...opts, skipSelf: true });
    },
  };
}

/**
 * Dev and preview only: serve the indexer's local output (../indexer/out) at /data, as nginx does in production.
 * Nothing from it is copied into the build.
 */
function indexerData(): Plugin {
  const dir = here("../indexer/out");
  const serve = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const m = /^\/data\/([a-z0-9-]+\.json)(?:\?.*)?$/.exec(req.url ?? "");
    if (!m) return next();
    const file = join(dir, m[1]);
    if (!existsSync(file)) {
      res.statusCode = 404;
      return res.end();
    }
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-cache");
    res.end(readFileSync(file));
  };
  return {
    name: "indexer-data",
    configureServer: (s) => void s.middlewares.use(serve),
    configurePreviewServer: (s) => void s.middlewares.use(serve),
  };
}

export default defineConfig({
  plugins: [sdkDepsFromWeb(), indexerData(), react()],
  resolve: {
    alias: [
      { find: /^@sdk$/, replacement: here("../sdk/src/index.ts") },
      { find: /^@sdk\//, replacement: here("../sdk/src") + "/" },
    ],
  },
  server: { fs: { allow: [here("."), here("../sdk")] } },
  worker: { format: "es", plugins: () => [sdkDepsFromWeb()] },
  build: { target: "es2022", chunkSizeWarningLimit: 1200 },
});
