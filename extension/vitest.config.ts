import { defineConfig } from "vitest/config";

// e2e/*.spec.ts are Playwright tests (see README), not vitest.
export default defineConfig({ test: { environment: "happy-dom", include: ["lib/**/*.test.ts"] } });
