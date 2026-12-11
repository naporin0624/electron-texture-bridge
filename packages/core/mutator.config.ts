import { defineConfig } from "@mizchi/mutator";

// Mutation testing for this package's TypeScript sources. Tests under
// src/__tests__ are run by Vitest and never mutated.
export default defineConfig({
  include: ["src/**/*.ts"],
  reporters: ["text", "html"],
});
