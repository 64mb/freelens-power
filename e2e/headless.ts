import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

const archive = process.env.EXTENSION_ARCHIVE;
if (!archive || !(await stat(archive)).isFile()) throw new Error("Set EXTENSION_ARCHIVE to the packed extension");
if (process.env.E2E_AI_LIVE) throw new Error("The isolated container runs scripted providers only");

const lock = JSON.parse(await readFile(new URL("./runtime-lock.json", import.meta.url), "utf8"));
const lane = process.env.E2E_LANE ?? "smoke";
if (lane !== "smoke" && lane !== "extended") throw new Error("Unknown E2E_LANE");
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const context = docker("context", "show");
const arch = docker("info", "--format", "{{.Architecture}}");
if (!["aarch64", "arm64", "x86_64", "amd64"].includes(arch)) throw new Error("Unsupported Docker architecture");
const app = arch === "aarch64" || arch === "arm64" ? lock.freelens.arm64 : lock.freelens;
const root = resolve(".e2e-runtime/headless");
const cache = join(root, app.sha256.slice(0, 16));
const appImage = join(cache, "Freelens.AppImage");
await mkdir(cache, { recursive: true });
async function provision(path: string, url: string, sha256: string) {
  const cached = existsSync(path);
  let binary: Buffer;
  if (cached) binary = await readFile(path);
  else {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Download failed: ${response.status} for ${url}`);
    binary = Buffer.from(await response.arrayBuffer());
  }
  if (createHash("sha256").update(binary).digest("hex") !== sha256) throw new Error(`Checksum mismatch for ${path}`);
  if (!cached) await writeFile(path, binary, { mode: 0o755 });
}
const platform = `${process.platform}-${process.arch === "x64" ? "amd64" : process.arch}`;
const digest = platform === "linux-amd64" ? lock.kind.sha256 : lock.kind.platformDigests[platform];
if (!digest) throw new Error(`Unsupported kind platform: ${platform}`);
const kind = join(root, `kind-${platform}-${lock.kind.version}`);
await provision(kind, new URL(`kind-${platform}`, lock.kind.url).href, digest);
await provision(appImage, app.url, app.sha256);

const image = `freelens-power-e2e:${lock.freelens.version}-${arch}`;
execFileSync("docker", ["build", "--builder", context, "--load", "-f", "e2e/headless.Dockerfile", "-t", image, cache], {
  stdio: "inherit",
});

const cluster = `power-e2e-${randomUUID()}`;
const node = `${cluster}-control-plane`;
const container = `${cluster}-runner`;
const work = await mkdtemp(join(root, "run-"));
const results = join(root, cluster);
const env = { ...process.env, KUBECONFIG: join(work, "kubeconfig"), KIND_EXPERIMENTAL_PROVIDER: "docker" };
let active: ChildProcess | undefined;
let interrupted = false;
function interrupt(signal: NodeJS.Signals) {
  if (interrupted) return;
  interrupted = true;
  process.exitCode = signal === "SIGINT" ? 130 : 143;
  // the attached Docker client can ignore [SIGTERM], the cleanup below removes its named container
  active?.kill(active.spawnargs[1] === "run" ? "SIGKILL" : "SIGTERM");
}
async function run(command: string, args: string[]) {
  if (interrupted) throw new Error("Interrupted");
  active = spawn(command, args, { env, stdio: "inherit" });
  const [code] = await once(active, "close");
  active = undefined;
  if (interrupted || code !== 0) throw new Error(`${command} failed with status ${code}`);
}
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
try {
  await mkdir(results);
  await copyFile(archive, join(work, "extension.tgz"));
  await copyFile("package.json", join(work, "package.json"));
  await cp("e2e", join(work, "e2e"), { recursive: true });
  // use the installed Playwright packages without mounting the checkout or a home directory
  let from = import.meta.url;
  for (const name of ["@playwright/test", "playwright", "playwright-core"]) {
    from = createRequire(from).resolve(`${name}/package.json`);
    await cp(dirname(from), join(work, "node_modules", name), { recursive: true });
  }
  try {
    await run(kind, ["create", "cluster", "--name", cluster, "--image", lock.nodes[lane], "--wait", "180s"]);
    // share only this disposable node's network namespace so fixtures can enforce loopback
    const config = execFileSync(kind, ["get", "kubeconfig", "--internal", "--name", cluster], {
      env,
      encoding: "utf8",
    })
      .replace(`https://${node}:6443`, "https://127.0.0.1:6443")
      .replaceAll(`kind-${cluster}`, "kind-power-e2e");
    if (!config.includes("server: https://127.0.0.1:6443")) throw new Error("Expected a loopback kind endpoint");
    await writeFile(env.KUBECONFIG, config, { mode: 0o600 });
    await run("docker", ["cp", `${node}:/usr/bin/kubectl`, join(work, "kubectl")]);
    await chmod(join(work, "kubectl"), 0o755);
    console.log(`Headless test output: ${results}`);
    await run("docker", [
      "run",
      "--name",
      container,
      "--sig-proxy=false",
      "--rm",
      "--init",
      "--shm-size=1g",
      "--network",
      `container:${node}`,
      "--mount",
      `type=bind,src=${work},dst=/work,readonly`,
      "--mount",
      `type=bind,src=${results},dst=/results`,
      "--env",
      `E2E_LANE=${lane}`,
      "--env",
      "CI=1",
      "--env",
      "PLAYWRIGHT_HTML_OUTPUT_DIR=/results/report",
      image,
      "--output=/results/tests",
      ...process.argv.slice(2),
    ]);
  } catch (error) {
    if (!interrupted) throw error;
  } finally {
    if (interrupted) spawnSync("docker", ["rm", "--force", container], { env, stdio: "ignore", timeout: 15000 });
    execFileSync(kind, ["delete", "cluster", "--name", cluster], { env, stdio: "inherit" });
  }
} finally {
  await rm(work, { recursive: true, force: true });
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
