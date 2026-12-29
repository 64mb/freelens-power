# Real Freelens extension UI tests

This suite installs the exact freshly packed archive through the official Freelens 2 Extensions page in an isolated application profile. The host extracts it into its managed version-and-digest directory, which the suite verifies against the archive's SHA-256 digest. It does not install the archive's transitive dependencies separately, so required runtime modules must ship in the package. The suite verifies the enabled extension, actual Power settings entry point and isolated Electron user-data directory, then interacts with features using Playwright keyboard and pointer events. AI chat, Search, Diagnostics, Relationships, Settings, Power Logs, Dashboard, Catalog and Helm are independent tests, each with a fresh application profile.

`Checks` retains independent lint, type, build and unit jobs and also calls the fast Linux UI lane. The scheduled and manual `Extension UI` workflow adds a second Kubernetes version, a light/narrow profile, 1,200 ConfigMaps, a real application restart and index/churn checks. The release publisher runs the smoke suite on the exact archive it subsequently publishes, at the resolved merge revision. An unavailable app, cluster, index or interaction fails the lane rather than becoming a skipped success.

## Linux CI and local execution

Requirements: Linux x64, Node 24, pnpm, Docker, Xvfb and the desktop libraries listed in the workflow. The provisioning script downloads the official Freelens AppImage, kind and kubectl with the versions and SHA-256 digests recorded in `runtime-lock.json`. Kubernetes node images are pinned by digest. Update the lock intentionally after reviewing upstream releases.

```sh
pnpm install --frozen-lockfile
pnpm build
mkdir -p .e2e-runtime/package
pnpm pack --pack-destination .e2e-runtime/package
pnpm test:e2e:provision
export KUBECONFIG="$PWD/.e2e-runtime/kubeconfig"
export FREELENS_EXECUTABLE="$PWD/.e2e-runtime/squashfs-root/freelens"
export E2E_KUBECTL="$PWD/.e2e-runtime/bin/kubectl"
export EXTENSION_ARCHIVE="$(find "$PWD/.e2e-runtime/package" -name '*.tgz' -print -quit)"
xvfb-run --auto-servernum pnpm test:e2e
node e2e/provision.mjs --cleanup
```

Use a directory containing only the archive to test. Set `E2E_LANE=extended` for the extended project matrix. `pnpm type:check:e2e` checks harness types without launching the app. `pnpm test:e2e --list` verifies test discovery only and is not UI validation.

## Headless tests from macOS

Run the Linux app under Xvfb inside a local Docker container. The macOS test launcher refuses to start desktop Freelens. Keep the desktop app for published release operations.

Install the project dependencies, Docker with Buildx and Colima. Start Colima if needed. The example uses its Docker context for one command, leaving the active context alone.

```sh
colima start --activate=false --save-config=false --cpu 4 --memory 6
pnpm build
mkdir -p .e2e-runtime/package
pnpm pack --pack-destination .e2e-runtime/package
export EXTENSION_ARCHIVE="$PWD/.e2e-runtime/package/64mb-freelens-power-$(node -p "require('./package.json').version").tgz"
DOCKER_CONTEXT=colima pnpm test:e2e:headless ai.spec.ts
```

Omit `ai.spec.ts` to run the full suite. Set `E2E_LANE=extended` for both themes, restart checks and the second Kubernetes version. The runner verifies and caches the pinned ARM64 or AMD64 AppImage and kind binary, uses the installed Playwright packages and copies kubectl from a new kind node. It shares the disposable node's network namespace for loopback API access. Each run removes its own cluster and temporary inputs and keeps screenshots and reports under `.e2e-runtime/headless/power-e2e-*/`. The report stays closed. The container uses scripted providers only.

## Isolation and artifacts

Every project starts with a new `FREELENS_INTEGRATION_TESTING_DIR` under the OS temporary directory, with its own home, kubeconfig, extension directory and user settings. Native kubeconfig sync entries are explicitly restricted to the isolated test kubeconfig, and a plain shell avoids importing a developer shell configuration. Catalog bootstrap expects one context except in the two-context switch test. The extended restart reuses only this test profile. Fixtures refuse any current context other than `kind-power-e2e`. Never pass a real cluster kubeconfig. Automated chat tests use a local script in place of each provider CLI. Live provider requests require an explicit local opt-in.

