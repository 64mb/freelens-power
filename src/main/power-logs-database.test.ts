import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type LogCapture,
  type LogRecord,
  POWER_LOGS_STORAGE_FULL,
  POWER_LOGS_STORAGE_MAX_BYTES,
} from "../common/power-logs";
import { applyPowerLogsLimits } from "../common/power-logs-limits";
import { PowerLogsDatabase } from "./power-logs-database";
import { type PowerLogsQuerySnapshot, runPowerLogsQuery } from "./power-logs-query";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, rmSync: vi.fn(fs.rmSync) };
});

const partition = { clusterId: "cluster-example", contextId: "context-example" };
const target = { kind: "Pod" as const, namespace: "example", name: "example", uid: "uid-example" };
const record: LogRecord = {
  timestamp: 1000,
  pod: "example",
  podUid: "uid-example",
  container: "app",
  level: "info",
  message: "example message",
  fieldsJson: '{"count":3}',
};
const databases: PowerLogsDatabase[] = [];
afterEach(() => {
  applyPowerLogsLimits(undefined);
  for (const db of databases.splice(0)) db.close();
});
function database() {
  const directory = mkdtempSync(join(tmpdir(), "power-logs-test-"));
  const db = new PowerLogsDatabase(directory);
  databases.push(db);
  return { db, directory };
}
async function capture(db: PowerLogsDatabase) {
  const result = (await db.run({ ...partition, operation: "create", target })) as LogCapture;
  await db.run({ ...partition, operation: "append", captureId: result.id, records: [record] });
  await db.run({ ...partition, operation: "finish", captureId: result.id, partial: false, notes: [] });
  return result.id;
}
async function query(db: PowerLogsDatabase, captureId: string, sql: string, queryId = "query-example") {
  const snapshot = (await db.run({
    ...partition,
    operation: "query",
    captureId,
    sql,
    queryId,
  })) as PowerLogsQuerySnapshot;
  return runPowerLogsQuery(snapshot.database, sql);
}

