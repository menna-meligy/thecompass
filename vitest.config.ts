import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: [
      // Route tests run the REAL route handlers against a real Postgres (PGlite);
      // only the Supabase client, mail and storage edges are swapped for fakes.
      { find: "@/lib/supabase/server", replacement: path.resolve(__dirname, "tests/helpers/fake-supabase.ts") },
      { find: "@/lib/email/resend", replacement: path.resolve(__dirname, "tests/helpers/fake-mail.ts") },
      { find: "@", replacement: path.resolve(__dirname, "src") },
    ],
  },
  test: {
    environment: "node",
    include: ["tests/db/**/*.test.ts", "tests/api/**/*.test.ts", "tests/unit/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