Only synthetic, neutral fixture data is used, including a recognizable synthetic sensitive value. The suite checks that value is absent from search database files. It does not upload the profile, kubeconfig, database, full API bodies or application stdout. Failure traces retain screenshots and input actions with DOM/network snapshots disabled. PNG captures and the HTML report are retained for seven days in CI.

Screenshots capture the extension search, drawer, Diagnostics, Relationships, settings and Power Logs. Power Logs captures include filtered line details, reviewed and attached AI context, SQL results, DaemonSet sources, Pod container selection and native fallback. Hover, pressed and focus settings states are captured. Press geometry, viewport containment and absence of overlapping section buttons are asserted directly. Light/dark text contrast is checked to avoid mislabeled theme captures. These captures are review artifacts, not approved pixel-comparison baselines. Baselines must be recorded and reviewed on the fixed Linux runner before adding pixel-diff gates; Linux captures do not validate macOS rendering.

## AI chat and container logs

Run `xvfb-run --auto-servernum pnpm test:e2e --grep 'AI chat'` with the isolated cluster, app and archive configured above. Smoke exercises the Codex protocol. The extended lane also exercises Claude and Pi in both display profiles. Each test installs the package, connects to kind, opens the chat panel, sends a question and checks the final rendered answer and read activity.

The fixture creates a temporary namespace and a pod with two containers. The worker exits once with code 42. Each container instance generates its own random marker at runtime. The test compares the response against independent `kubectl logs` reads for the previous worker, current worker and sidecar, then deletes the namespace. Scripted runs also check the missing-container error, recovery with explicit container names and pod events. Only the fixture executables are on the chat process search path.

The extended scripted lane checks namespace-only pod access with a short-lived service account, denied log and out-of-scope pod reads, and recovery after interrupting the profile’s loopback TCP relay. A second catalog context uses the restricted identity on the same kind cluster. Switching to it during a pending answer must keep the original conversation and log evidence in the first frame.

The extended scripted Codex diagnostics test asks two separate questions. It checks automatic selection of the restarted worker, its previous and current markers and pod events. It then compares a two-replica Deployment against independent `kubectl logs` reads. The standalone probe shares the Deployment selector and must be excluded from the comparison.

### Local live providers

Run a single provider against a disposable cluster containing only synthetic data. These commands send the prompt and requested cluster evidence to the selected provider and can incur usage charges. They require a signed-in CLI, use a single dark profile even in the extended lane and are rejected in CI. The live test uses a new Freelens profile and the selected local CLI account. It checks the three markers without forcing the model to make a failed read.

```sh
E2E_AI_LIVE=codex xvfb-run --auto-servernum pnpm test:e2e
E2E_AI_LIVE=claude xvfb-run --auto-servernum pnpm test:e2e
E2E_AI_LIVE=pi E2E_AI_MODEL=openai-codex/gpt-6.3-astra xvfb-run --auto-servernum pnpm test:e2e
```

Codex uses `CODEX_HOME` or the default Codex directory. Pi uses `PI_CODING_AGENT_DIR` or the default Pi agent directory and requires a configured `provider/model` ID. The live Claude profile links the local CLI settings and managed policy files when present. Its Electron process receives the current username and supported Anthropic authentication, endpoint and certificate variables. Codex and Claude accept an optional `E2E_AI_MODEL` override. The tests never import the developer's kubeconfig or regular Freelens preferences.

## Power Logs

The Power Logs test creates a three-replica Deployment with two containers per Pod and a DaemonSet in a dedicated fixture namespace. BusyBox is pinned by digest and emits synthetic structured info/error records, warning lines and a nested credential sentinel. Fixture setup checks both the isolated context and local HTTPS API endpoint before applying resources and waits for both rollouts.

