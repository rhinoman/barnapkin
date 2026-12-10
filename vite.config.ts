import { cp } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import sirv from "sirv";
import { defineConfig, type Plugin } from "vite";

const DAEMON = "127.0.0.1:6275";

// Excalidraw's fonts (~13 MB) are served from node_modules in dev and copied into
// the build, rather than vendored into the repo. The app sets
// window.EXCALIDRAW_ASSET_PATH = "/" so Excalidraw requests them from /fonts/….
function excalidrawFonts(): Plugin {
  const require = createRequire(import.meta.url);
  const fontsDir = join(dirname(require.resolve("@excalidraw/excalidraw")), "fonts");
  let outDir = "";
  return {
    name: "barnapkin:excalidraw-fonts",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use("/fonts", sirv(fontsDir, { dev: true }));
    },
    async closeBundle() {
      await cp(fontsDir, join(outDir, "fonts"), { recursive: true });
    },
  };
}

export default defineConfig({
  root: "src/web",
  plugins: [react(), excalidrawFonts()],
  define: {
    // Required by @excalidraw/excalidraw when bundled with Vite.
    "process.env.IS_PREACT": JSON.stringify("false"),
  },
  build: {
    outDir: "../../dist/web",
    emptyOutDir: true,
    // Served from localhost; Excalidraw's bundle size is not a concern.
    chunkSizeWarningLimit: 4000,
  },
  server: {
    proxy: {
      "/ws": { target: `ws://${DAEMON}`, ws: true },
      "/mcp": { target: `http://${DAEMON}` },
    },
  },
});
