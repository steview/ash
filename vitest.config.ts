import { defineConfig } from "vitest/config";

// The rehearsal projects in sandbox/ have tests of their own, which aren't Ash's.
export default defineConfig({ test: { include: ["test/**/*.test.ts"] } });
