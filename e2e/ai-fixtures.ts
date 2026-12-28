import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const context = "kind-power-e2e";
const image =
  "docker.io/library/busybox:1.37.0@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e";

export async function createAiProbe() {
  const kubeconfig = process.env.KUBECONFIG;
  if (!kubeconfig) throw new Error("KUBECONFIG must point to an isolated kind cluster");
  const kubectl = process.env.E2E_KUBECTL || "kubectl";
  const run = (args: string[], input?: string, timeout = 15000) =>
    execFileSync(kubectl, args, {
      env: { ...process.env, KUBECONFIG: kubeconfig },
      encoding: "utf8",
      stdio: "pipe",
      input,
      timeout,
    }).trim();
  if (run(["config", "current-context"]) !== context) throw new Error("Refusing AI fixtures outside kind-power-e2e");
  const server = run(["config", "view", "--minify", "-o", "jsonpath={.clusters[0].cluster.server}"]);
  const url = new URL(server);
  if (url.protocol !== "https:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    throw new Error("AI fixture cluster must use a local kind API endpoint");

  const namespace = `power-ai-${randomUUID()}`;
  const owner = randomUUID();
  const pod = `log-probe-${randomUUID().slice(0, 8)}`;
  const app = "log-probe";
  const labelSelector = `app=${app}`;
  const target = ["--context", context, "--server", server];
  const scoped = [...target, "-n", namespace];
  const cleanup = async () => {
    run([...target, "delete", "namespace", "-l", `power-ai-run=${owner}`, "--ignore-not-found", "--wait=false"]);
  };
  const container = (name: string, script: string) => ({
    name,
    image,
    imagePullPolicy: "IfNotPresent",
    command: ["sh", "-ec", `marker=$(cat /proc/sys/kernel/random/uuid)\n${script}`],
    securityContext: {
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      runAsNonRoot: true,
      runAsUser: 1000,
      capabilities: { drop: ["ALL"] },
    },
  });
  const manifest = {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: pod, namespace, labels: { app } },
    spec: {
      automountServiceAccountToken: false,
      securityContext: { fsGroup: 1000 },
      terminationGracePeriodSeconds: 1,
      restartPolicy: "Always",
      volumes: [{ name: "state", emptyDir: {} }],
      containers: [
        {
          ...container(
            "worker",
            `
            if [ ! -f /state/started ]; then
              touch /state/started
              echo "ERROR synthetic previous worker failure marker=worker-before-$marker"
              exit 42
            fi
            while true; do
              echo "INFO synthetic worker recovered marker=worker-now-$marker"
              sleep 15
            done`,
          ),
          volumeMounts: [{ name: "state", mountPath: "/state" }],
        },
        container(
          "sidecar",
          `
          while true; do
            echo "INFO synthetic sidecar healthy marker=sidecar-now-$marker"
            sleep 15
          done`,
        ),
      ],
    },
  };
  try {
    run(
      [...target, "create", "-f", "-"],
      JSON.stringify({
        apiVersion: "v1",
        kind: "Namespace",
        metadata: { name: namespace, labels: { "power-ai-run": owner } },
      }),
    );
    run([...scoped, "create", "-f", "-"], JSON.stringify(manifest));
    for (const condition of [
      'jsonpath={.status.containerStatuses[?(@.name=="worker")].restartCount}=1',
      "condition=Ready",
    ]) {
      run([...scoped, "wait", `pod/${pod}`, `--for=${condition}`, "--timeout=90s"], undefined, 95000);
    }
    const marker = (name: string, prefix: string, previous = false) => {
      const line = run([...scoped, "logs", pod, "-c", name, "--tail=1", ...(previous ? ["--previous"] : [])]);
      const value = line.match(/ marker=([a-z-]+[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/)?.[1];
      if (!value?.startsWith(prefix)) throw new Error(`Missing AI probe log marker for ${prefix}`);
      return value;
    };
    return {
      namespace,
      server,
      createComparison() {
        const deployment = "replica-probe";
        // the standalone probe matches the deployment selector but has no [ReplicaSet] owner
        const template = {
          metadata: { labels: { app, fixture: deployment } },
          spec: {
            automountServiceAccountToken: false,
            terminationGracePeriodSeconds: 1,
            containers: [container("worker", 'echo "INFO replica marker=replica-$marker"; sleep 1800')],
          },
        };
        run(
          [...scoped, "create", "-f", "-"],
          JSON.stringify({
            apiVersion: "apps/v1",
            kind: "Deployment",
            metadata: { name: deployment, namespace },
            spec: { replicas: 2, selector: { matchLabels: { app } }, template },
          }),
        );
        run([...scoped, "rollout", "status", `deployment/${deployment}`, "--timeout=90s"], undefined, 95000);
        const names = run([...scoped, "get", "pods", "-l", `fixture=${deployment}`, "-o", "name"]).split("\n");
        if (names.length !== 2) throw new Error("Expected two comparison replicas");
        const replicas = names.map((resource) => {
          const line = run([...scoped, "logs", resource, "-c", "worker", "--tail=1"]);
          const marker = line.match(/ marker=(replica-[a-f0-9-]{36})$/)?.[1];
          if (!marker) throw new Error("Missing replica log marker");
          return { name: resource.replace(/^pod\//, ""), marker };
        });
        return { deployment, replicas };
      },
      isolatedConfig(mode: "restricted" | "switch" | "interrupt", endpoint = server) {
        const config = JSON.parse(run(["config", "view", "--minify", "--flatten", "--raw", "-o", "json"]));
        config.clusters[0].cluster.server = endpoint;
        if (mode === "interrupt") return JSON.stringify(config);
        const reader = "probe-reader";
        run([...scoped, "create", "serviceaccount", reader]);
        run([...scoped, "create", "role", reader, "--verb=get,list,watch", "--resource=pods"]);
        run([
          ...scoped,
          "create",
          "rolebinding",
          reader,
          `--role=${reader}`,
          `--serviceaccount=${namespace}:${reader}`,
        ]);
        const token = run([...scoped, "create", "token", reader, "--duration=10m"]);
        const name = mode === "switch" ? "kind-power-reader" : context;
        const restricted = { name, context: { cluster: config.clusters[0].name, user: reader, namespace } };
        const user = { name: reader, user: { token } };
        config.contexts = mode === "switch" ? [...config.contexts, restricted] : [restricted];
        config.users = mode === "switch" ? [...config.users, user] : [user];
        return JSON.stringify(config);
      },
      labelSelector,
      pod,
      previous: marker("worker", "worker-before-", true),
      current: marker("worker", "worker-now-"),
      sidecar: marker("sidecar", "sidecar-now-"),
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