The test opens Logs through native workload and Pod drawers, checks six Deployment sources and live polling, filters by message/level/container, expands structured fields and checks viewport geometry and bounded rendered rows. It creates a real temporary capture, runs native SQLite count and JSON extraction queries, cancels an expensive query and verifies reuse, exports NDJSON and checks its row count and Pod/container coverage, then deletes the capture. Export uses the real UI, IPC, SQLite worker and file writing; only the native save dialog response is replaced with an isolated profile path and restored afterward. It reviews redacted evidence, attaches it to AI context without sending a message, checks DaemonSet and Pod container selection, opens a native Pod log tab, and verifies the native Logs action returns when Power Logs is disabled. The extended lane also checks persisted Power Logs disablement and AI enablement after restarting the application. Run this case alone with `xvfb-run --auto-servernum pnpm test:e2e --grep 'Power Logs'` after the normal provisioning and packing steps.

These assertions are automated coverage, not a claim that every platform/project has passed. The Power Logs UI case does not exercise native operating-system save dialog interaction, historical container restarts, workload ownership changes, fair-poll delivery from every source, capture expiry or storage limits, query result pagination, or every supported workload kind. Those require separate explicit cases; unit tests cover additional collector, backend and renderer behavior. Screenshots remain review artifacts rather than pixel baselines.

## Helm

The Helm smoke test creates two synthetic Helm release Secrets in its own namespace, with a latest Failed revision and an older Deployed revision. Fixture writes and cleanup require explicit test environment variables, the isolated kind context and a local HTTPS API endpoint. The test verifies default-off behavior, native sidebar fallback, opt-in release listing, background App Version, historical read-only YAML, Latest and Last deployed comparison baselines, cancellation of native rollback confirmation, and Read only hiding edit actions. It checks that cancellation leaves exactly the two fixture revisions. Run it alone with `xvfb-run --auto-servernum pnpm test:e2e --grep 'Helm native fallback'` after provisioning and packing.

The CI smoke test does not execute Helm upgrade or rollback mutations. Mutation guards, stale identities, cancellation and concurrency have focused unit coverage; real mutation checks require a separate explicitly isolated chart fixture. Visual screenshots are review evidence, not pixel baselines.

## Coverage limits

The current executable lane covers double Shift and keyboard search, a result beyond 500 objects, Secret/ConfigMap/CRD/custom objects, a trusted drawer click, Diagnostics tabs, Relationships toggle persistence, official Gateway API CRDs with explicitly synthetic route statuses and a real graph-to-drawer click, and settings focus, press geometry and independent resource-search enablement. The extended lane exercises restart, persisted search disablement, ConfigMap creation with explicit inventory refresh, and metadata database inspection including the synthetic Secret value in raw and base64 form. Outside AI chat, fault injection, RBAC changes, deletion/recreation, quota/corruption, Gateway-controller reconciliation, arbitrary Dashboard websites, package upgrades and uninstall are outside this suite. Real provider processes are covered only by the optional local AI tests. Add those as explicit cases with isolated fixtures rather than treating setup screenshots or skipped tests as evidence.

### Desktop-safe UI testing

Use the headless runner on macOS and `xvfb-run --auto-servernum pnpm test:e2e` on a provisioned Linux host. The launcher checks the local display lock and its Xvfb process before starting Electron. The CI UI workflow already uses Xvfb.

On Linux, closing the isolated app also terminates native Kubernetes proxies only when both the executable name and the exact temporary test-profile environment match. This prevents inherited proxy pipes from delaying Playwright shutdown and leaves other app instances untouched.

## Dashboard scrollbars

The Dashboard case uses a loopback website with overflowing content and an image response held until cleanup. After an initial complete load, it refreshes the card and checks scrollbar visibility while the next document remains interactive with unfinished resources. It verifies hidden grid scrollbars, visible expanded scrollbars, restoration after collapse, and live pinned-window size changes across XS, S, M, L and XL. It closes the pinned window and the isolated profile without connecting to a cluster or contacting external websites. Run it alone with `xvfb-run --auto-servernum pnpm test:e2e --grep "Dashboard scrollbar"`. These checks cover native document scrollbars, not custom website scroll controls, nested frames or shadow DOM.

## Catalog and kubeconfig editing

The Catalog case navigates through the pinnable Clusters shortcut, checks native action icons, and opens the built-in YAML editor from a cluster menu. It edits only the kubeconfig copied into the isolated session profile, verifies explicit Save and external-file conflict handling, and checks unsaved-change dismissal, reload confirmation, editor sizing and Monaco Find behavior. It never edits the original fixture kubeconfig or a normal Freelens profile.
