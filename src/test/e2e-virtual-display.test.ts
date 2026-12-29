import { afterEach, expect, it, vi } from "vitest";
import { FreelensSession } from "../../e2e/app";

const mocks = vi.hoisted(() => ({ readFile: vi.fn(), realpath: vi.fn(), launch: vi.fn() }));
vi.mock("node:fs/promises", () => ({ readFile: mocks.readFile, realpath: mocks.realpath }));
vi.mock("@playwright/test", () => ({ _electron: { launch: mocks.launch } }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function start(platform: NodeJS.Platform, display: string) {
  vi.stubGlobal("process", { platform, env: { DISPLAY: display, E2E_ALLOW_VISIBLE_UI: "1" } });
  return new FreelensSession().start({} as Parameters<FreelensSession["start"]>[0]);
}

it("blocks desktop and forwarded displays before creating a profile even with the legacy opt-in", async () => {
  for (const platform of ["darwin", "win32"] as const) await expect(start(platform, ":0")).rejects.toThrow("Xvfb");
  for (const display of ["", "localhost:10.0", ":../1"]) await expect(start("linux", display)).rejects.toThrow("Xvfb");
  expect(mocks.readFile).not.toHaveBeenCalled();
  expect(mocks.launch).not.toHaveBeenCalled();
});

it("rejects a missing or stale display lock and a desktop X server", async () => {
  mocks.readFile.mockRejectedValueOnce(new Error("Missing lock")).mockResolvedValue(" 123\n");
  mocks.realpath.mockRejectedValueOnce(new Error("Missing process")).mockResolvedValue("/usr/bin/Xorg");
  for (let attempt = 0; attempt < 3; attempt++) await expect(start("linux", ":0")).rejects.toThrow("Xvfb");
  expect(mocks.launch).not.toHaveBeenCalled();
});

it("checks the exact Xvfb display owner before requiring the isolated test inputs", async () => {
  mocks.readFile.mockResolvedValue(" 123\n");
  mocks.realpath.mockResolvedValue("/usr/bin/Xvfb");
  await expect(start("linux", ":99.0")).rejects.toThrow("FREELENS_EXECUTABLE");
  expect(mocks.readFile).toHaveBeenCalledWith("/tmp/.X99-lock", "utf8");
  expect(mocks.realpath).toHaveBeenCalledWith("/proc/123/exe");
  expect(mocks.launch).not.toHaveBeenCalled();
});
