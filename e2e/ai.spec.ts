import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { test as base, expect } from "@playwright/test";
import { createAiProbe } from "./ai-fixtures";
import { createAiRelay } from "./ai-relay";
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
    await mkdir(bin, { recursive: true });
    if (!existsSync(join(bin, "node"))) await symlink(process.execPath, join(bin, "node"));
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
      const summary = activity.locator("summary");
      await expect(summary).toContainText(/6 reads · 1 unavailable · [\d.]+ (?:ms|s) total/);
      if (provider === "codex") {
        await answer.screenshot({ path: info.outputPath("ai-read-collapsed.png"), animations: "disabled" });
      }
      await summary.click();
      const worker = activity.locator('[data-method="logs"][data-status="ok"]').filter({ hasText: "last 15 min" });
      await expect(worker).toContainText(probe.pod);
      await expect(worker).toContainText(/container worker · current · last 15 min · [1-9]\d* nonempty lines? sampled/);
      await expect(activity.locator('[data-method="pods"][data-status="ok"]')).toHaveCount(1);
      await expect(activity.locator('[data-method="logs"][data-status="unavailable"]')).toContainText("bad request");
      await expect(activity.locator('[data-method="resources"][data-status="ok"]')).toHaveCount(1);
      if (provider === "codex") {
        await expect.poll(() => activity.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
        await session.window.mouse.move(2, 2);
        await activity.screenshot({ path: info.outputPath("ai-read-details.png"), animations: "disabled" });
      }
    }
  });
}

