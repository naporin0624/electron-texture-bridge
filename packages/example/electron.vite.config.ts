import { resolve } from "node:path";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve("src/preload/index.ts"),
          receiver: resolve("src/preload/receiver.ts"),
          multiviewer: resolve("src/preload/multiviewer.ts"),
          "preview-strip": resolve("src/preload/preview-strip.ts"),
          "preview-check": resolve("src/preload/preview-check.ts"),
        },
      },
    },
  },
  renderer: {
    build: {
      rollupOptions: {
        input: {
          index: resolve("src/renderer/index.html"),
          "receiver-test": resolve("src/renderer/receiver-test.html"),
          "grid-demo": resolve("src/renderer/grid-demo.html"),
          multiviewer: resolve("src/renderer/multiviewer.html"),
          "preview-strip": resolve("src/renderer/preview-strip.html"),
          "preview-check": resolve("src/renderer/preview-check.html"),
          "test-pattern": resolve("src/renderer/test-pattern.html"),
        },
      },
    },
    worker: {
      format: "es",
    },
  },
});
