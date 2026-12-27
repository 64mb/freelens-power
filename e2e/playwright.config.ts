import { defineConfig } from "@playwright/test";

const live = Boolean(process.env.E2E_AI_LIVE);
const extended = !live && process.env.E2E_LANE === "extended";

export default defineConfig({
  testDir: ".",
  testMatch: live
    ? ["ai.spec.ts"]
    : ["ai.spec.ts", "extension.spec.ts", "helm.spec.ts", "dashboard.spec.ts", "catalog.spec.ts"],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  use: { actionTimeout: 30_000 },
  timeout: 300_000,
  expect: { timeout: 120_000 },
  outputDir: "../test-results",
  reporter: [["list"], ["html", { outputFolder: "../playwright-report", open: "never" }]],
  projects: (extended ? ["dark-wide", "light-narrow"] : ["dark-wide"]).map((name) => ({
    name,
  })),
});
