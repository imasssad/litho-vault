import { defineConfig } from "vitest/config";

// Each test file starts its own Hardhat node on a free port.
export default defineConfig({ test: { include: ["test/**/*.test.ts"], testTimeout: 180_000, hookTimeout: 120_000, fileParallelism: false } });
