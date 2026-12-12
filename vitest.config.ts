import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Alle Tests teilen sich eine Test-Datenbank, deshalb nacheinander.
    fileParallelism: false,
    testTimeout: 20_000,
  },
});