describe("temporary native log captures", () => {
  it("rejects linked storage roots before changing permissions or cleaning pending captures", () => {
    const root = mkdtempSync(join(tmpdir(), "power-logs-root-"));
    try {
      const outside = join(root, "outside");
      const pending = join(outside, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pending");
      mkdirSync(pending, { recursive: true });
      const mode = statSync(outside).mode;
      const link = join(root, "link");
      symlinkSync(outside, link);
      expect(() => new PowerLogsDatabase(link)).toThrow("unavailable");
      expect(() => new PowerLogsDatabase(join(root, "session"), link)).toThrow("unavailable");
      expect(existsSync(pending)).toBe(true);
      expect(statSync(outside).mode).toBe(mode);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("keeps existing capture capacity and expiry when settings change", async () => {
    const { db } = database();
    applyPowerLogsLimits({ captureRows: 2, ttlMs: 120000 });
    const created = (await db.run({ ...partition, operation: "create", target })) as LogCapture;
    applyPowerLogsLimits({ captureRows: 1, ttlMs: 60000 });
    await db.run({ ...partition, operation: "append", captureId: created.id, records: [record, record] });
    const current = (await db.run({ ...partition, operation: "list" })) as LogCapture[];
    expect(current[0]).toMatchObject({ rows: 2, expiresAt: created.expiresAt });
    const next = (await db.run({ ...partition, operation: "create", target })) as LogCapture;
    expect(next.expiresAt - next.createdAt).toBe(60000);
    await expect(
      db.run({ ...partition, operation: "append", captureId: next.id, records: [record, record] }),
    ).rejects.toThrow("limit");
  });
  it("spools privately, materializes typed records only on finish and purges on close", async () => {
    const { db, directory } = database();
    const created = (await db.run({ ...partition, operation: "create", target })) as LogCapture;
    const spool = db.exportPath({ ...partition, operation: "export", captureId: created.id });
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(spool).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(directory, created.id))).toEqual(["logs.ndjson"]);
    await db.run({ ...partition, operation: "append", captureId: created.id, records: [record] });
    expect(JSON.parse(readFileSync(spool, "utf8").trim())).toEqual({ ...record, previous: false });
    await db.run({
      ...partition,
      operation: "finish",
      captureId: created.id,
      partial: true,
      notes: ["Capture interrupted"],
    });
    expect(
      (await query(db, created.id, "SELECT timestamp, message, json_extract(fieldsJson, '$.count') FROM logs")).rows,
    ).toEqual([[1000, "example message", 3]]);
    expect(await db.run({ ...partition, operation: "list" })).toEqual([
      expect.objectContaining({ state: "partial", rows: 1 }),
    ]);
    db.close();
    expect(existsSync(directory)).toBe(false);
  });
  it("keeps the spool and collecting state after a failed materialization so finish can retry", async () => {
    const { db, directory } = database();
    const created = (await db.run({ ...partition, operation: "create", target })) as LogCapture;
    await db.run({ ...partition, operation: "append", captureId: created.id, records: [record] });
    const spool = db.exportPath({ ...partition, operation: "export", captureId: created.id });
    const length = statSync(spool).size;
    appendFileSync(spool, "invalid json\n");
    await expect(
      db.run({ ...partition, operation: "finish", captureId: created.id, partial: true, notes: [] }),
    ).rejects.toThrow("storage unavailable");
    expect(existsSync(join(directory, created.id, "logs.sqlite"))).toBe(false);
    expect(await db.run({ ...partition, operation: "list" })).toEqual([
      expect.objectContaining({ state: "collecting", rows: 1 }),
    ]);
    truncateSync(spool, length);
    await db.run({ ...partition, operation: "finish", captureId: created.id, partial: true, notes: [] });
    expect((await query(db, created.id, "SELECT count(*) FROM logs")).rows).toEqual([[1]]);
    expect(statSync(join(directory, created.id, "logs.sqlite")).mode & 0o777).toBe(0o600);
  });
  it("keeps previous and current container records distinguishable", async () => {
    const { db } = database();
    const created = (await db.run({ ...partition, operation: "create", target })) as LogCapture;
    await db.run({
      ...partition,
      operation: "append",
      captureId: created.id,
      records: [record, { ...record, previous: true }],
    });
    await db.run({ ...partition, operation: "finish", captureId: created.id, partial: false, notes: [] });
    expect(
      (await query(db, created.id, "SELECT previous, count(*) FROM logs GROUP BY previous ORDER BY previous")).rows,
    ).toEqual([
      [0, 1],
      [1, 1],
    ]);
  });
  it("isolates captures by context, caps capture count and removes deleted data", async () => {
    const { db } = database();
    const id = await capture(db);
    await expect(db.run({ ...partition, contextId: "other", operation: "delete", captureId: id })).rejects.toThrow(
      "unavailable",
    );
    await capture(db);
    await capture(db);
    await expect(capture(db)).rejects.toThrow("limit");
    const spool = db.exportPath({ ...partition, operation: "export", captureId: id });
    await db.run({ ...partition, operation: "delete", captureId: id });
    expect(existsSync(spool)).toBe(false);
  });
  it("rejects mutations, multiple statements, external readers and configuration changes", async () => {
    const { db } = database();
    const id = await capture(db);
    for (const sql of [
      "DELETE FROM logs",
      "UPDATE logs SET absent_column=1",
      "SELECT 1; SELECT 2",
      "SET threads=8",
      "INSTALL json",
      "COPY logs TO '/tmp/forbidden-log-export'",
      "ATTACH DATABASE 'forbidden' AS external",
      "PRAGMA table_info(logs)",
    ])
      await expect(query(db, id, sql)).rejects.toThrow();
    for (const sql of [
      "SELECT load_extension('forbidden')",
      "SELECT * FROM sqlite_master",
      "SELECT * FROM pragma_table_info('logs')",
    ]) {
      const denied = await query(db, id, sql);
      expect(denied.rows).toEqual([]);
      expect(denied.error).toBeTruthy();
      expect(denied.error).not.toContain("forbidden");
    }
    expect(
      (await query(db, id, "-- safe comment\n WITH example AS (SELECT * FROM logs) SELECT count(*) FROM example")).rows,
    ).toEqual([[1]]);
    expect((await query(db, id, "EXPLAIN SELECT * FROM logs")).rows.length).toBeGreaterThan(0);
  });
  it("returns bounded guidance without SQL values", async () => {
    const { db } = database();
    const id = await capture(db);
    const invalid = await query(db, id, "SELECT absent_column FROM logs");
    expect(invalid.error).toContain("Check SQL syntax");
    expect(invalid.rows).toEqual([]);
    expect((await query(db, id, "SELECT 42")).rows).toEqual([[42]]);
  });
  it("caps streaming results and preserves nulls, duplicate labels and large integers", async () => {
    const { db } = database();
    const id = await capture(db);
    const capped = await query(
      db,
      id,
      "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<2000) SELECT x FROM n",
    );
    expect(capped.rows).toHaveLength(1000);
    expect(capped.truncated).toBe(true);
    expect((await query(db, id, "SELECT NULL AS x, 9007199254740993 AS x")).rows).toEqual([[null, "9007199254740993"]]);
    expect((await query(db, id, "SELECT ';' AS x; -- trailing comment")).rows).toEqual([[";"]]);
  });
  it.each([
    "EBUSY",
    "EPERM",
  ])("hides expired snapshots locked with %s and retries cleanup without disrupting live captures", async (code) => {
    vi.useFakeTimers();
    const { db } = database();
    const expired = await capture(db);
    const spool = db.exportPath({ ...partition, operation: "export", captureId: expired });
    vi.setSystemTime(Date.now() + 30 * 60 * 1000);
    const live = await capture(db);
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const remove = vi.mocked(rmSync).mockImplementation((path, options) => {
      if (path === join(spool, "..")) throw Object.assign(new Error("locked"), { code });
      actual.rmSync(path, options);
    });
    try {
      vi.setSystemTime(Date.now() + 30 * 60 * 1000 + 1);
      expect(() => vi.advanceTimersByTime(30000)).not.toThrow();
      expect(existsSync(spool)).toBe(true);
      expect(await db.run({ ...partition, operation: "list" })).toEqual([expect.objectContaining({ id: live })]);
      await expect(query(db, expired, "SELECT 1")).rejects.toThrow("unavailable");
      expect(() => db.exportPath({ ...partition, operation: "export", captureId: expired })).toThrow("unavailable");
      expect((await query(db, live, "SELECT count(*) FROM logs")).rows).toEqual([[1]]);
      remove.mockImplementation(actual.rmSync);
      vi.advanceTimersByTime(30000);
      expect(existsSync(spool)).toBe(false);
      expect((await query(db, live, "SELECT count(*) FROM logs")).rows).toEqual([[1]]);
    } finally {
      remove.mockImplementation(actual.rmSync);
      vi.useRealTimers();
    }
  });
  it("expires captures without restoring data into a new engine", async () => {
    const { db, directory } = database();
    const id = await capture(db);
    const spool = db.exportPath({ ...partition, operation: "export", captureId: id });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 60 * 60 * 1000 + 1);
    try {
      expect(await db.run({ ...partition, operation: "list" })).toEqual([]);
      expect(existsSync(spool)).toBe(false);
    } finally {
      clock.mockRestore();
    }
    db.close();
    const fresh = new PowerLogsDatabase(directory);
    databases.push(fresh);
    expect(await fresh.run({ ...partition, operation: "list" })).toEqual([]);
  });
  it("rejects oversized append batches and appending after finish", async () => {
    const { db } = database();
    const result = (await db.run({ ...partition, operation: "create", target })) as LogCapture;
    await expect(
      db.run({ ...partition, operation: "append", captureId: result.id, records: Array(1001).fill(record) }),
    ).rejects.toThrow("limit");
    await expect(
      db.run({
        ...partition,
        operation: "append",
        captureId: result.id,
        records: Array(1000).fill({ ...record, message: "x".repeat(3000) }),
      }),
    ).rejects.toThrow("limit");
    await db.run({ ...partition, operation: "finish", captureId: result.id, partial: false, notes: [] });
    await expect(
      db.run({ ...partition, operation: "append", captureId: result.id, records: [record] }),
    ).rejects.toThrow("complete");
    expect((await query(db, result.id, "SELECT count(*) FROM logs")).rows).toEqual([[0]]);
  });
  it("does not interrupt another capture query when removing a snapshot", async () => {
    const { db } = database();
    const first = await capture(db),
      second = await capture(db);
    const pending = query(db, second, "SELECT 42");
    await db.run({ ...partition, operation: "delete", captureId: first });
    expect((await pending).rows).toEqual([[42]]);
  });
});

it("keeps independent SQL drafts only in temporary capture metadata without executing them", async () => {
  const { db, directory } = database();
  const collecting = (await db.run({ ...partition, operation: "create", target })) as LogCapture;
  expect(collecting.lastSql).toBeUndefined();
  const draft = "DROP TABLE logs; -- incomplete editable draft\nSELECT '";
  const updated = (await db.run({
    ...partition,
    operation: "save-sql",
    captureId: collecting.id,
    sql: draft,
  })) as LogCapture;
  expect(updated).toMatchObject({ id: collecting.id, lastSql: draft, state: "collecting", rows: 0, bytes: 0 });
  expect(readdirSync(join(directory, collecting.id))).toEqual(["logs.ndjson"]);
  const ready = await capture(db);
  await db.run({ ...partition, operation: "save-sql", captureId: ready, sql: "DELETE FROM logs" });
  const listed = (await db.run({ ...partition, operation: "list" })) as LogCapture[];
  expect(listed.map(({ id, lastSql }) => ({ id, lastSql }))).toEqual([
    { id: collecting.id, lastSql: draft },
    { id: ready, lastSql: "DELETE FROM logs" },
  ]);
  expect((await query(db, ready, "SELECT count(*) FROM logs")).rows).toEqual([[1]]);
  updated.lastSql = "renderer mutation";
  expect(((await db.run({ ...partition, operation: "list" })) as LogCapture[])[0].lastSql).toBe(draft);
  await db.run({ ...partition, operation: "delete", captureId: collecting.id });
  expect(await db.run({ ...partition, operation: "list" })).toEqual([
    expect.objectContaining({ id: ready, lastSql: "DELETE FROM logs" }),
  ]);
  await expect(
    db.run({ ...partition, operation: "save-sql", captureId: collecting.id, sql: "replacement" }),
  ).rejects.toThrow("unavailable");
});

it("bounds SQL drafts, preserves whitespace and blank drafts, and enforces capture ownership and expiry", async () => {
  const { db } = database();
  const id = await capture(db);
  for (const sql of ["x".repeat(65536), " \n\t", ""]) {
    expect(await db.run({ ...partition, operation: "save-sql", captureId: id, sql })).toMatchObject({ lastSql: sql });
  }
  for (const sql of ["x".repeat(65537), "SELECT\0", undefined]) {
    await expect(db.run({ ...partition, operation: "save-sql", captureId: id, sql: sql as string })).rejects.toThrow(
      "Invalid SQL draft",
    );
  }
  for (const changed of [{ contextId: "another" }, { clusterId: "another" }]) {
    await expect(
      db.run({ ...partition, ...changed, operation: "save-sql", captureId: id, sql: "changed" }),
    ).rejects.toThrow("unavailable");
  }
  expect(await db.run({ ...partition, operation: "list" })).toEqual([expect.objectContaining({ id, lastSql: "" })]);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60 * 60 * 1000 + 1);
  try {
    await expect(db.run({ ...partition, operation: "save-sql", captureId: id, sql: "expired" })).rejects.toThrow(
      "unavailable",
    );
    expect(await db.run({ ...partition, operation: "list" })).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

it("retains saved snapshots, drafts and partition isolation across expiry and restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "power-logs-persistent-test-"));
  const saved = join(root, "saved");
  const db = new PowerLogsDatabase(join(root, "session-one"), saved);
  databases.push(db);
  try {
    const id = await capture(db);
    await db.run({ ...partition, operation: "set-persistent", captureId: id, persistent: true });
    await db.run({ ...partition, operation: "save-sql", captureId: id, sql: "SELECT message FROM logs" });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7200000);
    expect((await query(db, id, "SELECT message FROM logs")).rows).toEqual([["example message"]]);
    db.close();
    const restored = new PowerLogsDatabase(join(root, "session-two"), saved);
    databases.push(restored);
    expect(await restored.run({ ...partition, operation: "list" })).toEqual([
      expect.objectContaining({ id, persistent: true, lastSql: "SELECT message FROM logs" }),
    ]);
    expect(await restored.run({ ...partition, contextId: "different", operation: "list" })).toEqual([]);
    expect((await query(restored, id, "SELECT message FROM logs")).rows).toEqual([["example message"]]);
    applyPowerLogsLimits({ captures: 1 });
    await expect(restored.run({ ...partition, operation: "create", target })).rejects.toThrow("limit");
    const unpinned = (await restored.run({
      ...partition,
      operation: "set-persistent",
      captureId: id,
      persistent: false,
    })) as LogCapture;
    expect(unpinned.expiresAt).toBe(Date.now() + 3600000);
    expect(
      await restored.run({ ...partition, operation: "set-persistent", captureId: id, persistent: true }),
    ).toMatchObject({ persistent: true });
    await restored.run({ ...partition, operation: "set-persistent", captureId: id, persistent: false });
    restored.close();
    expect(readdirSync(saved)).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  }
});

it("requires a finished snapshot and its owning partition before persistence changes", async () => {
  const { db } = database();
  const created = (await db.run({ ...partition, operation: "create", target })) as LogCapture;
  await expect(
    db.run({ ...partition, operation: "set-persistent", captureId: created.id, persistent: true }),
  ).rejects.toThrow("Finish capture");
  await db.run({ ...partition, operation: "finish", captureId: created.id, partial: false, notes: [] });
  await expect(
    db.run({
      ...partition,
      contextId: "different",
      operation: "set-persistent",
      captureId: created.id,
      persistent: true,
    }),
  ).rejects.toThrow("unavailable");
});

it("removes retired temporary files before releasing pinned capture capacity", async () => {
  const root = mkdtempSync(join(tmpdir(), "power-logs-retired-test-"));
  const session = join(root, "session"),
    saved = join(root, "saved");
  const db = new PowerLogsDatabase(session, saved);
  databases.push(db);
  try {
    applyPowerLogsLimits({ captures: 1 });
    for (let iteration = 0; iteration < 4; iteration++) {
      const id = await capture(db);
      const original = db.exportPath({ ...partition, operation: "export", captureId: id });
      await db.run({ ...partition, operation: "set-persistent", captureId: id, persistent: true });
      expect(existsSync(original)).toBe(true);
      expect(runPowerLogsQuery(join(session, id, "logs.sqlite"), "SELECT message FROM logs").rows).toEqual([
        ["example message"],
      ]);
      expect(readdirSync(session)).toEqual([id]);
      await db.run({ ...partition, operation: "delete", captureId: id });
      expect(readdirSync(session)).toEqual([]);
      expect(readdirSync(saved)).toEqual([]);
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("cleans interrupted pin staging directories without following unrelated links", () => {
  const root = mkdtempSync(join(tmpdir(), "power-logs-pending-test-"));
  const saved = join(root, "saved"),
    outside = join(root, "outside");
  mkdirSync(saved);
  mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "untouched");
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  mkdirSync(join(saved, `${id}.pending`));
  writeFileSync(join(saved, `${id}.pending`, "partial"), "incomplete");
  symlinkSync(outside, join(saved, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.pending"));
  const db = new PowerLogsDatabase(join(root, "session"), saved);
  try {
    expect(existsSync(join(saved, `${id}.pending`))).toBe(false);
    expect(readFileSync(join(outside, "keep"), "utf8")).toBe("untouched");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("bounds saved and temporary pools separately across context changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "power-logs-pools-"));
  const db = new PowerLogsDatabase(join(root, "session"), join(root, "saved"));
  databases.push(db);
  applyPowerLogsLimits({ captures: 1 });
  const other = { ...partition, contextId: "other-context" };
  try {
    const pinned = await capture(db);
    await db.run({ ...partition, operation: "set-persistent", captureId: pinned, persistent: true });
    await expect(db.run({ ...partition, operation: "create", target })).rejects.toThrow("limit");
    const temporary = (await db.run({ ...other, operation: "create", target })) as LogCapture;
    await db.run({ ...other, operation: "finish", captureId: temporary.id, partial: false, notes: [] });
    await expect(db.run({ ...other, contextId: "third-context", operation: "create", target })).rejects.toThrow(
      "limit",
    );
    await expect(
      db.run({ ...other, operation: "set-persistent", captureId: temporary.id, persistent: true }),
    ).rejects.toThrow("Saved snapshot limit reached");
    expect(await db.run({ ...other, operation: "list" })).toEqual([expect.objectContaining({ id: temporary.id })]);
    expect(existsSync(join(root, "session", temporary.id, "logs.sqlite"))).toBe(true);
    expect(existsSync(join(root, "saved", temporary.id))).toBe(false);
    await expect(
      db.run({ ...partition, operation: "set-persistent", captureId: pinned, persistent: false }),
    ).rejects.toThrow("limit");
    expect(await db.run({ ...partition, operation: "list" })).toEqual([
      expect.objectContaining({ id: pinned, persistent: true }),
    ]);
    await db.run({ ...partition, operation: "delete", captureId: pinned });
    await db.run({ ...other, operation: "set-persistent", captureId: temporary.id, persistent: true });
    await db.run({ ...partition, operation: "create", target });
    expect(
      ((await db.run({ ...partition, operation: "list" })) as LogCapture[]).length +
        ((await db.run({ ...other, operation: "list" })) as LogCapture[]).length,
    ).toBe(2);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("clears saved snapshots from old partitions while preserving temporary snapshots", async () => {
  const root = mkdtempSync(join(tmpdir(), "power-logs-clear-saved-"));
  const db = new PowerLogsDatabase(join(root, "session"), join(root, "saved"));
  databases.push(db);
  try {
    applyPowerLogsLimits({ captures: 1 });
    const id = await capture(db);
    await db.run({ ...partition, operation: "set-persistent", captureId: id, persistent: true });
    const next = { ...partition, contextId: "new-context" };
    const temporary = (await db.run({ ...next, operation: "create", target })) as LogCapture;
    await db.run({ ...next, operation: "finish", captureId: temporary.id, partial: false, notes: [] });
    await expect(
      db.run({ ...next, operation: "set-persistent", captureId: temporary.id, persistent: true }),
    ).rejects.toThrow("Saved snapshot limit");
    await db.run({ ...next, operation: "clear-persistent" });
    expect(await db.run({ ...next, operation: "list" })).toEqual([expect.objectContaining({ id: temporary.id })]);
    expect(await db.run({ ...partition, operation: "list" })).toEqual([]);
    await expect(
      db.run({ ...next, operation: "set-persistent", captureId: temporary.id, persistent: true }),
    ).resolves.toMatchObject({ persistent: true });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("measures capture files and retained pinned copies and clears completed captures across partitions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "power-logs-test-"));
  const persistent = join(directory, "saved");
  const temporary = join(directory, "temporary");
  const db = new PowerLogsDatabase(temporary, persistent);
  databases.push(db);
  const id = await capture(db);
  await db.run({ ...partition, operation: "set-persistent", captureId: id, persistent: true });
  const other = { clusterId: "other-cluster", contextId: "other-context" };
  const completed = (await db.run({ ...other, operation: "create", target })) as LogCapture;
  await db.run({ ...other, operation: "finish", captureId: completed.id, partial: true, notes: [] });
  const active = (await db.run({ ...partition, operation: "create", target })) as LogCapture;
  await db.run({ ...partition, operation: "append", captureId: active.id, records: [record] });
  const unrelated = join(directory, "unrelated.txt");
  writeFileSync(unrelated, "preserve this file");
  symlinkSync(unrelated, join(temporary, active.id, "external-link"));
  const fileBytes = (root: string): number =>
    readdirSync(root, { withFileTypes: true }).reduce((bytes, entry) => {
      const path = join(root, entry.name);
      return bytes + (entry.isDirectory() ? fileBytes(path) : entry.isFile() ? statSync(path).size : 0);
    }, 0);
  expect(await db.run({ ...partition, operation: "storage-status" })).toEqual({
    bytes: fileBytes(temporary) + fileBytes(persistent),
    maxBytes: POWER_LOGS_STORAGE_MAX_BYTES,
    captures: 3,
    collecting: 1,
  });
  await db.run({ ...partition, operation: "clear-storage" });
  expect(await db.run({ ...other, operation: "list" })).toEqual([]);
  expect(await db.run({ ...partition, operation: "list" })).toMatchObject([{ id: active.id, state: "collecting" }]);
  expect(existsSync(join(persistent, id))).toBe(false);
  expect(existsSync(join(temporary, id))).toBe(false);
  expect(readFileSync(unrelated, "utf8")).toBe("preserve this file");
  await db.run({ ...partition, operation: "append", captureId: active.id, records: [record] });
});

it("enforces the shared disk quota before appending across clusters without changing either capture", async () => {
  const directory = mkdtempSync(join(tmpdir(), "power-logs-quota-test-"));
  const db = new PowerLogsDatabase(directory, undefined, 1024);
  databases.push(db);
  const first = (await db.run({ ...partition, operation: "create", target })) as LogCapture;
  const other = { clusterId: "other-cluster", contextId: "other-context" };
  const second = (await db.run({ ...other, operation: "create", target })) as LogCapture;
  const records = [{ ...record, message: "x".repeat(500) }];
  await db.run({ ...partition, operation: "append", captureId: first.id, records });
  const before = readFileSync(join(directory, first.id, "logs.ndjson"));
  await expect(db.run({ ...other, operation: "append", captureId: second.id, records })).rejects.toThrow(
    POWER_LOGS_STORAGE_FULL,
  );
  expect(readFileSync(join(directory, first.id, "logs.ndjson"))).toEqual(before);
  expect(statSync(join(directory, second.id, "logs.ndjson")).size).toBe(0);
  expect(await db.run({ ...partition, operation: "storage-status" })).toMatchObject({
    bytes: before.length,
    maxBytes: 1024,
  });
});

it("bounds SQLite creation and indexing and preserves the spool for retry after space is freed", async () => {
  const directory = mkdtempSync(join(tmpdir(), "power-logs-quota-test-"));
  const quota = 40 * 1024;
  const db = new PowerLogsDatabase(directory, undefined, quota);
  databases.push(db);
  const completed = await capture(db);
  const active = (await db.run({ ...partition, operation: "create", target })) as LogCapture;
  await db.run({
    ...partition,
    operation: "append",
    captureId: active.id,
    records: [{ ...record, message: "x".repeat(10000) }],
  });
  const spool = readFileSync(join(directory, active.id, "logs.ndjson"));
  await expect(
    db.run({ ...partition, operation: "finish", captureId: active.id, partial: false, notes: [] }),
  ).rejects.toThrow(POWER_LOGS_STORAGE_FULL);
  expect(readFileSync(join(directory, active.id, "logs.ndjson"))).toEqual(spool);
  expect(readdirSync(join(directory, active.id))).toEqual(["logs.ndjson"]);
  await db.run({ ...partition, operation: "delete", captureId: completed });
  await expect(
    db.run({ ...partition, operation: "finish", captureId: active.id, partial: false, notes: [] }),
  ).resolves.toMatchObject({ state: "ready" });
  const status = (await db.run({ ...partition, operation: "storage-status" })) as { bytes: number };
  expect(status.bytes).toBeLessThanOrEqual(quota);
  expect(await query(db, active.id, "SELECT length(message) AS length FROM logs")).toMatchObject({ rows: [[10000]] });
});

it("rejects pinned copies that exceed the shared disk quota while preserving the completed original", async () => {
  const directory = mkdtempSync(join(tmpdir(), "power-logs-quota-test-"));
  const temporary = join(directory, "temporary"),
    saved = join(directory, "saved");
  const db = new PowerLogsDatabase(temporary, saved, 20 * 1024);
  databases.push(db);
  const id = await capture(db);
  await expect(db.run({ ...partition, operation: "set-persistent", captureId: id, persistent: true })).rejects.toThrow(
    POWER_LOGS_STORAGE_FULL,
  );
  expect(readdirSync(saved)).toEqual([]);
  expect(await query(db, id, "SELECT count(*) FROM logs")).toMatchObject({ rows: [[1]] });
});

it("rejects oversized SQL metadata writes without changing the pinned snapshot", async () => {
  const directory = mkdtempSync(join(tmpdir(), "power-logs-quota-test-"));
  const temporary = join(directory, "temporary"),
    saved = join(directory, "saved");
  const db = new PowerLogsDatabase(temporary, saved, 40 * 1024);
  databases.push(db);
  const id = await capture(db);
  await db.run({ ...partition, operation: "set-persistent", captureId: id, persistent: true });
  const before = readFileSync(join(saved, id, "capture.json"));
  await expect(db.run({ ...partition, operation: "save-sql", captureId: id, sql: "x".repeat(20000) })).rejects.toThrow(
    POWER_LOGS_STORAGE_FULL,
  );
  expect(readFileSync(join(saved, id, "capture.json"))).toEqual(before);
  expect(existsSync(join(saved, id, "capture.json.pending"))).toBe(false);
});
