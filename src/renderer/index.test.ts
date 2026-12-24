import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import { expect, it, vi } from "vitest";

const localRequire = createRequire(import.meta.url);
function registrations(overrides: Record<string, unknown> = {}) {
  const source = readFileSync(new URL("./index.tsx", import.meta.url), "utf8");
  const compiled = transformSync(source, { loader: "tsx", format: "cjs", target: "es2022", jsx: "automatic" }).code;
  const store = { enabled: true, loadExtension: vi.fn() };
  const feature = new Proxy(() => () => {}, {
    get: (_, property) => (property === "getInstanceOrCreate" ? () => store : feature),
  });
  const exports: Record<
    string,
    new () => {
      onActivate(): void;
      onDeactivate(): void;
      sanitizedExtensionId: string;
      globalPages: { components: { Page: () => unknown } }[];
      clusterPages: { components: { Page: () => unknown } }[];
      clusterPageMenus: { id?: string }[];
    }
  > = {};
  const module = { exports };
  runInNewContext(compiled, {
    exports,
    module,
    require: (name: string) => {
      if (["react/jsx-runtime", "mobx-react", "mobx"].includes(name)) return localRequire(name);
      if (name in overrides) return overrides[name];
      if (name === "@freelensapp/extensions")
        return { Common: { logger: { warn: vi.fn() } }, Renderer: { LensExtension: class {} } };
      if (name.endsWith("extension-info"))
        return { EXTENSION_ID: "example-extension", EXTENSION_DISPLAY_NAME: "Example" };
      return feature;
    },
  });
  return new module.exports.default();
}

it("lets the host wrap every registered page in observer exactly once", () => {
  const extension = registrations();
  const { observer } = localRequire("mobx-react");
  for (const page of [...extension.globalPages, ...extension.clusterPages]) {
    expect(() => observer(page.components.Page)).not.toThrow();
  }
});

it("registers unique sidebar identities while preserving the existing default identity", () => {
  const extension = registrations();
  const identities = extension.clusterPageMenus.map((item) =>
    item.id ? `${extension.sanitizedExtensionId}-${item.id}` : extension.sanitizedExtensionId,
  );
  expect(new Set(identities).size).toBe(identities.length);
  expect(identities[0]).toBe(extension.sanitizedExtensionId);
});

it("continues cleanup and releases IPC when a feature fails to stop", () => {
  const removeControls = vi.fn(() => {
    throw new Error("Host controls already removed");
  });
  const stopSearch = vi.fn();
  const disposeIpc = vi.fn();
  const extension = registrations({
    "./read-only": { startReadOnlyMode: () => removeControls },
    "./resource-search": { startResourceSearch: () => stopSearch },
    "./ipc": { initializeIpc: vi.fn(), disposeIpc },
  });
  extension.onActivate();
  extension.onDeactivate();
  expect(removeControls).toHaveBeenCalledOnce();
  expect(stopSearch).toHaveBeenCalledOnce();
  expect(disposeIpc).toHaveBeenCalledOnce();
});
