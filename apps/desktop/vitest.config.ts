import { defineConfig } from "vitest/config";

// Unit tests only; the Playwright suites in e2e/ run with `npm run test:e2e`.
export default defineConfig({ test: { include: ["test/**/*.test.ts"] } });