if (!live) {
  test("AI chat remembers unsupported resource types across follow-ups with scripted Codex", async ({
    session,
  }, info) => {
    await session.start(info);
    await prepareChat(session, "codex");
    await session.install(info);
    const openChat = async () => {
      const frame = await session.cluster(info);
      await configureCli(session, "codex");
      await frame.getByRole("button", { name: "Open AI assistant", exact: true }).click();
      return frame.getByRole("complementary", { name: "AI assistant" });
    };
    let panel = await openChat();
    const answers = () => panel.locator(".power-ai-message-assistant:not(.power-ai-partial-answer)");
    const ask = async (question: string, expected: string) => {
      const index = await answers().count();
      await panel.getByLabel("Message", { exact: true }).fill(question);
      await panel.getByRole("button", { name: "Send", exact: true }).click();
      await expect(answers().nth(index).locator(".power-ai-markdown")).toHaveText(expected, { timeout: 45000 });
    };

    await ask("Probe unsupported access", "The read failed.");
    const activity = panel.locator(".power-ai-read-activity");
    await activity.locator("summary").click();
    await expect(activity.locator('[data-method="resources"][data-status="ok"]')).toContainText("ingresses/default");
    const failure = activity.locator('[data-method="resources"][data-status="unavailable"]');
    await expect(failure).toBeVisible();
    for (const value of ["widgets.example.com", "example.com/v1", "Widget"]) await expect(failure).toContainText(value);
    await expect(failure).not.toContainText(/namespace|selector|metadata.name|hidden-example|private-example/i);
    await expect.poll(() => activity.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await session.window.mouse.move(2, 2);
    await activity.screenshot({ path: info.outputPath("ai-read-unsupported.png"), animations: "disabled" });

    await ask("Why did it fail?", "Unsupported type.");
    if (process.env.E2E_LANE === "extended") {
      await session.close(info, false);
      await session.start(info);
      panel = await openChat();
      await expect(answers()).toHaveCount(2);
      await panel.getByText("1 unsupported request", { exact: true }).click();
      await expect(panel.locator('[data-status="unavailable"]')).toContainText("widgets.example.com");
    }
    await ask("Which type?", "widgets.example.com example.com/v1 Widget");
    await panel
      .locator(".power-ai-messages")
      .screenshot({ path: info.outputPath("ai-read-followup.png"), animations: "disabled" });
    await panel.getByRole("button", { name: "New chat", exact: true }).click();
    await expect(answers()).toHaveCount(0);
    await ask("Which type?", "No prior reads.");
  });
}

if (!live && process.env.E2E_LANE === "extended") {
  test("AI chat diagnoses a restarted pod and compares owned replicas with scripted Codex", async ({
    session,
    probe,
  }, info) => {
    const { deployment, replicas } = probe.createComparison();
    await session.start(info);
    await prepareChat(session, "codex");
    await session.install(info);
    const frame = await session.cluster(info);
    await configureCli(session, "codex");
    await frame.getByRole("button", { name: "Open AI assistant", exact: true }).click();
    const panel = frame.getByRole("complementary", { name: "AI assistant" });
    const answers = panel.locator(".power-ai-message-assistant:not(.power-ai-partial-answer)");
    const ask = async (question: string, count: number) => {
      await panel.getByLabel("Message", { exact: true }).fill(`Probe ${question} in ${probe.namespace}`);
      await panel.getByRole("button", { name: "Send", exact: true }).click();
      await expect(answers).toHaveCount(count, { timeout: 45000 });
      const answer = answers.nth(count - 1);
      await expect(answer.locator('[data-method="logs"][data-status="ok"]')).toHaveCount(2);
      await expect(answer.locator('[data-status="unavailable"]')).toHaveCount(0);
      return answer.locator(".power-ai-markdown").innerText();
    };
    const diagnosis = await ask(`diagnose ${probe.pod}`, 1);
    expect(diagnosis).toContain(`${probe.pod} ${probe.previous} ${probe.current}`);
    const comparison = await ask(`compare ${deployment}`, 2);
    for (const { name, marker } of replicas) expect(comparison).toContain(`${name} ${marker}`);
    expect(comparison).not.toContain(probe.pod);
    expect(comparison).not.toContain(probe.current);
  });

  for (const scenario of ["restricted", "switch", "interrupt"] as const) {
    test(`AI chat exercises ${scenario} access with scripted Codex`, async ({ session, probe }, info) => {
      const relay = scenario === "interrupt" ? await createAiRelay(probe.server) : undefined;
      try {
        await session.start(info, { isolatedConfig: probe.isolatedConfig(scenario, relay?.endpoint) });
        await prepareChat(session, "codex");
        await session.install(info);
        const frame = await session.cluster(info, scenario === "switch" ? "kind-power-e2e" : undefined);
        await configureCli(session, "codex");
        await frame.getByRole("button", { name: "Open AI assistant", exact: true }).click();
        const panel = frame.getByRole("complementary", { name: "AI assistant" });
        const question = `Exercise ${scenario} access in namespace ${probe.namespace} matching ${probe.labelSelector}`;
        await panel.getByLabel("Message", { exact: true }).fill(question);
        await panel.getByRole("button", { name: "Send", exact: true }).click();
        const stage = (name: string) => join(session.profile, "bin", name);
        const wait = (name: string) => expect.poll(() => existsSync(stage(name)), { timeout: 45000 }).toBe(true);
        const resume = (name: string) => writeFile(stage(`${name}.resume`), "");
        const answer = panel.locator(".power-ai-message-assistant:not(.power-ai-partial-answer) .power-ai-markdown");
        if (scenario === "switch") {
          await wait("ready");
          const other = await session.cluster(info, "kind-power-reader");
          expect(other.url()).not.toBe(frame.url());
          await other.getByRole("button", { name: "Open AI assistant", exact: true }).click();
          const otherPanel = other.getByRole("complementary", { name: "AI assistant" });
          await expect(otherPanel).toBeVisible();
          await resume("ready");
          await expect(answer).toContainText(probe.current);
          await expect(otherPanel).not.toContainText(probe.namespace);
          await expect(otherPanel).not.toContainText(probe.current);
          await expect(otherPanel.locator(".power-ai-message-assistant")).toHaveCount(0);
        } else if (relay) {
          await wait("ready");
          relay.interrupt();
          await resume("ready");
          await wait("retry");
          relay.resume();
          await resume("retry");
          await expect(answer).toContainText(probe.previous);
        } else {
          await expect(answer).toContainText("scoped reads only");
          await expect(panel).not.toContainText(probe.current);
        }
        await expect(answer).toContainText(probe.pod);
        const activity = panel.locator(".power-ai-read-activity");
        await expect(activity.locator('[data-method="pods"][data-status="ok"]')).toHaveCount(1);
        await expect(activity.locator('[data-method="pods"][data-status="unavailable"]')).toHaveCount(
          scenario === "restricted" ? 2 : 0,
        );
        await expect(activity.locator('[data-method="logs"][data-status="unavailable"]')).toHaveCount(
          scenario === "switch" ? 0 : 1,
        );
        await expect(activity.locator('[data-method="logs"][data-status="ok"]')).toHaveCount(
          scenario === "restricted" ? 0 : 1,
        );
        if (scenario === "restricted") {
          await activity.locator("summary").click();
          await session.window.mouse.move(2, 2);
          await activity.screenshot({ path: info.outputPath("ai-read-restricted.png"), animations: "disabled" });
        }
      } finally {
        relay?.close();
      }
    });
  }
}
