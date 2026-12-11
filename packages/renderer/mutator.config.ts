import { defineConfig } from "@mizchi/mutator";

// Mutation testing for this package's TypeScript sources and the preview
// window preload. Tests under src/__tests__ are run by Vitest and never
// mutated. `src/assets/preview-preload.js` ships verbatim as an Electron
// preload; preview-preload.test.ts evaluates it with `electron` and the client
// entry swapped in, so its mutants are reachable.
export default defineConfig({
  include: ["src/**/*.ts", "src/assets/preview-preload.js"],
  // *.bench.ts runs only under `vitest bench`, so no test reaches its mutants.
  exclude: ["src/**/*.bench.ts"],
  reporters: ["text", "html"],
});
