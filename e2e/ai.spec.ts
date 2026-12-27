import { chmod, copyFile, mkdir, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { test as base, expect } from "@playwright/test";
import { createAiProbe } from "./ai-fixtures";
import { FreelensSession } from "./app";

const names = { codex: "Codex", claude: "Claude", pi: "Pi" };
type Provider = keyof typeof names;
const live = process.env.E2E_AI_LIVE;
if (live && (process.env.CI || !Object.hasOwn(names, live))) {
  throw new Error("Live AI tests require a local run and E2E_AI_LIVE=codex, claude or pi");
}
const model = live ? process.env.E2E_AI_MODEL : undefined;
if (live === "pi" && !model) throw new Error("Set E2E_AI_MODEL to a configured provider/model for Pi");
const providers: Provider[] = live
  ? [live as Provider]
  : process.env.E2E_LANE === "extended"
    ? ["codex", "claude", "pi"]
    : ["codex"];

async function prepareChat(session: FreelensSession, provider: Provider) {
  const store = join(session.profile, "Freelens", "extension-store", "freelens-power");
  await mkdir(store, { recursive: true });
  if (live === "claude") {
    // let the production settings filter and policy checks use the same files as a normal session
    const directory = join(session.profile, "Freelens", "home", ".claude");
    await mkdir(directory, { recursive: true });
    for (const file of ["settings.json", "remote-settings.json"]) {
      const source = join(homedir(), ".claude", file);
      try {
        await stat(source);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      await symlink(source, join(directory, file));
    }
  }
  await writeFile(
    join(store, "ai-preferences.json"),
    JSON.stringify({
      provider,
      enabled: true,
      model: provider === "codex" ? model : undefined,
      piModel: provider === "pi" ? (model ?? "example/gpt-6.3-astra") : undefined,
      claudeModel: provider === "claude" ? model : undefined,
    }),
  );
}

async function configureCli(session: FreelensSession, provider: Provider) {
  const env: Record<string, string> = {};
  if (live) {
    env.PATH = process.env.PATH!;
    if (provider === "codex") env.CODEX_HOME = process.env.CODEX_HOME || join(homedir(), ".codex");
    if (provider === "pi") env.PI_CODING_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  } else {
    // limit executable lookup to the fixture even when a real CLI is installed
    const bin = join(session.profile, "bin");
    await mkdir(bin);
    await symlink(process.execPath, join(bin, "node"));
    await copyFile(new URL("./ai-cli.cjs", import.meta.url), join(bin, provider));
    await chmod(join(bin, provider), 0o700);
    env.PATH = bin;
  }
  await session.app.evaluate((_, values) => {
    Object.assign(process.env, values);
  }, env);
}

// use the separate Playwright teardown budget even when an app or provider times out
const test = base.extend<{
  probe: Awaited<ReturnType<typeof createAiProbe>>;
  session: FreelensSession;
}>({
  probe: async ({}, use) => {
    const probe = await createAiProbe();
    try {
      await use(probe);
    } finally {
      await probe.cleanup();
    }
  },
  session: async ({}, use, info) => {
    const session = new FreelensSession();
    try {
      await use(session);
    } finally {
      await session.close(info);
    }
  },
});

if (live) test.describe.configure({ timeout: 480_000 });

for (const provider of providers) {
  test(`AI chat reads previous and current pod logs via ${live ? "live" : "scripted"} ${names[provider]}`, async ({
    session,
    probe,
  }, info) => {
    await session.start(info, { liveClaude: live === "claude" });
    await prepareChat(session, provider);
    await session.install(info);
    const frame = await session.cluster(info);
    await configureCli(session, provider);
    await frame.getByRole("button", { name: "Open AI assistant", exact: true }).click();
    const panel = frame.getByRole("complementary", { name: "AI assistant" });
    await panel
      .getByLabel("Message", { exact: true })
      .fill(
        `Find the pod in namespace ${probe.namespace} matching ${probe.labelSelector}. ` +
          "Read the previous and current logs of worker and the current logs of sidecar. " +
          "Return the exact pod name and those three complete marker values in that order. Use only these reads.",
      );
    await panel.getByRole("button", { name: "Send", exact: true }).click();
    const answer = panel.locator(".power-ai-message-assistant:not(.power-ai-partial-answer)");
    const error = panel.locator(".power-ai-error");
    await answer
      .or(error)
      .first()
      .waitFor({ timeout: live ? 180_000 : 45_000 });
    if (await error.isVisible()) throw new Error(`${names[provider]} chat failed: ${await error.innerText()}`);
    await expect(answer.locator("strong").first()).toContainText(names[provider]);
    const text = await answer.locator(".power-ai-markdown").innerText();
    expect(text).toContain(probe.pod);
    expect(text.match(/(?:worker-before|worker-now|sidecar-now)-[\da-f-]+/g)).toEqual([
      probe.previous,
      probe.current,
      probe.sidecar,
    ]);
    const activity = panel.locator(".power-ai-read-activity");
    await expect(activity.locator('[data-method="logs"][data-status="ok"]')).toHaveCount(3);
    if (!live) {
      await expect(activity.locator('[data-method="pods"][data-status="ok"]')).toHaveCount(1);
      await expect(activity.locator('[data-method="logs"][data-status="unavailable"]')).toContainText("bad request");
      await expect(activity.locator('[data-method="resources"][data-status="ok"]')).toHaveCount(1);
    }
  });
}
