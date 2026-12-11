import { defineConfig } from "@mizchi/mutator";

// Mutation testing for this package's TypeScript sources. Tests under
// src/__tests__ are run by Vitest and never mutated. `src/assets/*.js` (the
// preview window preload) is left out: it runs only inside Electron and no
// Vitest test executes it.
export default defineConfig({
  include: ["src/**/*.ts"],
  // *.bench.ts runs only under `vitest bench`, so no test reaches its mutants.
  exclude: ["src/**/*.bench.ts"],
  reporters: ["text", "html"],
});
