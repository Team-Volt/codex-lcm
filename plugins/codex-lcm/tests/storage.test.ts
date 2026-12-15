import assert from "node:assert/strict";
import childProcess, { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { gunzipSync, gzipSync } from "node:zlib";

import { loadConfig } from "../src/config.ts";
import { normalizeHookEvent, type NormalizedEvent } from "../src/events.ts";
import { queueMaintenance, runMaintenanceOnce } from "../src/maintenance.ts";
import {
  appendRawEvents,
  appendSegmentedEvents,
  createLocatedEventReader,
  readAllRawEvents,
  readAllRawLog,
  readLocatedEvent,
  readRawLog,
  withRawLogLock,
} from "../src/raw-log.ts";
import { readManifest, segmentStoreState, writeManifestAtomic, type SegmentManifest } from "../src/raw-segments.ts";
import { sha256 } from "../src/redact.ts";
import { recordValue } from "../src/storage-rows.ts";
import { clearVerifiedRawJson, segmentsNeedRawJsonClearing } from "../src/storage-persistence.ts";
import { registerStoredEventReader } from "../src/stored-event.ts";
import { createStorage, LcmStorage } from "../src/storage.ts";
import { clearDerivedSummaries, readJsonl, tempHome } from "./helpers.ts";

const now = () => new Date("2026-06-09T12:00:00.000Z");

test("raw-only lookup caches scans and stats shares the health scan", (t) => {
  const home = tempHome();
  const config = loadConfig({ home });
  const first = normalizeHookEvent({ hookEvent: "Note", rawInput: JSON.stringify({ session_id: "raw-cache", text: "first" }), env: {}, now });
  appendRawEvents(config.rawLogPath, [first]);
  const storage = createStorage({ home, readOnly: true });
  const original = fs.readSync;
  let reads = 0;
  t.mock.method(fs, "readSync", (...args: unknown[]) => { reads += 1; return Reflect.apply(original, fs, args); });
  try {
    assert.equal(storage.hasEvent(first.event_id), true);
    const initialReads = reads;
    assert.ok(initialReads > 0);
    assert.equal(storage.hasEvent("missing"), false);
    assert.equal(reads, initialReads);
    const second = normalizeHookEvent({ hookEvent: "Stop", rawInput: JSON.stringify({ session_id: "raw-cache", text: "second" }), env: {}, now });
    appendRawEvents(config.rawLogPath, [second]);
    assert.equal(storage.hasEvent(second.event_id), true);
    reads = 0;
    storage.health();
    const healthReads = reads;
    reads = 0;
    const stats = storage.stats();
    assert.equal(reads, healthReads);
    assert.equal(stats.event_count, 2);
    assert.deepEqual(stats.hook_event_counts, { Note: 1, Stop: 1 });
  } finally {
    fs.readSync = original;
    storage.close();
  }
});

test("retention configuration reads valid .env values and rejects invalid values", () => {
  const missingHome = tempHome();
  assert.equal(loadConfig({ home: missingHome, env: {} }).retentionDays, undefined);

  const validHome = tempHome();
  fs.writeFileSync(path.join(validHome, ".env"), "# local retention\nCODEX_LCM_RETENTION_DAYS=90\n");
  const config = loadConfig({ home: validHome, env: {} });
  assert.equal(config.retentionDays, 90);
  assert.equal(config.configError, undefined);
  assert.equal(loadConfig({ home: validHome, env: { CODEX_LCM_RETENTION_DAYS: "30" } }).retentionDays, 30);

  for (const value of ["0", "-1", "2.5", "ninety"]) {
    const home = tempHome();
    fs.writeFileSync(path.join(home, ".env"), `CODEX_LCM_RETENTION_DAYS=${value}\n`);
    const invalid = loadConfig({ home, env: {} });
    assert.equal(invalid.retentionDays, undefined, value);
    assert.equal(invalid.configError, "CODEX_LCM_RETENTION_DAYS must be a positive integer.", value);
  }
  const unsafe = loadConfig({ home: tempHome(), env: { CODEX_LCM_RETENTION_DAYS: "9".repeat(400) } });
  assert.equal(unsafe.retentionDays, undefined);
  assert.equal(unsafe.configError, "CODEX_LCM_RETENTION_DAYS must be a positive safe integer.");

  const duplicateHome = tempHome();
  fs.writeFileSync(duplicateHome + "/.env", "CODEX_LCM_RETENTION_DAYS=90\nCODEX_LCM_RETENTION_DAYS=91\n");
  const duplicate = loadConfig({ home: duplicateHome, env: {} });
  assert.equal(duplicate.retentionDays, undefined);
  assert.notEqual(duplicate.configError, undefined);
});

test("maintenance waits until an archive crosses the retention cutoff", (t) => {
  const home = tempHome();
  const config = loadConfig({ home, env: { CODEX_LCM_RETENTION_DAYS: "1" } });
  let currentTime = Date.parse("2026-06-10T12:00:00.000Z");
  t.mock.method(Date, "now", () => currentTime);
  const spawnMock = t.mock.method(childProcess, "spawn", () => { throw new Error("maintenance queued"); });
  syncBuiltinESMExports();
  try {
    writeManifestAtomic(config.manifestPath, {
      version: 1,
      segments: [{ id: "closed", path: "segments/closed.jsonl.gz", compressed: true, byte_count: 0, event_count: 0,
        first_timestamp: "2026-06-09T12:00:00.000Z", last_timestamp: "2026-06-09T12:00:00.000Z", sha256: sha256("") }],
    });
    fs.writeFileSync(path.join(config.segmentsDir, "closed.jsonl.gz"), gzipSync(""));
    queueMaintenance(config);
    assert.equal(spawnMock.mock.callCount(), 0);
    currentTime += 1;
    assert.throws(() => queueMaintenance(config), /maintenance queued/u);
    assert.equal(spawnMock.mock.callCount(), 1);
  } finally {
    spawnMock.mock.restore();
    syncBuiltinESMExports();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("segment manifest defaults, validates, writes atomically, and changes store state", () => {
  const home = tempHome();
  const manifestPath = path.join(home, "segments", "manifest.json");
  assert.deepEqual(readManifest(manifestPath), { version: 1, segments: [] });

  const manifest: SegmentManifest = {
    version: 1,
    segments: [{
      id: "2026-06-09-000001",
      path: "segments/2026-06-09-000001.jsonl",
      compressed: false,
      byte_count: 42,
      event_count: 1,
      first_timestamp: "2026-06-09T12:00:00.000Z",
      last_timestamp: "2026-06-09T12:00:00.000Z",
      sha256: "a".repeat(64),
    }],
  };
  writeManifestAtomic(manifestPath, manifest);
  assert.deepEqual(readManifest(manifestPath), manifest);
  assert.notEqual(
    segmentStoreState(manifest),
    segmentStoreState({ ...manifest, segments: [{ ...manifest.segments[0], sha256: "b".repeat(64) }] }),
  );

  fs.writeFileSync(manifestPath, "{not json");
  assert.throws(() => readManifest(manifestPath), /manifest/u);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), "{not json");
  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, segments: [{ ...manifest.segments[0], path: "../escape.jsonl" }] }));
  assert.throws(() => readManifest(manifestPath), /manifest/u);
});

test("rotates active raw log before a record exceeds the configured cap", () => {
  const home = tempHome();
  const config = loadConfig({ home });
  const seed = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "segment-seed", cwd: "/tmp/segment-seed", prompt: "seed" }),
    env: {},
    now,
  });
  const next = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "segment-next", cwd: "/tmp/segment-next", prompt: "next" }),
    env: {},
    now,
  });
  appendRawEvents(config.rawLogPath, [seed]);
  const cap = fs.statSync(config.rawLogPath).size + 1;

  appendSegmentedEvents(config, [next], { segmentCapBytes: cap });

  const manifest = readManifest(config.manifestPath);
  assert.equal(manifest.segments.length, 1);
  assert.equal(manifest.segments[0].event_count, 1);
  assert.equal(manifest.segments[0].sha256, sha256(fs.readFileSync(path.join(home, manifest.segments[0].path))));
  assert.deepEqual(readJsonl(path.join(home, manifest.segments[0].path)), [seed]);
  assert.deepEqual(readJsonl(config.rawLogPath), [next]);
});

for (const failurePhase of ["before", "after"]) {
  test(`rotation preserves readable events when manifest fsync fails ${failurePhase} publication`, { skip: process.platform === "win32" }, (t) => {
    const home = tempHome();
    const config = loadConfig({ home, env: {} });
    const event = (prompt: string) => normalizeHookEvent({
      hookEvent: "UserPromptSubmit", rawInput: JSON.stringify({ session_id: "rotation-fsync", prompt }), env: {}, now,
    });
    const seed = event("already stored");
    const next = event("retry this");
    appendSegmentedEvents(config, [seed]);
    const options = { segmentCapBytes: fs.statSync(config.rawLogPath).size + 1 };

    const originalFsync = fs.fsyncSync;
    const sync = t.mock.method(fs, "fsyncSync", (descriptor: number) => {
      const stats = fs.fstatSync(descriptor);
      const failingFile = failurePhase === "before" && fs.existsSync(`${config.manifestPath}.tmp`)
        && stats.ino === fs.statSync(`${config.manifestPath}.tmp`).ino;
      const failingDirectory = failurePhase === "after" && fs.existsSync(config.manifestPath)
        && stats.ino === fs.statSync(config.segmentsDir).ino;
      if (failingFile || failingDirectory) throw new Error("forced manifest fsync failure");
      originalFsync(descriptor);
    });
    try {
      assert.throws(() => appendSegmentedEvents(config, [next], options), /forced manifest fsync failure/u);
    } finally {
      sync.mock.restore();
    }

    assert.deepEqual([...readAllRawEvents(config)], [seed]);
    appendSegmentedEvents(config, [next], options);
    assert.deepEqual([...readAllRawEvents(config)], [seed, next]);
  });
}

test("batched raw appends sync once and retain exact locators after an unterminated line", (t) => {
  const home = tempHome();
  const config = loadConfig({ home, env: {} });
  const events = Array.from({ length: 40 }, (_, index) => normalizeHookEvent({
    hookEvent: "UserPromptSubmit", rawInput: JSON.stringify({ session_id: "batch-locators", prompt: `item ${index}` }), env: {}, now,
  }));
  try {
    fs.writeFileSync(config.rawLogPath, JSON.stringify(events[0]));
    const sync = t.mock.method(fs, "fsyncSync");
    const locations = withRawLogLock(config.rawLogPath, () => appendSegmentedEvents(config, events.slice(1)));
    assert.equal(sync.mock.callCount(), 1);
    assert.deepEqual(Array.from(readAllRawEvents(config)), events);
    assert.equal(locations.length, events.length - 1);
    for (const [index, location] of locations.entries()) {
      assert.deepEqual(readLocatedEvent(config, location), events[index + 1]);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a raw batch crossing segment boundaries retains every locator", () => {
  const home = tempHome();
  const config = loadConfig({ home, env: {} });
  const events = Array.from({ length: 5 }, (_, index) => normalizeHookEvent({
    hookEvent: "UserPromptSubmit", rawInput: JSON.stringify({ session_id: "rotating-batch", prompt: `item ${index}` }), env: {}, now,
  }));
  try {
    const cap = Buffer.byteLength(JSON.stringify(events[0]) + "\n") * 2;
    const locations = withRawLogLock(config.rawLogPath, () => appendSegmentedEvents(config, events, { segmentCapBytes: cap }));
    assert.equal(readManifest(config.manifestPath).segments.length, 2);
    assert.deepEqual(Array.from(readAllRawEvents(config)), events);
    assert.deepEqual(locations.map((location) => readLocatedEvent(config, location)), events);
    for (const record of readManifest(config.manifestPath).segments) assert.ok(record.byte_count <= cap);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("failed raw batch fsync rolls back the batch and retry stores it once", (t) => {
  const home = tempHome();
  const storage = createStorage({ home });
  const events = Array.from({ length: 3 }, (_, index) => normalizeHookEvent({
    hookEvent: "UserPromptSubmit", rawInput: JSON.stringify({ session_id: "batch-fsync", prompt: `item ${index}` }), env: {}, now,
  }));
  const originalSync = fs.fsyncSync;
  let fail = true;
  t.mock.method(fs, "fsyncSync", (descriptor: number) => {
    if (fail && fs.fstatSync(descriptor).isFile()) {
      fail = false;
      throw new Error("forced batch fsync failure");
    }
    return originalSync(descriptor);
  });
  try {
    assert.throws(() => storage.ingestMany(events), /forced batch fsync failure/u);
    assert.deepEqual(readRawLog(path.join(home, "events.jsonl")).events, []);
    assert.equal(storage.ingestMany(events).imported, events.length);
    assert.deepEqual(readRawLog(path.join(home, "events.jsonl")).events, events);
    assert.equal(storage.health().event_count, events.length);
  } finally {
    storage.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("reads located raw event from a closed segment", () => {
  const home = tempHome();
  const config = loadConfig({ home });
  const seed = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "located-seed", cwd: "/tmp/located-seed", prompt: "seed" }),
    env: {},
    now,
  });
  const next = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "located-next", cwd: "/tmp/located-next", prompt: "next" }),
    env: {},
    now,
  });
  appendRawEvents(config.rawLogPath, [seed]);
  appendSegmentedEvents(config, [next], { segmentCapBytes: fs.statSync(config.rawLogPath).size + 1 });
  const record = readManifest(config.manifestPath).segments[0];
  const length = fs.statSync(path.join(home, record.path)).size;

  assert.deepEqual(readLocatedEvent(config, { segmentId: record.id, offset: 0, length }), seed);
});

for (const compressed of [false, true]) {
  test(`rejects altered ${compressed ? "compressed" : "plain"} archives and invalidates cached reads`, (t) => {
    const home = tempHome();
    const config = loadConfig({ home, env: {} });
    try {
      const seed = normalizeHookEvent({ hookEvent: "UserPromptSubmit", rawInput: '{"session_id":"integrity","prompt":"archive me"}', env: {}, now });
      const next = normalizeHookEvent({ hookEvent: "Stop", rawInput: '{"session_id":"integrity","last_assistant_message":"next"}', env: {}, now });
      const [location] = appendSegmentedEvents(config, [seed]);
      appendSegmentedEvents(config, [next], { segmentCapBytes: fs.statSync(config.rawLogPath).size + 1 });
      if (compressed) assert.deepEqual(runMaintenanceOnce(config).errors, []);
      const record = readManifest(config.manifestPath).segments[0];
      assert.equal(record.compressed, compressed);
      const target = path.join(home, record.path);
      const readFile = t.mock.method(fs, "readFileSync");
      const reader = createLocatedEventReader(config);
      assert.deepEqual(reader(location), seed);
      assert.deepEqual(reader(location), seed);
      assert.equal(readFile.mock.calls.filter((call) => call.arguments[0] === target).length, 1);

      const stored = fs.readFileSync(target);
      const plain = compressed ? gunzipSync(stored) : stored;
      const altered = Buffer.from(plain.toString("utf8").replace("archive me", "corrupt me"));
      assert.equal(altered.length, plain.length);
      fs.writeFileSync(target, compressed ? gzipSync(altered) : altered);

      assert.throws(() => reader(location), /Segment checksum failed/u);
      assert.throws(() => readLocatedEvent(config, location), /Segment checksum failed/u);
      assert.throws(() => Array.from(readAllRawEvents(config)), /Segment checksum failed/u);
      assert.throws(() => readAllRawLog(config), /Segment checksum failed/u);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}

test("keeps active event locators valid after rotation", () => {
  const home = tempHome();
  const config = loadConfig({ home });
  const first = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "stable-first", cwd: "/tmp/stable-first", prompt: "first" }),
    env: {},
    now,
  });
  const second = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "stable-second", cwd: "/tmp/stable-second", prompt: "second" }),
    env: {},
    now,
  });
  const firstLocation = appendSegmentedEvents(config, [first], { segmentCapBytes: 1_024 })[0];

  appendSegmentedEvents(config, [second], { segmentCapBytes: fs.statSync(config.rawLogPath).size + 1 });

  assert.deepEqual(readLocatedEvent(config, firstLocation), first);
});

test("streams segmented history across closed and active logs", () => {
  const home = tempHome();
  const config = loadConfig({ home });
  const seed = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "stream-seed", cwd: "/tmp/stream-seed", prompt: "seed" }),
    env: {},
    now,
  });
  const next = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "stream-next", cwd: "/tmp/stream-next", prompt: "next" }),
    env: {},
    now,
  });
  appendRawEvents(config.rawLogPath, [seed]);
  appendSegmentedEvents(config, [next], { segmentCapBytes: fs.statSync(config.rawLogPath).size + 1 });
  const eventIds: string[] = [];
  for (const event of readAllRawEvents(config)) eventIds.push(event.event_id);
  assert.deepEqual(eventIds, [seed.event_id, next.event_id]);
});

test("hydrates an event from its raw locator after SQLite payload clearing", () => {
  const home = tempHome();
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "cold-locator", cwd: "/tmp/cold-locator", prompt: "keep me" }),
    env: {},
    now,
  });
  const storage = createStorage({ home });
  storage.ingest(event);
  storage.close();
  const next = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "cold-locator-next", cwd: "/tmp/cold-locator", prompt: "rotate" }),
    env: {},
    now,
  });
  const config = loadConfig({ home });
  appendSegmentedEvents(config, [next], { segmentCapBytes: fs.statSync(config.rawLogPath).size + 1 });

  const db = new DatabaseSync(path.join(home, "index.sqlite"));
  registerStoredEventReader(db, config);
  const row = recordValue(db.prepare(`
    SELECT segment_id, raw_offset, raw_length, raw_json FROM events WHERE event_id = ?1
  `).get(event.event_id));
  assert.equal(row.segment_id, "0000000000000001");
  assert.equal(row.raw_offset, 0);
  assert.equal(typeof row.raw_length, "number");
  assert.equal(typeof row.raw_json, "string");
  assert.equal(clearVerifiedRawJson(db, String(row.segment_id), 1), 1);
  assert.equal(db.prepare("SELECT raw_json FROM events WHERE event_id = ?1").get(event.event_id)?.raw_json, "");
  db.close();

  const reopened = createStorage({ home, readOnly: true });
  try {
    assert.deepEqual(reopened.getSession(event.session_id).events, [event]);
    assert.deepEqual(reopened.getRecentContext({ sessionId: event.session_id }).events, [event]);
    assert.equal(reopened.getSessionGraph(event.session_id).nodes.some((node) => node.event_id === event.event_id), true);
    assert.equal(reopened.searchSessions({ query: "keep me" }).some((match) => match.session_id === event.session_id), true);
    assert.equal(reopened.packContext({ sessionIds: [event.session_id], query: "keep me" }).sources.some(
      (source) => source.kind === "event" && source.event_id === event.event_id,
    ), true);
  } finally {
    reopened.close();
  }
});

test("automatically cuts over a legacy raw log without dropping indexed history", () => {
  const home = tempHome();
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "legacy-cutover", cwd: "/tmp/legacy-cutover", prompt: "old history" }),
    env: {},
    now,
  });
  const legacy = createStorage({ home });
  legacy.ingest(event);
  legacy.close();
  const config = loadConfig({ home });
  fs.unlinkSync(config.manifestPath);

  const reopened = createStorage({ home });
  try {
    const manifest = readManifest(config.manifestPath);
    assert.deepEqual(manifest.migration, {
      legacy_path: "segments/legacy.jsonl",
      offset: 0,
      complete: false,
    });
    assert.equal(fs.statSync(config.rawLogPath).size, 0);
    assert.equal(fs.existsSync(path.join(home, "segments", "legacy.jsonl")), true);
    assert.deepEqual(reopened.getSession(event.session_id).events, [event]);
  } finally {
    reopened.close();
  }
});

test("recovers a legacy cutover interrupted after the authoritative log rename", () => {
  const home = tempHome();
  const config = loadConfig({ home });
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "legacy-cutover-recovery", cwd: "/tmp/legacy-cutover", prompt: "recover me" }),
    env: {},
    now,
  });
  appendRawEvents(config.rawLogPath, [event]);
  fs.mkdirSync(config.segmentsDir, { recursive: true });
  fs.renameSync(config.rawLogPath, path.join(config.segmentsDir, "legacy.jsonl"));

  const recovered = createStorage({ config });
  try {
    assert.equal(readManifest(config.manifestPath).migration?.complete, false);
    assert.equal(fs.existsSync(config.rawLogPath), true);
    assert.deepEqual(recovered.getSession(event.session_id).events, [event]);
  } finally {
    recovered.close();
  }
});

test("resumes legacy migration without duplicating events", () => {
  const home = tempHome();
  const legacy = createStorage({ home });
  const events = ["one", "two", "three"].map((prompt, index) => normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "legacy-resume", cwd: "/tmp/legacy-resume", prompt }),
    env: {},
    now: () => new Date(`2026-06-09T12:00:0${index}.000Z`),
  }));
  legacy.ingestMany(events);
  legacy.close();
  const config = loadConfig({ home });
  fs.unlinkSync(config.manifestPath);
  const cutover = createStorage({ home });
  cutover.close();

  const first = runMaintenanceOnce(config, { maxSegments: 1, segmentCapBytes: Buffer.byteLength(JSON.stringify(events[0])) + 1 });
  assert.equal(first.migrated, 1);
  assert.equal(readManifest(config.manifestPath).migration?.complete, false);

  const second = runMaintenanceOnce(config, { segmentCapBytes: Buffer.byteLength(JSON.stringify(events[0])) + 1 });
  assert.equal(second.migrated, 2);
  assert.equal(readManifest(config.manifestPath).migration?.complete, true);
  assert.deepEqual(Array.from(readAllRawEvents(config)).map((event) => event.event_id), events.map((event) => event.event_id));
});

test("keeps earlier quarantine findings when a resumed migration reaches EOF", () => {
  const home = tempHome();
  const config = loadConfig({ home });
  const events = ["before", "after"].map((prompt, index) => normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "legacy-quarantine", cwd: "/tmp/legacy-quarantine", prompt }),
    env: {},
    now: () => new Date(`2026-06-09T12:00:0${index}.000Z`),
  }));
  fs.writeFileSync(config.rawLogPath, `${JSON.stringify(events[0])}\nnot-json\n${JSON.stringify(events[1])}\n`);
  const cutover = createStorage({ config });
  cutover.close();
  const segmentCapBytes = Buffer.byteLength(JSON.stringify(events[0])) + Buffer.byteLength("\nnot-json\n");

  const first = runMaintenanceOnce(config, { maxSegments: 1, segmentCapBytes });
  assert.equal(first.quarantined, 1);
  assert.equal(readManifest(config.manifestPath).migration?.complete, false);

  const second = runMaintenanceOnce(config, { segmentCapBytes });
  assert.equal(second.quarantined, 1);
  assert.deepEqual(second.errors, ["1 malformed legacy records were quarantined."]);
  assert.equal(readManifest(config.manifestPath).migration?.complete, true);
  assert.equal(fs.existsSync(path.join(config.segmentsDir, "legacy.jsonl")), true);
});

test("compresses a verified closed segment and keeps locator reads available", () => {
  const home = tempHome();
  const config = loadConfig({ home });
  const first = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "compressed-locator", cwd: "/tmp/compressed-locator", prompt: "archive me" }),
    env: {},
    now,
  });
  const firstLocation = appendSegmentedEvents(config, [first], { segmentCapBytes: 1_024 })[0];
  const next = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "compressed-next", cwd: "/tmp/compressed-locator", prompt: "rotate" }),
    env: {},
    now,
  });
  appendSegmentedEvents(config, [next], { segmentCapBytes: fs.statSync(config.rawLogPath).size + 1 });

  const indexed = createStorage({ home });
  try {
    assert.equal(indexed.health().index_synchronized, true);
  } finally {
    indexed.close();
  }
  const report = runMaintenanceOnce(config);

  assert.equal(report.compressed, 1);
  const record = readManifest(config.manifestPath).segments[0];
  assert.equal(record.compressed, true);
  assert.equal(fs.existsSync(path.join(home, record.path)), true);
  assert.deepEqual(readLocatedEvent(config, firstLocation), first);
  const readOnly = createStorage({ home, readOnly: true });
  try {
    assert.equal(readOnly.health().index_synchronized, true);
  } finally {
    readOnly.close();
  }
});

test("rebuilds a deleted index with locators that allow archived payload clearing", () => {
  const home = tempHome();
  const config = loadConfig({ home });
  const archived = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "locator-rebuild", cwd: "/tmp/locator-rebuild", prompt: "archive" }),
    env: {},
    now,
  });
  const storage = createStorage({ config });
  storage.ingest(archived);
  storage.close();
  const active = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "locator-rebuild-active", cwd: "/tmp/locator-rebuild", prompt: "active" }),
    env: {},
    now,
  });
  appendSegmentedEvents(config, [active], { segmentCapBytes: fs.statSync(config.rawLogPath).size + 1 });
  runMaintenanceOnce(config);
  fs.unlinkSync(config.indexPath);

  const rebuilt = createStorage({ config });
  rebuilt.close();
  const beforeMaintenance = new DatabaseSync(config.indexPath);
  assert.equal(segmentsNeedRawJsonClearing(beforeMaintenance, readManifest(config.manifestPath).segments.map((record) => record.id)), true);
  beforeMaintenance.close();
  runMaintenanceOnce(config);

  const db = new DatabaseSync(config.indexPath, { readOnly: true });
  const row = db.prepare("SELECT raw_json, segment_id, raw_offset, raw_length FROM events WHERE event_id = ?1").get(archived.event_id);
  assert.equal(row?.raw_json, "");
  assert.equal(typeof row?.segment_id, "string");
  assert.equal(typeof row?.raw_offset, "number");
  assert.equal(typeof row?.raw_length, "number");
  assert.equal(segmentsNeedRawJsonClearing(db, readManifest(config.manifestPath).segments.map((record) => record.id)), false);
  db.close();
  const reopened = createStorage({ config, readOnly: true });
  try {
    assert.deepEqual(reopened.getSession(archived.session_id).events, [archived]);
  } finally {
    reopened.close();
  }
});

test("expires configured raw history while preserving session summaries", () => {
  const home = tempHome();
  fs.writeFileSync(path.join(home, ".env"), "CODEX_LCM_RETENTION_DAYS=30\n", { mode: 0o600 });
  const config = loadConfig({ home });
  const oldEvent = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "retained-summary", cwd: "/tmp/retention", prompt: "old detail" }),
    env: {},
    now: () => new Date("2026-06-01T00:00:00.000Z"),
  });
  const storage = createStorage({ config });
  storage.ingest(oldEvent);
  storage.close();
  const next = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "retention-active", cwd: "/tmp/retention", prompt: "active" }),
    env: {},
    now: () => new Date("2026-08-06T00:00:00.000Z"),
  });
  appendSegmentedEvents(config, [next], { segmentCapBytes: fs.statSync(config.rawLogPath).size + 1 });

  const indexed = createStorage({ config });
  try {
    assert.equal(indexed.health().index_synchronized, true);
  } finally {
    indexed.close();
  }
  const missed = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "retention-missed", cwd: "/tmp/retention", prompt: "pending replay" }),
    env: {},
    now: () => new Date("2026-08-06T01:00:00.000Z"),
  });
  appendSegmentedEvents(config, [missed]);
  const report = runMaintenanceOnce(config, { now: () => new Date("2026-08-06T00:00:00.000Z") });

  assert.equal(report.expired, 1);
  assert.equal(readManifest(config.manifestPath).segments.length, 0);
  const db = new DatabaseSync(config.indexPath, { readOnly: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM events WHERE event_id = ?1").get(oldEvent.event_id)?.count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE session_id = ?1").get(oldEvent.session_id)?.count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM session_summaries WHERE session_id = ?1").get(oldEvent.session_id)?.count, 1);
  const reopened = createStorage({ config });
  try {
    assert.equal(reopened.health().index_synchronized, true);
    assert.equal(reopened.getSessionMemorySummary(oldEvent.session_id)?.session_id, oldEvent.session_id);
    assert.equal(reopened.hasEvent(missed.event_id), true);
    assert.equal(reopened.hasEvent(oldEvent.event_id), false);
  } finally {
    reopened.close();
  }
  db.close();
});

test("repair preserves the expired portion of a partially retained session summary", () => {
  const home = tempHome();
  const config = loadConfig({ home, env: { CODEX_LCM_RETENTION_DAYS: "30" } });
  const event = (sessionId: string, prompt: string, timestamp: string) => normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: sessionId, cwd: "/tmp/retention", prompt }),
    env: {},
    now: () => new Date(timestamp),
  });
  const old = event("spanning", "archived summary evidence", "2026-06-01T00:00:00.000Z");
  const active = event("spanning", "active summary evidence", "2026-08-06T00:00:00.000Z");
  const missed = event("unrelated", "durable pending event", "2026-08-06T01:00:00.000Z");
  const initial = createStorage({ config });
  initial.ingest(old);
  initial.close();
  const [location] = appendSegmentedEvents(config, [active], { segmentCapBytes: fs.statSync(config.rawLogPath).size + 1 });
  createStorage({ config }).close();
  appendSegmentedEvents(config, [missed]);
  assert.equal(runMaintenanceOnce(config, { now: () => new Date(missed.timestamp) }).expired, 1);
  assert.deepEqual(readLocatedEvent(config, location), active);

  const repaired = createStorage({ config });
  try {
    assert.equal(repaired.hasEvent(missed.event_id), true);
    assert.equal(repaired.hasEvent(old.event_id), false);
    assert.equal(repaired.health().index_synchronized, true);
    assert.deepEqual(repaired.getSessionMemorySummary("spanning")?.key_prompts, [
      "archived summary evidence", "active summary evidence",
    ]);
  } finally {
    repaired.close();
  }
});

for (const oldManifest of [false, true]) {
  test(`retention keeps fresh events ahead of older imports in ${oldManifest ? "existing" : "new"} archives`, () => {
    const home = tempHome();
    const config = loadConfig({ home, env: { CODEX_LCM_RETENTION_DAYS: "30" } });
    const event = (prompt: string, timestamp: string) => normalizeHookEvent({
      hookEvent: "UserPromptSubmit",
      rawInput: JSON.stringify({ session_id: "mixed-timestamps", prompt }),
      env: {},
      now: () => new Date(timestamp),
    });
    const oldest = event("oldest event", "2026-05-01T00:00:00.000Z");
    const fresh = event("fresh event", "2026-08-05T00:00:00.000Z");
    const imported = event("older import", "2026-06-01T00:00:00.000Z");
    const active = event("active event", "2026-08-06T00:00:00.000Z");
    createStorage({ config }).close();
    appendSegmentedEvents(config, [oldest, fresh, imported]);
    appendSegmentedEvents(config, [active], { segmentCapBytes: fs.statSync(config.rawLogPath).size + 1 });
    createStorage({ config }).close();

    if (oldManifest) {
      const withoutRetention = loadConfig({ home, env: {} });
      assert.equal(runMaintenanceOnce(withoutRetention).compressed, 1);
      const manifest = readManifest(config.manifestPath);
      manifest.segments[0].last_timestamp = imported.timestamp;
      writeManifestAtomic(config.manifestPath, manifest);
    }

    const report = runMaintenanceOnce(config, { now: () => new Date(active.timestamp) });
    assert.deepEqual(report.errors, []);
    assert.equal(report.expired, 0);
    assert.deepEqual([...readAllRawEvents(config)], [oldest, fresh, imported, active]);
    assert.equal(readManifest(config.manifestPath).segments[0].last_timestamp, fresh.timestamp);
    const later = runMaintenanceOnce(config, { now: () => new Date("2026-09-05T00:00:00.000Z") });
    assert.equal(later.expired, 1);
    assert.deepEqual([...readAllRawEvents(config)], [active]);
  });
}

test("invalid retention configuration blocks source deletion", () => {
  const home = tempHome();
  fs.writeFileSync(path.join(home, ".env"), "CODEX_LCM_RETENTION_DAYS=0\n", { mode: 0o600 });
  const config = loadConfig({ home });
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "invalid-retention", cwd: "/tmp/retention", prompt: "preserve" }),
    env: {},
    now: () => new Date("2026-06-01T00:00:00.000Z"),
  });
  appendSegmentedEvents(config, [event], { segmentCapBytes: 1_024 });
  appendSegmentedEvents(config, [event], { segmentCapBytes: fs.statSync(config.rawLogPath).size + 1 });

  const report = runMaintenanceOnce(config, { now: () => new Date("2026-08-06T00:00:00.000Z") });

  assert.deepEqual(report.errors, ["CODEX_LCM_RETENTION_DAYS must be a positive integer."]);
  assert.equal(readManifest(config.manifestPath).segments.length, 1);
});

test("writable storage restricts its home and SQLite index permissions", () => {
  if (process.platform === "win32") return;
  const home = tempHome();
  fs.chmodSync(home, 0o777);

  const storage = createStorage({ home });
  storage.close();

  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(home, "index.sqlite")).mode & 0o777, 0o600);
});

test("appends JSONL and indexes searchable cross-session events", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "s1", cwd: "/tmp/a", prompt: "alpha pool chemistry" }),
    env: {},
    now,
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "s2", cwd: "/tmp/b", prompt: "beta app store copy" }),
    env: {},
    now,
  }));

  const health = storage.health();
  assert.equal(health.event_count, 2);
  assert.equal(health.session_count, 2);
  assert.equal(health.raw_log_exists, true);

  const matches = storage.searchSessions({ query: "pool chemistry", limit: 5 });
  assert.deepEqual(matches.map((match) => match.session_id), ["s1"]);
  assert.equal(matches[0].cwd, "/tmp/a");

  storage.close();
});

test("stats reports aggregate summary and graph shape without raw content", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  ingestStatsFixture(storage);

  const stats = storage.stats();

  assert.equal(stats.event_count, 9);
  assert.equal(stats.session_count, 1);
  assert.equal(stats.summary_count, 1);
  assert.equal(stats.session_summary_count, 1);
  assert.equal(stats.summary_node_count, 3);
  assert.deepEqual(stats.hook_event_counts, { PreCompact: 1, UserPromptSubmit: 8 });
  assert.deepEqual(stats.summary_nodes_by_depth, { "0": 2, "1": 1 });
  assert.deepEqual(stats.summary_nodes_by_source_type, { events: 2, nodes: 1 });
  assert.equal(stats.sessions_with_session_summary, 1);
  assert.equal(stats.sessions_with_summary_nodes, 1);
  assert.equal(stats.max_summary_depth, 1);
  assert.equal(stats.latest_event_at, "2026-06-09T12:00:08.000Z");
  assert.equal(stats.latest_summary_node_at, "2026-06-09T12:00:08.000Z");
  assert.equal(stats.graph_nodes_by_kind.event, 9);
  assert.equal(stats.graph_nodes_by_kind.session, 1);
  assert.equal(stats.graph_nodes_by_kind.summary, 3);
  assert.equal(stats.graph_edges_by_kind.contains, 9);
  assert.equal(stats.graph_edges_by_kind.summary_source, 11);
  assert.equal("raw_json" in stats, false);

  storage.close();
});

test("read-only storage opens do not rebuild derived indexes", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  ingestStatsFixture(storage);
  storage.close();

  clearDerivedSummaries(home);

  const readOnlyStorage = createStorage({ home, readOnly: true });
  const stats = readOnlyStorage.stats();

  assert.equal(stats.event_count, 9);
  assert.equal(stats.summary_count, 0);
  assert.equal(stats.summary_node_count, 0);
  assert.equal(stats.index_error, undefined);

  readOnlyStorage.close();
});

test("read-only single ingest rejects an event that is already raw-durable", () => {
  const home = tempHome();
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "read-only-ingest-session",
      cwd: "/tmp/read-only-ingest",
      prompt: "existing raw event stays read only",
    }),
    env: {},
    now,
  });
  const storage = createStorage({ home });
  storage.ingest(event);
  storage.close();
  const readOnlyStorage = createStorage({ home, readOnly: true });

  assert.throws(() => readOnlyStorage.ingest(event), /read-only storage/u);

  readOnlyStorage.close();
});

test("read-only bulk ingest rejects with the storage contract message", () => {
  const home = tempHome();
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "read-only-bulk-ingest-session",
      cwd: "/tmp/read-only-bulk-ingest",
      prompt: "bulk writes stay read only",
    }),
    env: {},
    now,
  });
  const storage = createStorage({ home });
  storage.ingest(event);
  storage.close();
  const readOnlyStorage = createStorage({ home, readOnly: true });

  assert.throws(
    () => readOnlyStorage.ingestMany([event]),
    { message: "Cannot ingest events with read-only storage." },
  );

  readOnlyStorage.close();
});

test("context plan reports budget pressure without claiming compaction control", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const prompt = "context budget pressure ".repeat(40);

  for (let index = 0; index < 12; index += 1) {
    storage.ingest(normalizeHookEvent({
      hookEvent: "UserPromptSubmit",
      rawInput: JSON.stringify({
        session_id: "context-plan-session",
        cwd: "/tmp/context-plan",
        prompt: `${prompt}${index}`,
      }),
      env: {},
      now: () => new Date(Date.UTC(2026, 5, 9, 12, 0, index)),
    }));
  }

  const plan = storage.getContextPlan({
    sessionId: "context-plan-session",
    modelContextWindow: 20_000,
    autoCompactTokenLimit: 200,
  });

  assert.equal(plan.session_id, "context-plan-session");
  assert.equal(plan.can_control_compaction, false);
  assert.equal(plan.state, "over_limit");
  assert.equal(plan.summary_node_count, 3);
  assert.equal(plan.estimated_recent_tokens > plan.auto_compact_token_limit, true);
  assert.equal(plan.latest_event_at, "2026-06-09T12:00:11.000Z");
  assert.equal(plan.suggested_tools.includes("lcm_pack_context"), true);
  assert.match(plan.recommendation, /lcm_pack_context/u);

  storage.close();
});

test("context plan includes summary-node tokens in pressure state", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  for (let index = 0; index < 40; index += 1) {
    storage.ingest(normalizeHookEvent({
      hookEvent: "UserPromptSubmit",
      rawInput: JSON.stringify({
        session_id: "context-plan-summary-pressure-session",
        cwd: "/tmp/context-plan-summary-pressure",
        prompt: `summary pressure topic ${index}`,
      }),
      env: {},
      now: () => new Date(Date.UTC(2026, 5, 9, 13, 0, index)),
    }));
  }

  const plan = storage.getContextPlan({
    sessionId: "context-plan-summary-pressure-session",
    modelContextWindow: 20_000,
    autoCompactTokenLimit: 120,
    recentEventLimit: 1,
  });

  assert.equal(plan.estimated_recent_tokens < plan.auto_compact_token_limit, true);
  assert.equal(plan.estimated_total_tokens >= plan.auto_compact_token_limit, true);
  assert.equal(plan.state, "over_limit");

  storage.close();
});

test("writable storage replays raw JSONL events that are missing from SQLite index", () => {
  const home = tempHome();
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "raw-replay-session",
      cwd: "/tmp/raw-replay",
      prompt: "raw replay prompt should be searchable",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  });
  fs.writeFileSync(path.join(home, "events.jsonl"), `${JSON.stringify(event)}\n`, { mode: 0o600 });

  const storage = createStorage({ home });

  assert.equal(storage.health().event_count, 1);
  assert.deepEqual(storage.searchSessions({ query: "raw replay searchable", limit: 5 }).map((match) => match.session_id), [
    "raw-replay-session",
  ]);
  assert.equal(storage.getSessionMemorySummary("raw-replay-session")?.updated_at, "2026-06-09T12:00:00.000Z");

  storage.close();
});

test("writable storage preserves indexed rows and replays valid events when raw JSONL is partial", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const indexedOnly = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "partial-indexed-session",
      cwd: "/tmp/partial-indexed",
      prompt: `keep this usable indexed evidence ${"seed ".repeat(50)}`,
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  });
  const rawOnly = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "partial-raw-session",
      cwd: "/tmp/partial-raw",
      prompt: "replay this complete raw evidence",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:01.000Z"),
  });

  storage.ingest(indexedOnly);
  storage.close();
  fs.writeFileSync(
    path.join(home, "events.jsonl"),
    `${JSON.stringify(rawOnly)}\n{"event_id":"partial`,
    { mode: 0o600 },
  );
  assert.ok(fs.statSync(path.join(home, "events.jsonl")).size < Buffer.byteLength(`${JSON.stringify(indexedOnly)}\n`));

  const reopened = createStorage({ home });
  const health = reopened.health();

  assert.equal(health.event_count, 2);
  assert.equal(health.index_synchronized, false);
  assert.match(health.index_error ?? "", /malformed|partial/iu);
  assert.deepEqual(reopened.searchSessions({ query: "usable indexed evidence", limit: 5 }).map((match) => match.session_id), [
    "partial-indexed-session",
  ]);
  assert.deepEqual(reopened.searchSessions({ query: "complete raw evidence", limit: 5 }).map((match) => match.session_id), [
    "partial-raw-session",
  ]);

  const afterPartial = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "partial-followup-session",
      cwd: "/tmp/partial-followup",
      prompt: "preserve this event after a partial JSONL tail",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:02.000Z"),
  });
  reopened.ingest(afterPartial);

  const rawLog = readRawLog(path.join(home, "events.jsonl"));
  assert.deepEqual(rawLog.events.map((event) => event.event_id), [rawOnly.event_id, afterPartial.event_id]);
  assert.equal(rawLog.malformedLineCount, 1);

  reopened.close();
});

test("writable storage removes stale SQLite rows when raw JSONL is truncated", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const retained = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "raw-retained", cwd: "/tmp/raw-retained", prompt: "retained raw prompt" }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  });
  const stale = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "raw-stale", cwd: "/tmp/raw-stale", prompt: "stale sqlite prompt" }),
    env: {},
    now: () => new Date("2026-06-09T12:00:01.000Z"),
  });

  storage.ingest(retained);
  storage.ingest(stale);
  storage.close();
  fs.writeFileSync(path.join(home, "events.jsonl"), `${JSON.stringify(retained)}\n`, { mode: 0o600 });

  const reopened = createStorage({ home });

  assert.equal(reopened.health().event_count, 1);
  assert.deepEqual(reopened.searchSessions({ query: "retained", limit: 5 }).map((match) => match.session_id), ["raw-retained"]);
  assert.deepEqual(reopened.searchSessions({ query: "stale", limit: 5 }).map((match) => match.session_id), []);
  assert.equal(reopened.getSession("raw-stale").events.length, 0);

  reopened.close();
});

test("writable storage clears SQLite when raw JSONL is emptied", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "raw-empty", cwd: "/tmp/raw-empty", prompt: "remove all indexed rows" }),
    env: {},
    now,
  }));
  storage.close();
  fs.writeFileSync(path.join(home, "events.jsonl"), "", { mode: 0o600 });

  const reopened = createStorage({ home });

  assert.equal(reopened.health().event_count, 0);
  assert.equal(reopened.health().session_count, 0);
  assert.deepEqual(reopened.searchSessions({ query: "remove all indexed rows", limit: 5 }), []);

  reopened.close();
});

test("writable storage repairs same-count raw and SQLite event ID mismatches", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const indexedOnly = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "indexed-only", cwd: "/tmp/indexed-only", prompt: "indexed only stale prompt" }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  });
  const rawOnly = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "raw-only",
      cwd: "/tmp/raw-only",
      prompt: `raw only replacement prompt ${"replacement ".repeat(20)}`,
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:01.000Z"),
  });

  storage.ingest(indexedOnly);
  storage.close();
  fs.writeFileSync(path.join(home, "events.jsonl"), `${JSON.stringify(rawOnly)}\n`, { mode: 0o600 });

  const reopened = createStorage({ home });

  assert.equal(reopened.health().event_count, 1);
  assert.equal(reopened.health().index_synchronized, true);
  assert.deepEqual(reopened.searchSessions({ query: "replacement", limit: 5 }).map((match) => match.session_id), ["raw-only"]);
  assert.deepEqual(reopened.searchSessions({ query: "stale", limit: 5 }).map((match) => match.session_id), []);

  reopened.close();
});

test("tool chatter does not rebuild session summaries until a landmark event", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "summary-refresh-session",
      cwd: "/tmp/summary-refresh",
      prompt: "initial summary source",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));

  const initialSummary = storage.getSessionMemorySummary("summary-refresh-session");
  assert.equal(initialSummary?.updated_at, "2026-06-09T12:00:00.000Z");

  storage.ingest(normalizeHookEvent({
    hookEvent: "PreToolUse",
    rawInput: JSON.stringify({
      session_id: "summary-refresh-session",
      cwd: "/tmp/summary-refresh",
      tool_name: "Bash",
      tool_use_id: "tool-1",
      tool_input: { command: "echo performance" },
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:01.000Z"),
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "PostToolUse",
    rawInput: JSON.stringify({
      session_id: "summary-refresh-session",
      cwd: "/tmp/summary-refresh",
      tool_name: "Bash",
      tool_use_id: "tool-1",
      tool_response: { output: "performance" },
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:02.000Z"),
  }));

  const unchangedSummary = storage.getSessionMemorySummary("summary-refresh-session");
  assert.equal(unchangedSummary?.updated_at, "2026-06-09T12:00:00.000Z");

  storage.ingest(normalizeHookEvent({
    hookEvent: "Stop",
    rawInput: JSON.stringify({
      session_id: "summary-refresh-session",
      cwd: "/tmp/summary-refresh",
      last_assistant_message: "finished performance work",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:03.000Z"),
  }));

  const refreshedSummary = storage.getSessionMemorySummary("summary-refresh-session");
  assert.equal(refreshedSummary?.updated_at, "2026-06-09T12:00:03.000Z");
  assert.deepEqual(refreshedSummary?.tools, ["Bash"]);

  storage.close();
});

test("reopening indexed storage reconciles same-ID raw-log payload edits", () => {
  // Given
  const home = tempHome("codex-lcm-raw-prefix-edit-");
  const storage = createStorage({ home });
  const events = Array.from({ length: 30 }, (_, index) => normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "raw-prefix-edit",
      cwd: "/tmp/raw-prefix-edit",
      prompt: `original-${String(index).padStart(3, "0")}-${"x".repeat(150)}`,
    }),
    env: {},
    now: () => new Date(Date.UTC(2026, 5, 9, 12, 0, index)),
  }));
  storage.ingestMany(events);
  storage.close();
  const rawLogPath = path.join(home, "events.jsonl");
  const lines = fs.readFileSync(rawLogPath, "utf8").trimEnd().split(/\r?\n/u);
  const replacement = JSON.parse(lines[0]) as NormalizedEvent;
  lines[0] = JSON.stringify({
    ...replacement,
    payload: { ...replacement.payload, prompt: String(replacement.payload.prompt).replace("original-000", "modified-000") },
  });
  fs.writeFileSync(rawLogPath, `${lines.join("\n")}\n`);

  // When
  const reopened = createStorage({ home });

  // Then
  assert.equal(reopened.searchSessions({ query: "original-000" }).length, 0);
  assert.deepEqual(reopened.searchSessions({ query: "modified-000" }).map((session) => session.session_id), ["raw-prefix-edit"]);
  reopened.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test("ingest restores a raw event removed while storage remains open", () => {
  // Given
  const home = tempHome("codex-lcm-live-raw-truncate-");
  const storage = createStorage({ home });
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "live-raw-truncate", cwd: "/tmp/live-raw-truncate", prompt: "restore raw source" }),
    env: {},
    now,
  });
  storage.ingest(event);
  fs.truncateSync(path.join(home, "events.jsonl"), 0);

  // When
  storage.ingest(event);

  // Then
  const rawEvents = readJsonl(path.join(home, "events.jsonl"));
  assert.equal(rawEvents.length, 1);
  assert.match(JSON.stringify(rawEvents[0]), new RegExp(event.event_id, "u"));
  storage.close();
});

test("summary rebuild preserves unchanged node rows", () => {
  // Given
  const home = tempHome("codex-lcm-incremental-summary-");
  const sessionId = "incremental-summary";
  const storage = createStorage({ home });
  const events = Array.from({ length: 16 }, (_, index) => normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: sessionId, cwd: "/tmp/incremental-summary", prompt: `summary source ${index}` }),
    env: {},
    now: () => new Date(Date.UTC(2026, 5, 9, 12, 0, index)),
  }));
  storage.ingestMany(events);
  const db = new DatabaseSync(path.join(home, "index.sqlite"));
  const unchanged = db.prepare("SELECT rowid, node_id FROM summary_nodes WHERE session_id = ?1 AND depth = 0 ORDER BY earliest_at LIMIT 1").get(sessionId) as { rowid: number; node_id: string };
  db.exec(`
    CREATE TABLE summary_node_audit (action TEXT NOT NULL, node_id TEXT NOT NULL);
    CREATE TRIGGER audit_summary_node_delete AFTER DELETE ON summary_nodes BEGIN
      INSERT INTO summary_node_audit (action, node_id) VALUES ('delete', OLD.node_id);
    END;
    CREATE TRIGGER audit_summary_node_insert AFTER INSERT ON summary_nodes BEGIN
      INSERT INTO summary_node_audit (action, node_id) VALUES ('insert', NEW.node_id);
    END;
  `);

  // When
  storage.ingest(normalizeHookEvent({
    hookEvent: "Stop",
    rawInput: JSON.stringify({ session_id: sessionId, cwd: "/tmp/incremental-summary", last_assistant_message: "latest summary outcome" }),
    env: {},
    now: () => new Date("2026-06-09T12:05:00.000Z"),
  }));

  // Then
  assert.equal(db.prepare("SELECT rowid FROM summary_nodes WHERE node_id = ?1").get(unchanged.node_id)?.rowid, unchanged.rowid);
  assert.deepEqual(db.prepare("SELECT action FROM summary_node_audit WHERE node_id = ?1").all(unchanged.node_id), []);
  db.close();
  storage.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test("coalesces prompt-only summary rebuilds but keeps stop freshness", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "prompt-coalesce-session",
      cwd: "/tmp/prompt-coalesce",
      prompt: "initial prompt summary source",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));
  assert.equal(storage.getSessionMemorySummary("prompt-coalesce-session")?.updated_at, "2026-06-09T12:00:00.000Z");

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "prompt-coalesce-session",
      cwd: "/tmp/prompt-coalesce",
      prompt: "second prompt should wait for a landmark",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:01.000Z"),
  }));
  assert.equal(storage.getSessionMemorySummary("prompt-coalesce-session")?.updated_at, "2026-06-09T12:00:00.000Z");

  storage.ingest(normalizeHookEvent({
    hookEvent: "Stop",
    rawInput: JSON.stringify({
      session_id: "prompt-coalesce-session",
      cwd: "/tmp/prompt-coalesce",
      last_assistant_message: "landmark outcome refreshed the coalesced prompt summary",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:02.000Z"),
  }));

  const refreshed = storage.getSessionMemorySummary("prompt-coalesce-session");
  assert.equal(refreshed?.updated_at, "2026-06-09T12:00:02.000Z");
  assert.equal(refreshed?.key_prompts.some((prompt) => prompt.includes("second prompt")), true);
  assert.equal(refreshed?.outcomes.some((outcome) => outcome.includes("landmark outcome")), true);

  storage.close();
});

test("post-compaction payloads refresh session summaries as high-signal outcomes", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "postcompact-session",
      cwd: "/tmp/postcompact",
      prompt: "track the compaction recovery path",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "PostCompact",
    rawInput: JSON.stringify({
      session_id: "postcompact-session",
      cwd: "/tmp/postcompact",
      trigger: "auto",
      summary: "context compacted and ready for bounded LCM recall",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:01.000Z"),
  }));

  const summary = storage.getSessionMemorySummary("postcompact-session");
  assert.equal(summary?.updated_at, "2026-06-09T12:00:01.000Z");
  assert.match(summary?.overview ?? "", /bounded LCM recall/u);
  assert.equal(summary?.source_event_ids.length, 2);
  assert.deepEqual(storage.stats().hook_event_counts, { PostCompact: 1, UserPromptSubmit: 1 });

  storage.close();
});

test("bulk ingest appends raw events once and rebuilds summaries once per touched session", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const sessionId = "bulk-ingest-session";
  const cwd = "/tmp/bulk-ingest";
  const events: NormalizedEvent[] = [
    "first bulk import prompt",
    "second bulk import prompt",
    "third bulk import prompt",
  ].map((prompt, index) => normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: sessionId, cwd, prompt }),
    env: {},
    now: () => new Date(Date.UTC(2026, 5, 9, 12, 0, index)),
  }));
  events.push(normalizeHookEvent({
    hookEvent: "Stop",
    rawInput: JSON.stringify({
      session_id: sessionId,
      cwd,
      last_assistant_message: "bulk import final outcome",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:03.000Z"),
  }));

  const internals = storage as unknown as {
    rebuildSessionMemorySummary(sessionId: string): void;
  };
  const originalRebuild = internals.rebuildSessionMemorySummary.bind(storage);
  let rebuilds = 0;
  internals.rebuildSessionMemorySummary = (id: string) => {
    rebuilds += 1;
    originalRebuild(id);
  };

  const result = (storage as unknown as {
    ingestMany(events: NormalizedEvent[]): { imported: number; skippedDuplicate: number; touchedSessions: string[] };
  }).ingestMany([...events, events[0]]);

  assert.equal(result.imported, 4);
  assert.equal(result.skippedDuplicate, 1);
  assert.deepEqual(result.touchedSessions, [sessionId]);
  assert.equal(rebuilds, 1);
  assert.equal(readJsonl(path.join(home, "events.jsonl")).length, 4);
  assert.equal(storage.health().event_count, 4);
  assert.equal(storage.getSessionMemorySummary(sessionId)?.outcomes.includes("bulk import final outcome"), true);

  storage.close();
});

test("bulk ingest reuses the raw event ID cache warmed by single ingest", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const sessionId = "bulk-cache-session";
  const cwd = "/tmp/bulk-cache";
  const rawLogPath = path.join(home, "events.jsonl");

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: sessionId, cwd, prompt: "seed raw event for cache warmup" }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));

  const fsModule = fs as typeof fs & { readFileSync: typeof fs.readFileSync };
  const originalReadFileSync = fsModule.readFileSync;
  let rawLogReads = 0;
  fsModule.readFileSync = ((...args: Parameters<typeof originalReadFileSync>) => {
    if (args[0] === rawLogPath) {
      rawLogReads += 1;
    }
    return originalReadFileSync(...args);
  }) as typeof originalReadFileSync;

  try {
    const bulkIngest = storage as unknown as {
      ingestMany(events: NormalizedEvent[]): { imported: number; skippedDuplicate: number; touchedSessions: string[] };
    };

    for (let batchIndex = 0; batchIndex < 4; batchIndex += 1) {
      const events = Array.from({ length: 500 }, (_, eventIndex) => normalizeHookEvent({
        hookEvent: "UserPromptSubmit",
        rawInput: JSON.stringify({
          session_id: sessionId,
          cwd,
          prompt: `cache batch ${batchIndex} event ${eventIndex}`,
        }),
        env: {},
        now: () => new Date(Date.UTC(2026, 5, 9, 12, batchIndex, eventIndex)),
      }));

      const result = bulkIngest.ingestMany(events);
      assert.equal(result.imported, 500);
      assert.equal(result.skippedDuplicate, 0);
      assert.deepEqual(result.touchedSessions, [sessionId]);
    }

    assert.equal(rawLogReads, 0);
    assert.equal(storage.health().event_count, 2001);
  } finally {
    fsModule.readFileSync = originalReadFileSync;
    storage.close();
  }
});

test("reopening synchronized storage does not rescan the raw log", () => {
  const home = tempHome();
  const rawLogPath = path.join(home, "events.jsonl");
  const seed = createStorage({ home });
  seed.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "reopen-fast-path", cwd: "/tmp/reopen-fast-path", prompt: "seed" }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));
  seed.close();

  const fsModule = fs as typeof fs & { readFileSync: typeof fs.readFileSync };
  const originalReadFileSync = fsModule.readFileSync;
  let rawLogReads = 0;
  fsModule.readFileSync = ((...args: Parameters<typeof originalReadFileSync>) => {
    if (args[0] === rawLogPath) rawLogReads += 1;
    return originalReadFileSync(...args);
  }) as typeof originalReadFileSync;

  try {
    const reopened = createStorage({ home });
    reopened.ingest(normalizeHookEvent({
      hookEvent: "PostToolUse",
      rawInput: JSON.stringify({ session_id: "reopen-fast-path", cwd: "/tmp/reopen-fast-path", tool_name: "Bash" }),
      env: {},
      now: () => new Date("2026-06-09T12:00:01.000Z"),
    }));
    reopened.close();
    assert.equal(rawLogReads, 0);
  } finally {
    fsModule.readFileSync = originalReadFileSync;
  }
});

test("bulk ingest can defer summary rebuilds until touched sessions are finalized", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const sessionId = "bulk-deferred-summary-session";
  const events = Array.from({ length: 4 }, (_, index) => normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: sessionId,
      cwd: "/tmp/bulk-deferred-summary",
      prompt: `deferred summary prompt ${index}`,
    }),
    env: {},
    now: () => new Date(Date.UTC(2026, 5, 9, 12, 0, index)),
  }));

  const first = storage.ingestMany(events.slice(0, 2), { rebuildSummaries: false });
  const second = storage.ingestMany(events.slice(2), { rebuildSummaries: false });

  assert.deepEqual(first.touchedSessions, [sessionId]);
  assert.deepEqual(second.touchedSessions, [sessionId]);
  assert.equal(storage.getSessionMemorySummary(sessionId), undefined);

  const rebuilt = storage.rebuildSessionMemorySummaries([...first.touchedSessions, ...second.touchedSessions]);

  assert.deepEqual(rebuilt, [sessionId]);
  assert.equal(storage.getSessionMemorySummary(sessionId)?.key_prompts.includes("deferred summary prompt 3"), true);

  storage.close();
});

test("bulk ingest retry after SQLite rollback does not duplicate raw JSONL", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "bulk-rollback-session",
      cwd: "/tmp/bulk-rollback",
      prompt: "bulk rollback retry prompt",
    }),
    env: {},
    now,
  });
  const internals = storage as unknown as {
    indexEventInTransaction: (event: NormalizedEvent, options: { rebuildSummary: boolean }) => unknown;
  };
  const originalIndexEventInTransaction = internals.indexEventInTransaction;
  internals.indexEventInTransaction = () => {
    throw new Error("forced index failure");
  };

  try {
    assert.throws(() => storage.ingestMany([event]), /forced index failure/u);
  } finally {
    internals.indexEventInTransaction = originalIndexEventInTransaction;
  }
  assert.equal(readJsonl(path.join(home, "events.jsonl")).length, 1);

  const retried = storage.ingestMany([event]);

  assert.equal(retried.imported, 0);
  assert.equal(retried.skippedDuplicate, 1);
  assert.equal(readJsonl(path.join(home, "events.jsonl")).length, 1);
  assert.equal(storage.health().event_count, 1);
  assert.deepEqual(storage.searchSessions({ query: "rollback retry", limit: 5 }).map((match) => match.session_id), [
    "bulk-rollback-session",
  ]);

  storage.close();
});

test("single ingest keeps a raw-durable event when SQLite indexing fails", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "single-index-failure-session",
      cwd: "/tmp/single-index-failure",
      prompt: "durable hook survives index failure",
    }),
    env: {},
    now,
  });
  const internals = storage as unknown as {
    indexEventInTransaction: (event: NormalizedEvent, options: { rebuildSummary: boolean }) => unknown;
  };
  const originalIndexEventInTransaction = internals.indexEventInTransaction;
  internals.indexEventInTransaction = () => {
    throw new Error("forced single index failure");
  };

  try {
    assert.doesNotThrow(() => storage.ingest(event));
  } finally {
    internals.indexEventInTransaction = originalIndexEventInTransaction;
  }

  assert.equal(readJsonl(path.join(home, "events.jsonl")).length, 1);
  assert.match(storage.health().index_error ?? "", /forced single index failure/u);

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "single-index-recovery-session",
      cwd: "/tmp/single-index-failure",
      prompt: "trigger same-process index recovery",
    }),
    env: {},
    now,
  }));

  assert.equal(storage.health().event_count, 2);
  assert.deepEqual(storage.searchSessions({ query: "durable hook survives", limit: 5 }).map((match) => match.session_id), [
    "single-index-failure-session",
  ]);

  storage.close();
});

test("retry after a raw-log fsync failure appends and syncs the event again", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "single-fsync-failure-session",
      cwd: "/tmp/single-fsync-failure",
      prompt: "do not acknowledge an event before its raw bytes are durable",
    }),
    env: {},
    now,
  });
  const originalFsyncSync = fs.fsyncSync;
  let fsyncCalls = 0;
  fs.fsyncSync = (descriptor) => {
    fsyncCalls += 1;
    if (fsyncCalls === 1) throw new Error("forced raw fsync failure");
    return originalFsyncSync(descriptor);
  };

  try {
    assert.throws(() => storage.ingest(event), /forced raw fsync failure/u);
    assert.deepEqual(readRawLog(path.join(home, "events.jsonl")).events, []);
    storage.ingest(event);
    assert.deepEqual(readRawLog(path.join(home, "events.jsonl")).events.map(({ event_id }) => event_id), [event.event_id]);
    assert.equal(fsyncCalls >= 3, true);
  } finally {
    fs.fsyncSync = originalFsyncSync;
    storage.close();
  }
});

test("raw-log coordinator setup failures do not enter the callback", () => {
  const home = tempHome();
  const rawLogPath = path.join(home, "events.jsonl");
  fs.mkdirSync(`${rawLogPath}.lock.sqlite`);
  let entered = false;

  assert.throws(() => withRawLogLock(rawLogPath, () => { entered = true; }));
  assert.equal(entered, false);
});

test("constructor replay leaves an interleaved raw append visible to the next opener", () => {
  const home = tempHome();
  const rawLogPath = path.join(home, "events.jsonl");
  const initial = createStorage({ home });
  initial.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "already-indexed", cwd: "/tmp/replay-race", prompt: "already indexed" }),
    env: {},
    now,
  }));
  initial.close();
  const seed = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "replay-seed", cwd: "/tmp/replay-race", prompt: "seed" }),
    env: {},
    now,
  });
  const interleaved = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "replay-interleaved", cwd: "/tmp/replay-race", prompt: "interleaved" }),
    env: {},
    now: () => new Date("2026-06-09T12:00:01.000Z"),
  });
  withRawLogLock(rawLogPath, () => appendRawEvents(rawLogPath, [seed]));
  const prototype = LcmStorage.prototype as unknown as {
    indexEventInTransaction: (event: NormalizedEvent, options: { rebuildSummary: boolean }) => unknown;
  };
  const originalIndexEventInTransaction = prototype.indexEventInTransaction;
  let appended = false;
  prototype.indexEventInTransaction = function (event, options) {
    if (!appended) {
      appended = true;
      withRawLogLock(rawLogPath, () => appendRawEvents(rawLogPath, [interleaved]));
    }
    return originalIndexEventInTransaction.call(this, event, options);
  };

  // When: the first opener completes replay, then a second opener checks the persisted state.
  try {
    const first = createStorage({ home });
    try {
      assert.equal(first.hasEvent(seed.event_id), true);
      assert.equal(first.hasEvent(interleaved.event_id), false);
      assert.equal(first.health().index_synchronized, false);
    } finally {
      first.close();
    }
  } finally {
    prototype.indexEventInTransaction = originalIndexEventInTransaction;
  }
  const reopened = createStorage({ home });

  // Then: the append that raced replay is present in both authority and index.
  assert.equal(Array.from(readAllRawEvents(loadConfig({ home }))).length, 3);
  assert.equal(reopened.health().event_count, 3);
  assert.equal(reopened.health().index_synchronized, true);
  assert.equal(reopened.hasEvent(interleaved.event_id), true);
  reopened.close();
});

test("active replay cannot restore raw events deleted by concurrent retention", () => {
  const home = tempHome();
  fs.writeFileSync(path.join(home, ".env"), "CODEX_LCM_RETENTION_DAYS=30\n", { mode: 0o600 });
  const config = loadConfig({ home });
  const event = (sessionId: string, timestamp: string) => normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: sessionId, prompt: sessionId }),
    env: {},
    now: () => new Date(timestamp),
  });
  const first = event("expired-before-replay", "2026-06-01T00:00:00.000Z");
  const missed = event("expired-during-replay", "2026-06-01T01:00:00.000Z");
  const retained = event("still-retained", "2026-08-06T00:00:00.000Z");
  const initial = createStorage({ config });
  initial.ingest(first);
  initial.close();
  appendRawEvents(config.rawLogPath, [missed]);

  const originalExec = DatabaseSync.prototype.exec;
  let expired = 0;
  DatabaseSync.prototype.exec = function (sql) {
    const stack = new Error().stack;
    if (sql === "BEGIN IMMEDIATE" && stack?.includes("replayActiveRawLogToIndex") && !stack.includes("withRawLogLock")) {
      DatabaseSync.prototype.exec = originalExec;
      appendSegmentedEvents(config, [retained], { segmentCapBytes: fs.statSync(config.rawLogPath).size + 1 });
      createStorage({ config }).close();
      expired = runMaintenanceOnce(config, { now: () => new Date(retained.timestamp) }).expired;
    }
    return originalExec.call(this, sql);
  };

  try {
    const reopened = createStorage({ config });
    try {
      assert.equal(expired, 1);
      assert.deepEqual(Array.from(readAllRawEvents(config), ({ event_id }) => event_id), [retained.event_id]);
      assert.equal(reopened.hasEvent(first.event_id), false);
      assert.equal(reopened.hasEvent(missed.event_id), false);
      assert.equal(reopened.hasEvent(retained.event_id), true);
      assert.equal(reopened.health().index_synchronized, true);
      assert.equal(reopened.getSessionMemorySummary(first.session_id)?.session_id, first.session_id);
    } finally {
      reopened.close();
    }
  } finally {
    DatabaseSync.prototype.exec = originalExec;
  }
});

test("raw-log workers with the same PID do not clear each other's active lock", async () => {
  // Given: worker A owns the raw lock long enough for worker B to poll it.
  const home = tempHome();
  const rawLogPath = path.join(home, "events.jsonl");
  const activePath = path.join(home, "worker-holder-active");
  const rawLogModuleUrl = new URL("../src/raw-log.ts", import.meta.url).href;
  const holder = new Worker(String.raw`
    const fs = require("node:fs");
    const { parentPort, workerData } = require("node:worker_threads");
    const wait = new Int32Array(new SharedArrayBuffer(4));
    (async () => {
      const { withRawLogLock } = await import(workerData.rawLogModuleUrl);
      withRawLogLock(workerData.rawLogPath, () => {
        fs.writeFileSync(workerData.activePath, "active");
        parentPort.postMessage("locked");
        Atomics.wait(wait, 0, 0, 250);
        fs.unlinkSync(workerData.activePath);
      });
    })();
  `, { eval: true, workerData: { activePath, rawLogModuleUrl, rawLogPath } });
  const holderDone = new Promise<void>((resolve, reject) => {
    holder.once("error", reject);
    holder.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`holder worker exited ${code}`)));
  });
  await new Promise<void>((resolve, reject) => {
    holder.once("error", reject);
    holder.once("message", () => resolve());
  });
  const waiter = new Worker(String.raw`
    const fs = require("node:fs");
    const { workerData } = require("node:worker_threads");
    (async () => {
      const { withRawLogLock } = await import(workerData.rawLogModuleUrl);
      withRawLogLock(workerData.rawLogPath, () => {
        if (fs.existsSync(workerData.activePath)) throw new Error("waiter worker entered concurrently");
      });
    })();
  `, { eval: true, workerData: { activePath, rawLogModuleUrl, rawLogPath } });

  // When: worker B attempts to acquire the same raw-log lock.
  const waiterDone = new Promise<void>((resolve, reject) => {
    waiter.once("error", reject);
    waiter.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`waiter worker exited ${code}`)));
  });

  // Then: worker B enters only after worker A releases.
  try {
    await Promise.all([holderDone, waiterDone]);
  } finally {
    await Promise.all([holder.terminate(), waiter.terminate()]);
  }
});

test("raw-log waiter times out without evicting an active owner after ten seconds", async () => {
  // Given: a separate process that holds the writer lock beyond the former stale timeout.
  const home = tempHome();
  const rawLogPath = path.join(home, "events.jsonl");
  const activePath = path.join(home, "holder-active");
  const moduleUrl = new URL("../src/raw-log.ts", import.meta.url).href;
  const holderEvent = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "slow-holder", cwd: "/tmp/slow-holder", prompt: "holder" }),
    env: {},
    now,
  });
  const waiterEvent = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "slow-waiter", cwd: "/tmp/slow-waiter", prompt: "waiter" }),
    env: {},
    now: () => new Date("2026-06-09T12:00:01.000Z"),
  });
  const holder = spawn(process.execPath, [
    "--no-warnings",
    "--input-type=module",
    "--eval",
    `const fs = await import("node:fs"); const { appendRawEvents, withRawLogLock } = await import(process.env.RAW_LOG_MODULE_URL); const wait = new Int32Array(new SharedArrayBuffer(4)); withRawLogLock(process.env.RAW_LOG_PATH, () => { fs.writeFileSync(process.env.ACTIVE_PATH, "active"); process.stdout.write("locked\\n"); Atomics.wait(wait, 0, 0, 10500); fs.unlinkSync(process.env.ACTIVE_PATH); appendRawEvents(process.env.RAW_LOG_PATH, [JSON.parse(process.env.RAW_EVENT)]); });`,
  ], {
    env: {
      ...process.env,
      ACTIVE_PATH: activePath,
      RAW_EVENT: JSON.stringify(holderEvent),
      RAW_LOG_MODULE_URL: moduleUrl,
      RAW_LOG_PATH: rawLogPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const holderDone = new Promise<void>((resolve, reject) => {
    holder.once("error", reject);
    holder.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`holder exited ${code}`)));
  });
  const holderReady = await new Promise<string>((resolve, reject) => {
    holder.once("error", reject);
    holder.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8")));
    holder.once("exit", (code) => reject(new Error(`holder exited before acquiring lock: ${code}`)));
  });
  assert.match(holderReady, /locked/u);

  // When: another process waits to append while the owner stays active beyond ten seconds.
  const waiter = spawnSync(process.execPath, [
    "--no-warnings",
    "--input-type=module",
    "--eval",
    `const fs = await import("node:fs"); const { appendRawEvents, withRawLogLock } = await import(process.env.RAW_LOG_MODULE_URL); withRawLogLock(process.env.RAW_LOG_PATH, () => { if (fs.existsSync(process.env.ACTIVE_PATH)) throw new Error("waiter entered concurrently"); appendRawEvents(process.env.RAW_LOG_PATH, [JSON.parse(process.env.RAW_EVENT)]); });`,
  ], {
    encoding: "utf8",
    env: {
      ...process.env,
      ACTIVE_PATH: activePath,
      RAW_EVENT: JSON.stringify(waiterEvent),
      RAW_LOG_MODULE_URL: moduleUrl,
      RAW_LOG_PATH: rawLogPath,
    },
    timeout: 15_000,
  });

  await holderDone;

  // Then: the waiter fails without entering or evicting the live owner.
  assert.equal(waiter.status, 1, waiter.stderr || `waiter terminated with ${waiter.signal}`);
  assert.match(waiter.stderr, /RawLogLockTimeoutError: codex-lcm: raw log lock timeout:/u);
  assert.deepEqual(readRawLog(rawLogPath).events.map(({ event_id }) => event_id), [holderEvent.event_id]);
});

test("raw-log coordinator contention uses the typed ten-second timeout", async () => {
  // Given: another process holds the current-version stale-cleanup coordinator.
  const home = tempHome();
  const rawLogPath = path.join(home, "events.jsonl");
  const coordinatorPath = `${rawLogPath}.lock.sqlite`;
  const moduleUrl = new URL("../src/raw-log.ts", import.meta.url).href;
  const holder = spawn(process.execPath, [
    "--no-warnings",
    "--input-type=module",
    "--eval",
    `const { DatabaseSync } = await import("node:sqlite"); const wait = new Int32Array(new SharedArrayBuffer(4)); const db = new DatabaseSync(process.env.COORDINATOR_PATH); db.exec("BEGIN IMMEDIATE"); process.stdout.write("locked\\n"); Atomics.wait(wait, 0, 0, 10500); db.exec("ROLLBACK"); db.close();`,
  ], {
    env: { ...process.env, COORDINATOR_PATH: coordinatorPath },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const holderDone = new Promise<void>((resolve, reject) => {
    holder.once("error", reject);
    holder.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`coordinator holder exited ${code}`)));
  });
  await new Promise<void>((resolve, reject) => {
    holder.once("error", reject);
    holder.stdout.once("data", () => resolve());
  });

  // When: a raw writer waits for the coordinator deadline.
  const waiter = spawnSync(process.execPath, [
    "--no-warnings",
    "--input-type=module",
    "--eval",
    `const { withRawLogLock } = await import(process.env.RAW_LOG_MODULE_URL); withRawLogLock(process.env.RAW_LOG_PATH, () => { throw new Error("coordinator waiter entered"); });`,
  ], {
    encoding: "utf8",
    env: { ...process.env, RAW_LOG_MODULE_URL: moduleUrl, RAW_LOG_PATH: rawLogPath },
    timeout: 15_000,
  });
  await holderDone;

  // Then: the callback never runs and the typed timeout reaches the process boundary.
  assert.equal(waiter.status, 1, waiter.stderr || `waiter terminated with ${waiter.signal}`);
  assert.match(waiter.stderr, /RawLogLockTimeoutError: codex-lcm: raw log lock timeout:/u);
  assert.doesNotMatch(waiter.stderr, /coordinator waiter entered/u);
});

test("derived index work does not hold the raw-log writer lock", () => {
  // Given: a parent ingest whose derived index step launches an independent raw writer.
  const home = tempHome();
  const rawLogPath = path.join(home, "events.jsonl");
  const storage = createStorage({ home });
  const parent = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "slow-index-parent", cwd: "/tmp/slow-index", prompt: "parent" }),
    env: {},
    now,
  });
  const child = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "slow-index-child", cwd: "/tmp/slow-index", prompt: "child" }),
    env: {},
    now: () => new Date("2026-06-09T12:00:01.000Z"),
  });
  const internals = storage as unknown as {
    indexEventInTransaction: (event: NormalizedEvent, options: { rebuildSummary: boolean }) => unknown;
  };
  const originalIndexEventInTransaction = internals.indexEventInTransaction;
  let childResult: ReturnType<typeof spawnSync> | undefined;
  internals.indexEventInTransaction = function (event, options) {
    childResult = spawnSync(process.execPath, [
      "--no-warnings",
      "--input-type=module",
      "--eval",
      `const { appendRawEvents, withRawLogLock } = await import(process.env.RAW_LOG_MODULE_URL); withRawLogLock(process.env.RAW_LOG_PATH, () => appendRawEvents(process.env.RAW_LOG_PATH, [JSON.parse(process.env.RAW_EVENT)]));`,
    ], {
      encoding: "utf8",
      env: {
        ...process.env,
        RAW_EVENT: JSON.stringify(child),
        RAW_LOG_MODULE_URL: new URL("../src/raw-log.ts", import.meta.url).href,
        RAW_LOG_PATH: rawLogPath,
      },
      timeout: 1_500,
    });
    return originalIndexEventInTransaction.call(this, event, options);
  };

  // When: the parent reaches derived indexing.
  try {
    storage.ingest(parent);
  } finally {
    internals.indexEventInTransaction = originalIndexEventInTransaction;
  }

  // Then: the child acquires the raw lock before parent derived work finishes.
  const childError = typeof childResult?.stderr === "string" && childResult.stderr.length > 0
    ? childResult.stderr
    : `child terminated with ${childResult?.signal}`;
  assert.equal(childResult?.status, 0, childError);
  assert.equal(readRawLog(rawLogPath).events.length, 2);
  storage.close();
});

test("raw event ID cache invalidates after a same-size edit with restored mtime", () => {
  // Given: a cached ID set and an external same-size raw rewrite that restores mtime.
  const home = tempHome();
  const rawLogPath = path.join(home, "events.jsonl");
  const storage = createStorage({ home });
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "cache-rewrite", cwd: "/tmp/cache-rewrite", prompt: "restore me" }),
    env: {},
    now,
  });
  storage.ingest(event);
  const pinnedMtime = new Date("2026-06-09T11:59:00.000Z");
  fs.utimesSync(rawLogPath, pinnedMtime, pinnedMtime);
  assert.equal(storage.ingestMany([event]).skippedDuplicate, 1);
  const before = fs.statSync(rawLogPath);
  const replacementId = "f".repeat(event.event_id.length);
  fs.writeFileSync(rawLogPath, fs.readFileSync(rawLogPath, "utf8").replace(event.event_id, replacementId));
  fs.utimesSync(rawLogPath, before.atime, before.mtime);

  // When: the original event is ingested again.
  const result = storage.ingestMany([event]);

  // Then: the changed ctime forces a rescan and restores the missing raw event.
  assert.equal(result.imported, 1);
  assert.equal(result.skippedDuplicate, 0);
  assert.deepEqual(new Set(readRawLog(rawLogPath).events.map(({ event_id }) => event_id)), new Set([replacementId, event.event_id]));
  storage.close();
});

test("bulk ingest persists raw JSONL before surfacing a SQLite lock timeout", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const blocker = new DatabaseSync(path.join(home, "index.sqlite"));
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "bulk-lock-timeout-session",
      cwd: "/tmp/bulk-lock-timeout",
      prompt: "do not silently drop this locked import",
    }),
    env: {},
    now,
  });

  blocker.exec("BEGIN IMMEDIATE");
  try {
    assert.throws(() => storage.ingestMany([event]), /database is locked/iu);
    assert.equal(readJsonl(path.join(home, "events.jsonl")).length, 1);
  } finally {
    blocker.exec("ROLLBACK");
    blocker.close();
    storage.close();
  }
});

test("single ingest keeps a raw-durable event when SQLite is locked", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const blocker = new DatabaseSync(path.join(home, "index.sqlite"));
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "single-lock-timeout-session",
      cwd: "/tmp/single-lock-timeout",
      prompt: "locked hook must reach the caller",
    }),
    env: {},
    now,
  });

  blocker.exec("BEGIN IMMEDIATE");
  try {
    assert.doesNotThrow(() => storage.ingest(event));
    assert.equal(readJsonl(path.join(home, "events.jsonl")).length, 1);
    assert.match(storage.health().index_error ?? "", /database is locked/iu);
  } finally {
    blocker.exec("ROLLBACK");
    blocker.close();
    storage.close();
  }
});

test("concurrent bulk ingest writers append an event ID to raw JSONL once", async () => {
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "concurrent-bulk-session",
      cwd: "/tmp/concurrent-bulk",
      prompt: "concurrent durable import",
    }),
    env: {},
    now,
  });
  const result = await runConcurrentIngestWriters(["bulk", "bulk"], event);

  assert.equal(result.rawEventCount, 1);
  assert.equal(result.indexedEventCount, 1);
  assert.equal(result.rawAppendAttempts, 1);
});

test("concurrent single ingest writers append an event ID to raw JSONL once", async () => {
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "concurrent-single-session",
      cwd: "/tmp/concurrent-single",
      prompt: "concurrent single durable hook",
    }),
    env: {},
    now,
  });
  const result = await runConcurrentIngestWriters(["single", "single"], event);

  assert.equal(result.rawEventCount, 1);
  assert.equal(result.indexedEventCount, 1);
  assert.equal(result.rawAppendAttempts, 1);
});

test("concurrent single and bulk ingest writers append an event ID to raw JSONL once", async () => {
  const event = normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "concurrent-mixed-session",
      cwd: "/tmp/concurrent-mixed",
      prompt: "concurrent mixed durable hook",
    }),
    env: {},
    now,
  });
  const result = await runConcurrentIngestWriters(["single", "bulk"], event);

  assert.equal(result.rawEventCount, 1);
  assert.equal(result.indexedEventCount, 1);
  assert.equal(result.rawAppendAttempts, 1);
});

test("indexes large path-backed tool outputs as file references", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const content = JSON.stringify({
    rows: Array.from({ length: 800 }, (_, index) => ({ id: index, label: `large file row ${index}` })),
  });

  storage.ingest(normalizeHookEvent({
    hookEvent: "PostToolUse",
    rawInput: JSON.stringify({
      session_id: "file-ref-session",
      cwd: "/tmp/file-ref",
      tool_name: "Read",
      tool_response: {
        file_path: "/tmp/file-ref/data.json",
        result: { content },
      },
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));

  const refs = storage.getFileRefsForSession("file-ref-session");

  assert.equal(refs.length, 1);
  assert.equal(refs[0].path, "/tmp/file-ref/data.json");
  assert.equal(refs[0].session_id, "file-ref-session");
  assert.equal(refs[0].mime_type, "application/json");
  assert.equal(refs[0].byte_count, Buffer.byteLength(content, "utf8"));
  assert.match(refs[0].file_ref_id, /^file:/u);
  assert.match(refs[0].sha256, /^[a-f0-9]{64}$/u);
  assert.match(refs[0].exploration_summary, /JSON object/u);
  assert.match(refs[0].exploration_summary, /rows/u);

  const described = storage.getFileRef(refs[0].file_ref_id);
  assert.deepEqual(described, refs[0]);

  storage.close();
});

test("overflow search scans references older than the former fixed ceiling", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const overflowDir = path.join(home, "overflow");
  fs.mkdirSync(overflowDir, { recursive: true });
  const events = Array.from({ length: 257 }, (_, index) => {
    const content = index === 0 ? "overflow-beyond-ceiling-needle" : `overflow filler ${index}`;
    const hash = sha256(content);
    const overflowPath = path.join(overflowDir, `${hash}.json`);
    fs.writeFileSync(overflowPath, content);
    return normalizeHookEvent({
      hookEvent: "PostToolUse",
      rawInput: JSON.stringify({
        session_id: `overflow-ceiling-${index}`,
        cwd: "/tmp/overflow-ceiling",
        overflow_ref: {
          sha256: hash,
          byte_count: Buffer.byteLength(content),
          sanitized_byte_count: Buffer.byteLength(content),
          path: overflowPath,
        },
      }),
      env: {},
      now: () => new Date(Date.UTC(2026, 5, 9, 12, 0, index)),
    });
  });
  storage.ingestMany(events);

  const matches = storage.searchOverflow({ query: "overflow-beyond-ceiling-needle", limit: 1 });

  assert.equal(matches.length, 1);
  assert.equal(matches[0].session_id, "overflow-ceiling-0");
  storage.close();
});

test("overflow search bounds verified bytes without charging invalid references", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const overflowDir = path.join(home, "overflow");
  fs.mkdirSync(overflowDir, { recursive: true });
  const needle = "overflow-budget-old-needle";
  const needleHash = sha256(needle);
  const needlePath = path.join(overflowDir, `${needleHash}.json`);
  fs.writeFileSync(needlePath, needle);
  const events = [normalizeHookEvent({
    hookEvent: "PostToolUse",
    rawInput: JSON.stringify({
      session_id: "overflow-budget-old",
      cwd: "/tmp/overflow-budget",
      overflow_ref: {
        sha256: needleHash,
        byte_count: Buffer.byteLength(needle),
        sanitized_byte_count: Buffer.byteLength(needle),
        path: needlePath,
      },
    }),
    env: {},
    now,
  })];
  for (let index = 1; index <= 5; index += 1) {
    const hash = sha256(`missing overflow ${index}`);
    events.push(normalizeHookEvent({
      hookEvent: "PostToolUse",
      rawInput: JSON.stringify({
        session_id: `overflow-budget-${index}`,
        cwd: "/tmp/overflow-budget",
        overflow_ref: {
          sha256: hash,
          byte_count: 16 * 1024 * 1024,
          sanitized_byte_count: 16 * 1024 * 1024,
          path: path.join(overflowDir, `${hash}.json`),
        },
      }),
      env: {},
      now: () => new Date(Date.UTC(2026, 5, 9, 12, 0, index)),
    }));
  }
  storage.ingestMany(events);

  assert.equal(storage.searchOverflow({ query: needle, limit: 1 })[0]?.session_id, "overflow-budget-old");

  const filler = Buffer.alloc(16 * 1024 * 1024, "x");
  const fillerHash = sha256(filler);
  const fillerPath = path.join(overflowDir, `${fillerHash}.json`);
  fs.writeFileSync(fillerPath, filler);
  storage.ingestMany(Array.from({ length: 5 }, (_, index) => normalizeHookEvent({
    hookEvent: "PostToolUse",
    rawInput: JSON.stringify({
      session_id: `overflow-budget-valid-${index}`,
      cwd: "/tmp/overflow-budget",
      overflow_ref: {
        sha256: fillerHash,
        byte_count: filler.length,
        sanitized_byte_count: filler.length,
        path: fillerPath,
      },
    }),
    env: {},
    now: () => new Date(Date.UTC(2026, 5, 9, 12, 0, 10 + index)),
  })));

  assert.deepEqual(storage.searchOverflow({ query: needle, limit: 1 }), []);
  storage.close();
});

test("overflow recovery refuses event-supplied paths outside managed storage", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const content = "must not be read";
  const externalPath = path.join(tempHome("codex-lcm-external-overflow-"), "payload.json");
  fs.writeFileSync(externalPath, content);
  const hash = sha256(content);

  storage.ingest(normalizeHookEvent({
    hookEvent: "PostToolUse",
    rawInput: JSON.stringify({
      session_id: "untrusted-overflow-session",
      cwd: "/tmp/untrusted-overflow",
      overflow_ref: {
        sha256: hash,
        byte_count: Buffer.byteLength(content),
        sanitized_byte_count: Buffer.byteLength(content),
        path: externalPath,
      },
    }),
    env: {},
    now,
  }));

  assert.throws(
    () => storage.describeMemory({ fileId: `overflow:${hash}` }),
    /outside the managed overflow directory/u,
  );
  storage.close();
});

test("overflow recovery advances past a multibyte character with a tiny byte request", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const content = "😀tail";
  const hash = sha256(content);
  const overflowPath = path.join(home, "overflow", `${hash}.json`);
  fs.mkdirSync(path.dirname(overflowPath), { recursive: true });
  fs.writeFileSync(overflowPath, content);

  storage.ingest(normalizeHookEvent({
    hookEvent: "PostToolUse",
    rawInput: JSON.stringify({
      session_id: "utf8-overflow-session",
      cwd: "/tmp/utf8-overflow",
      overflow_ref: {
        sha256: hash,
        byte_count: Buffer.byteLength(content),
        sanitized_byte_count: Buffer.byteLength(content),
        path: overflowPath,
      },
    }),
    env: {},
    now,
  }));

  const description = storage.describeMemory({
    fileId: `overflow:${hash}`,
    maxBytes: 1,
  });
  assert.equal(description.target, "overflow_ref");
  if (description.target === "overflow_ref") {
    assert.equal(description.overflow_ref.content, "😀");
    assert.equal((description.overflow_ref.next_offset ?? 0) > 0, true);
  }
  storage.close();
});

test("lists root and child sessions with stable cursor pagination", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  for (const [sessionId, timestamp, parentSessionId] of [
    ["root-new", "2026-07-14T12:00:02.000Z", undefined],
    ["child", "2026-07-14T12:00:01.000Z", "root-old"],
    ["root-old", "2026-07-14T12:00:00.000Z", undefined],
  ] as const) {
    storage.ingest(normalizeHookEvent({
      hookEvent: "SessionStart",
      rawInput: JSON.stringify({
        session_id: sessionId,
        cwd: "/tmp/session-list",
        ...(parentSessionId ? { parent_session_id: parentSessionId } : {}),
      }),
      env: {},
      now: () => new Date(timestamp),
    }));
  }

  const first = storage.listSessions({ since: "2026-07-14T12:00:00Z", limit: 1 });
  const second = storage.listSessions({ since: "2026-07-14T12:00:00Z", limit: 1, cursor: first.next_cursor });
  const roots = storage.listSessions({ since: "2026-07-14T12:00:00Z", rootsOnly: true });

  assert.deepEqual(first.sessions.map((session) => session.session_id), ["root-new"]);
  assert.equal(first.next_cursor, "1");
  assert.deepEqual(second.sessions.map((session) => session.session_id), ["child"]);
  assert.deepEqual(roots.sessions.map((session) => session.session_id), ["root-new", "root-old"]);
  storage.close();
});

test("lists compact session summaries in one bounded query", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  for (const [index, prompt] of ["Investigate LCM memory pressure", "Add the cleanup command"].entries()) {
    storage.ingest(normalizeHookEvent({
      hookEvent: "UserPromptSubmit",
      rawInput: JSON.stringify({
        session_id: "session-list-summary",
        cwd: "/tmp/session-list-summary",
        prompt,
      }),
      env: {},
      now: () => new Date(Date.UTC(2026, 6, 14, 12, 0, index)),
    }));
  }
  storage.ingest(normalizeHookEvent({
    hookEvent: "Stop",
    rawInput: JSON.stringify({
      session_id: "session-list-summary",
      cwd: "/tmp/session-list-summary",
      last_assistant_message: "Cleanup implementation completed",
    }),
    env: {},
    now: () => new Date("2026-07-14T12:00:02.000Z"),
  }));

  const plain = storage.listSessions({ cwd: "/tmp/session-list-summary" });
  const enriched = storage.listSessions({ cwd: "/tmp/session-list-summary", includeSummaries: true });

  assert.equal(plain.sessions[0].summary, undefined);
  assert.match(enriched.sessions[0].summary?.title ?? "", /Investigate LCM memory pressure/u);
  assert.equal(enriched.sessions[0].summary?.source_event_count, 3);
  assert.deepEqual(enriched.sessions[0].summary?.outcomes, ["Cleanup implementation completed"]);
  storage.close();
});

test("root usage includes descendant session tokens", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  storage.ingest(normalizeHookEvent({
    hookEvent: "TokenCount",
    rawInput: JSON.stringify({
      session_id: "usage-root",
      cwd: "/tmp/usage-root",
      usage: { input_token_count: 10, total_token_count: 10 },
    }),
    env: {},
    now,
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "TokenCount",
    rawInput: JSON.stringify({
      session_id: "usage-child",
      parent_session_id: "usage-root",
      cwd: "/tmp/usage-child",
      usage: { input_token_count: 20, total_token_count: 20 },
    }),
    env: {},
    now,
  }));

  const usage = storage.usage({ cwd: "/tmp/usage-root", rootsOnly: true });

  assert.equal(usage.totals.sessions, 2);
  assert.equal(usage.totals.input_tokens, 30);
  assert.equal(usage.totals.total_tokens, 30);
  storage.close();
});

test("infers child lineage from codex delegation prompts", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "delegated-child",
      cwd: "/tmp/delegated-child",
      prompt: "<codex_delegation><source_thread_id>delegation-root</source_thread_id><task>inspect tests</task></codex_delegation>",
    }),
    env: {},
    now,
  }));

  const child = storage.listSessions({ parentSessionId: "delegation-root" }).sessions[0];

  assert.equal(child.session_id, "delegated-child");
  assert.equal(child.parent_session_id, "delegation-root");
  storage.close();
});

test("cleanup compacts legacy search text while preserving the raw log", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "cleanup-session", cwd: "/tmp/cleanup", prompt: "keep searchable cleanup evidence" }),
    env: {},
    now,
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "PreToolUse",
    rawInput: JSON.stringify({ session_id: "cleanup-session", cwd: "/tmp/cleanup", tool_name: "Read", tool_input: { path: "/tmp/file" } }),
    env: {},
    now,
  }));
  storage.close();

  const rawLogPath = path.join(home, "events.jsonl");
  const rawBefore = fs.readFileSync(rawLogPath, "utf8");
  const db = new DatabaseSync(path.join(home, "index.sqlite"));
  try {
    db.exec("UPDATE events SET text = raw_json");
    db.exec(`
      INSERT INTO event_fts (rowid, event_id, session_id, cwd, repo_root, hook_event, content)
      SELECT rowid, event_id, session_id, cwd, COALESCE(repo_root, ''), hook_event, raw_json
      FROM events
      WHERE hook_event = 'PreToolUse'
    `);
  } finally {
    db.close();
  }

  const previewStorage = createStorage({ home, readOnly: true });
  const preview = previewStorage.cleanupIndex();
  previewStorage.close();
  assert.equal(preview.applied, false);
  assert.equal(preview.event_fts_rows_before, 2);
  assert.equal(preview.projected_event_fts_rows, 1);
  assert.equal(preview.event_text_bytes_before > 0, true);

  const cleanupStorage = createStorage({ home });
  const applied = cleanupStorage.cleanupIndex({ apply: true });
  cleanupStorage.close();

  assert.equal(applied.applied, true);
  assert.equal(applied.event_fts_rows_after, 1);
  assert.equal(applied.event_text_bytes_after, 0);
  assert.equal(applied.raw_log_preserved, true);
  assert.equal(fs.readFileSync(rawLogPath, "utf8"), rawBefore);
  const verified = new DatabaseSync(path.join(home, "index.sqlite"), { readOnly: true });
  try {
    assert.equal(verified.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
  } finally {
    verified.close();
  }
});

test("cleanup acquires the write lock before snapshotting searchable events", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "cleanup-lock", cwd: "/tmp/cleanup-lock", prompt: "preserve concurrent evidence" }),
    env: {},
    now,
  }));

  const db = (storage as unknown as { db: DatabaseSync }).db;
  const calls: string[] = [];
  const originalExec = db.exec.bind(db);
  const originalPrepare = db.prepare.bind(db);
  db.exec = (sql: string) => {
    calls.push(sql.trim());
    return originalExec(sql);
  };
  db.prepare = (sql: string) => {
    calls.push(sql.trim());
    return originalPrepare(sql);
  };

  storage.cleanupIndex({ apply: true });
  storage.close();

  const beginIndex = calls.findIndex((sql) => sql === "BEGIN IMMEDIATE");
  const snapshotIndex = calls.findIndex((sql) => sql.includes("AS raw_json") && sql.includes("FROM events"));
  const optimizeIndex = calls.findIndex((sql) => sql === "INSERT INTO event_fts(event_fts) VALUES('optimize')");
  const vacuumIndex = calls.findIndex((sql) => sql === "VACUUM");
  assert.equal(beginIndex >= 0, true);
  assert.equal(snapshotIndex >= 0, true);
  assert.equal(optimizeIndex >= 0, true);
  assert.equal(vacuumIndex >= 0, true);
  assert.equal(beginIndex < snapshotIndex, true);
  assert.equal(optimizeIndex < vacuumIndex, true);
});

test("raw fallback usage includes more than one page of sessions", () => {
  const home = tempHome();
  fs.mkdirSync(path.join(home, "index.sqlite"));
  const storage = createStorage({ home });
  for (let index = 0; index < 501; index += 1) {
    storage.ingest(normalizeHookEvent({
      hookEvent: "TokenCount",
      rawInput: JSON.stringify({
        session_id: `raw-usage-${index}`,
        cwd: "/tmp/raw-usage",
        usage: { input_token_count: 1, total_token_count: 1 },
      }),
      env: {},
      now,
    }));
  }

  assert.deepEqual(storage.usage().totals, {
    sessions: 501,
    input_tokens: 501,
    cached_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 501,
  });
  storage.close();
});

test("writable storage backfills file references for existing indexed events", () => {
  const home = tempHome();
  const content = JSON.stringify({
    rows: Array.from({ length: 800 }, (_, index) => ({ id: index, label: `backfill file row ${index}` })),
  });
  const storage = createStorage({ home });
  storage.ingest(normalizeHookEvent({
    hookEvent: "PostToolUse",
    rawInput: JSON.stringify({
      session_id: "file-ref-backfill-session",
      cwd: "/tmp/file-ref-backfill",
      tool_name: "Read",
      tool_response: {
        file_path: "/tmp/file-ref-backfill/data.json",
        content,
      },
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));
  storage.close();

  const db = new DatabaseSync(path.join(home, "index.sqlite"));
  try {
    db.exec("DELETE FROM file_refs");
    try {
      db.exec("DELETE FROM index_metadata WHERE key = 'file_refs_backfilled_v1'");
    } catch {
      // Old indexes did not have migration metadata.
    }
  } finally {
    db.close();
  }

  const reopened = createStorage({ home });
  const refs = reopened.getFileRefsForSession("file-ref-backfill-session");

  assert.equal(refs.length, 1);
  assert.equal(refs[0].path, "/tmp/file-ref-backfill/data.json");
  assert.equal(refs[0].byte_count, Buffer.byteLength(content, "utf8"));

  reopened.close();
});

test("post-compaction reason text is a summary signal fallback", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "PostCompact",
    rawInput: JSON.stringify({
      session_id: "postcompact-reason-session",
      cwd: "/tmp/postcompact-reason",
      trigger: "manual",
      reason: "manual compaction finished after context got tight",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));

  const summary = storage.getSessionMemorySummary("postcompact-reason-session");
  assert.match(summary?.overview ?? "", /context got tight/u);
  assert.deepEqual(summary?.outcomes, ["manual compaction finished after context got tight"]);

  storage.close();
});

test("empty post-compaction events do not refresh derived summaries", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "empty-postcompact-session",
      cwd: "/tmp/empty-postcompact",
      prompt: "initial compaction setup",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));

  storage.ingest(normalizeHookEvent({
    hookEvent: "PostCompact",
    rawInput: JSON.stringify({
      session_id: "empty-postcompact-session",
      cwd: "/tmp/empty-postcompact",
      trigger: "auto",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:01.000Z"),
  }));

  const summary = storage.getSessionMemorySummary("empty-postcompact-session");
  assert.equal(summary?.updated_at, "2026-06-09T12:00:00.000Z");
  assert.deepEqual(summary?.source_event_ids.length, 1);
  assert.deepEqual(storage.stats().hook_event_counts, { PostCompact: 1, UserPromptSubmit: 1 });

  storage.close();
});

test("post-compaction does not create checkpoint nodes", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "PreCompact",
    rawInput: JSON.stringify({
      session_id: "compact-checkpoint-session",
      cwd: "/tmp/compact-checkpoint",
      reason: "before compact",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "PostCompact",
    rawInput: JSON.stringify({
      session_id: "compact-checkpoint-session",
      cwd: "/tmp/compact-checkpoint",
      summary: "after compact",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:01.000Z"),
  }));

  const graph = storage.getSessionGraph("compact-checkpoint-session", { limit: 20 });
  assert.equal(graph.nodes.filter((node) => node.kind === "checkpoint").length, 1);
  assert.deepEqual(storage.stats().hook_event_counts, { PostCompact: 1, PreCompact: 1 });

  storage.close();
});

test("search sessions relaxes broad queries when strict FTS has no match", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "broad-session",
      cwd: "/tmp/broad",
      prompt: "codex-lcm retrieval quality notes",
    }),
    env: {},
    now,
  }));

  const matches = storage.searchSessions({
    query: "how is codex-lcm working out retrieval quality plumbing intelligence layer",
    limit: 5,
  });

  assert.deepEqual(matches.map((match) => match.session_id), ["broad-session"]);

  storage.close();
});

test("search sessions ranks substantive broad matches ahead of newer shallow matches", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "substantive-session",
      cwd: "/tmp/broad",
      prompt: "codex-lcm retrieval quality plumbing intelligence layer assessment",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "shallow-session",
      cwd: "/tmp/broad",
      prompt: "quality",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:01:00.000Z"),
  }));

  const matches = storage.searchSessions({
    query: "how is codex-lcm working out retrieval quality plumbing intelligence layer",
    limit: 2,
  });

  assert.deepEqual(matches.map((match) => match.session_id), ["substantive-session", "shallow-session"]);

  storage.close();
});

test("search sessions merges summary and raw-event candidates before ranking a query tier", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "summary-candidate",
      cwd: "/tmp/merged-search",
      prompt: "merged evidence",
    }),
    env: {},
    now,
  }));
  for (let index = 0; index < 5; index += 1) {
    storage.ingest(normalizeHookEvent({
      hookEvent: "UserPromptSubmit",
      rawInput: JSON.stringify({
        session_id: "raw-candidate",
        cwd: "/tmp/merged-search",
        prompt: `merged evidence raw occurrence ${index}`,
      }),
      env: {},
      now: () => new Date(Date.UTC(2026, 5, 9, 12, 1, index)),
    }));
  }
  storage.close();

  const db = new DatabaseSync(path.join(home, "index.sqlite"));
  try {
    db.prepare("DELETE FROM event_fts WHERE rowid IN (SELECT rowid FROM events WHERE session_id = ?1)").run("summary-candidate");
    db.prepare("DELETE FROM session_summary_fts WHERE rowid IN (SELECT rowid FROM session_summaries WHERE session_id = ?1)").run("summary-candidate");
    db.prepare("DELETE FROM summary_node_fts WHERE rowid IN (SELECT rowid FROM summary_nodes WHERE session_id = ?1)").run("raw-candidate");
    db.prepare("DELETE FROM session_summary_fts WHERE rowid IN (SELECT rowid FROM session_summaries WHERE session_id = ?1)").run("raw-candidate");
  } finally {
    db.close();
  }

  const readOnlyStorage = createStorage({ home, readOnly: true });
  const matches = readOnlyStorage.searchSessions({ query: "merged evidence", limit: 2 });

  assert.deepEqual(matches.map((match) => match.session_id), ["raw-candidate", "summary-candidate"]);
  assert.equal(matches[0].best_match?.kind, "event");
  assert.equal(matches[0].match_count, 5);

  readOnlyStorage.close();
});

test("retrieves recent context by explicit session or latest cwd match", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "SessionStart",
    rawInput: JSON.stringify({ session_id: "older", cwd: "/tmp/work", message: "first" }),
    env: {},
    now: () => new Date("2026-06-09T11:00:00.000Z"),
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "newer", cwd: "/tmp/work", prompt: "latest context" }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));

  assert.equal(storage.getCurrentSession({ cwd: "/tmp/work" })?.session_id, "newer");
  assert.equal(storage.getRecentContext({ cwd: "/tmp/work", limit: 5 }).session_id, "newer");
  assert.equal(storage.getRecentContext({ sessionId: "older", limit: 5 }).events[0].session_id, "older");

  storage.close();
});

test("records notes and packs context within a budget", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.recordNote({
    sessionId: "note-session",
    cwd: "/tmp/notes",
    text: "Important design note about session-first retrieval.",
  });

  const packed = storage.packContext({
    query: "session-first",
    budgetTokens: 80,
  });

  assert.match(packed.markdown, /Important design note/u);
  assert.equal(packed.sources.some((source) => source.kind === "note"), true);
  assert.ok(packed.estimated_tokens <= 80);

  storage.close();
});

test("packs summary nodes before bounded source events", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "summary-session",
      cwd: "/tmp/summary",
      prompt: "Improve codex-lcm summarization ranking with topic extraction and provenance.",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "Stop",
    rawInput: JSON.stringify({
      session_id: "summary-session",
      cwd: "/tmp/summary",
      last_assistant_message: "Implemented deterministic session summaries, indexed topics, and source event pointers.",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:01:00.000Z"),
  }));

  const packed = storage.packContext({
    cwd: "/tmp/summary",
    query: "summarization ranking topic extraction provenance",
    budgetTokens: 350,
  });

  const summaryIndex = packed.markdown.indexOf("Summary Node");
  const sourceIndex = packed.markdown.indexOf("Source Events");
  assert.notEqual(summaryIndex, -1);
  assert.notEqual(sourceIndex, -1);
  assert.equal(summaryIndex < sourceIndex, true);
  assert.match(packed.markdown, /Topics: .*summarization/u);
  assert.match(packed.markdown, /UserPromptSubmit/u);
  assert.equal(packed.sources.some((source) => source.kind === "summary" && source.session_id === "summary-session"), true);

  storage.close();
});

test("search sessions uses extracted summary topics for broad semantic clues", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "semantic-session",
      cwd: "/tmp/semantic",
      prompt: "The retrieval layer should surface compact clue titles across sessions.",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));

  const matches = storage.searchSessions({
    query: "semantic clue finding compact titles",
    limit: 5,
  });

  assert.deepEqual(matches.map((match) => match.session_id), ["semantic-session"]);

  storage.close();
});

test("search sessions explains the best summary-node match", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "discovery-session",
      cwd: "/tmp/discovery",
      prompt: "Improve search session discovery with summary node snippets and source lineage.",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "Stop",
    rawInput: JSON.stringify({
      session_id: "discovery-session",
      cwd: "/tmp/discovery",
      last_assistant_message: "Added explainable best-match metadata for session discovery.",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:01:00.000Z"),
  }));

  const [match] = storage.searchSessions({
    query: "summary node snippets source lineage",
    limit: 5,
  });

  assert.equal(match.session_id, "discovery-session");
  assert.equal(match.best_match?.kind, "summary_node");
  assert.equal(typeof match.best_match?.score, "number");
  assert.match(match.best_match?.snippet ?? "", /summary node snippets|source lineage/u);
  assert.equal(match.best_match?.topics?.includes("summary"), true);
  assert.ok(match.best_match?.node_id?.startsWith("summary:discovery-session"));

  storage.close();
});

test("search sessions can exclude the latest cwd session to surface prior history", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const cwd = "/tmp/history-search";

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "prior-history",
      cwd,
      prompt: "Rebuild history for summary DAG ranking and source lineage retrieval.",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "current-chat",
      cwd,
      prompt: "Current chat repeats summary DAG ranking source lineage terms while discussing search.",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:05:00.000Z"),
  }));

  const matches = storage.searchSessions({
    cwd,
    query: "summary DAG ranking source lineage",
    limit: 5,
    excludeCurrentSession: true,
  });

  assert.deepEqual(matches.map((match) => match.session_id), ["prior-history"]);
  assert.equal(matches[0].best_match?.kind, "summary_node");

  storage.close();
});

test("search sessions prefer real work over generated suggestion sessions", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const cwd = "/tmp/suggestion-noise";

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "real-work",
      cwd,
      prompt: "Implement lossless-claw hermes-lcm style multi-depth summary DAG ranking and retrieval.",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "Stop",
    rawInput: JSON.stringify({
      session_id: "real-work",
      cwd,
      last_assistant_message: "Added source-rich summary nodes and tuned lcm_search_sessions discovery ranking.",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:01:00.000Z"),
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "generated-suggestions",
      cwd,
      prompt: "# Overview Generate 0 to 3 hyperpersonalized suggestions for what this user can do with Codex in this local project: /tmp/suggestion-noise\nSuggest lossless-claw hermes-lcm multi-depth summary DAG ranking retrieval follow-up work.",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:10:00.000Z"),
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "Stop",
    rawInput: JSON.stringify({
      session_id: "generated-suggestions",
      cwd,
      last_assistant_message: JSON.stringify({
        suggestions: [{
          title: "Tune lossless-claw hermes-lcm ranking",
          description: "Search session discovery can mention multi-depth summary DAG ranking retrieval.",
        }],
      }),
    }),
    env: {},
    now: () => new Date("2026-06-09T12:11:00.000Z"),
  }));

  const matches = storage.searchSessions({
    cwd,
    query: "lossless-claw hermes-lcm multi-depth summary DAG ranking retrieval",
    limit: 5,
  });

  assert.equal(matches[0].session_id, "real-work");

  const auditMatches = storage.searchSessions({
    cwd,
    query: "hyperpersonalized suggestions",
    limit: 5,
  });

  assert.equal(auditMatches[0].session_id, "generated-suggestions");

  storage.close();
});

test("search sessions do not surface raw tool chatter as discovery matches", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "PostToolUse",
    rawInput: JSON.stringify({
      session_id: "tool-chatter",
      cwd: "/tmp/tool-chatter",
      tool_name: "Bash",
      tool_response: "lossless-claw hermes-lcm multi-depth summary DAG ranking retrieval",
    }),
    env: {},
    now,
  }));

  const matches = storage.searchSessions({
    query: "lossless-claw hermes-lcm multi-depth summary DAG ranking retrieval",
    limit: 5,
  });

  assert.deepEqual(matches.map((match) => match.session_id), []);

  storage.close();
});

test("search sessions only surface generated suggestions for explicit suggestion queries", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const cwd = "/tmp/generated-suggestion-only";

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "generated-suggestions-only",
      cwd,
      prompt: "# Overview Generate 0 to 3 hyperpersonalized suggestions for what this user can do with Codex in this local project: /tmp/generated-suggestion-only\nMention lossless-claw hermes-lcm multi-depth summary DAG ranking retrieval.",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "Stop",
    rawInput: JSON.stringify({
      session_id: "generated-suggestions-only",
      cwd,
      last_assistant_message: JSON.stringify({
        suggestions: [{
          title: "Tune lossless-claw hermes-lcm ranking",
          description: "Use multi-depth summary DAG ranking retrieval.",
        }],
      }),
    }),
    env: {},
    now: () => new Date("2026-06-09T12:01:00.000Z"),
  }));

  const broadMatches = storage.searchSessions({
    cwd,
    query: "lossless-claw hermes-lcm multi-depth summary DAG ranking retrieval",
    limit: 5,
  });

  assert.deepEqual(broadMatches.map((match) => match.session_id), []);

  const auditMatches = storage.searchSessions({
    cwd,
    query: "hyperpersonalized suggestions",
    limit: 5,
  });

  assert.deepEqual(auditMatches.map((match) => match.session_id), ["generated-suggestions-only"]);

  storage.close();
});

test("search sessions rank source-rich implementation history over tiny marker sessions", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const cwd = "/tmp/discovery-confidence";

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "implementation-history",
      cwd,
      prompt: "Implement summary DAG ranking retrieval with source lineage and confidence scoring.",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:00:00.000Z"),
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "Stop",
    rawInput: JSON.stringify({
      session_id: "implementation-history",
      cwd,
      last_assistant_message: "Finished implementation history: source-rich summary nodes, ranking signals, and retrieval verification.",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:01:00.000Z"),
  }));
  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "tiny-marker",
      cwd,
      prompt: "summary DAG ranking retrieval implementation history marker reply exactly",
    }),
    env: {},
    now: () => new Date("2026-06-09T12:10:00.000Z"),
  }));

  const matches = storage.searchSessions({
    cwd,
    query: "summary DAG ranking retrieval implementation history",
    limit: 5,
  });

  assert.deepEqual(matches.map((match) => match.session_id), ["implementation-history", "tiny-marker"]);
  assert.equal(matches[0].discovery?.confidence, "high");
  assert.equal(matches[1].discovery?.confidence, "low");
  assert.equal((matches[0].discovery?.score ?? 0) > (matches[1].discovery?.score ?? 0), true);

  storage.close();
});

test("search sessions prefer the strongest evidence when aggregate relevance ties", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const cwd = "/tmp/strongest-evidence";
  const strongSignals = [
    "alpha beta gamma delta",
    "epsilon alpha",
    "gamma",
    "delta",
  ];

  for (const [index, prompt] of strongSignals.entries()) {
    storage.ingest(normalizeHookEvent({
      hookEvent: "UserPromptSubmit",
      rawInput: JSON.stringify({ session_id: "strong-evidence", cwd, prompt }),
      env: {},
      now: () => new Date(Date.UTC(2026, 5, 9, 12, 0, index)),
    }));
  }
  for (let index = 0; index < 4; index += 1) {
    storage.ingest(normalizeHookEvent({
      hookEvent: "UserPromptSubmit",
      rawInput: JSON.stringify({ session_id: "recent-adjacent", cwd, prompt: "alpha beta" }),
      env: {},
      now: () => new Date(Date.UTC(2026, 5, 10, 12, 0, index)),
    }));
  }
  storage.close();
  clearDerivedSummaries(home);

  const readOnlyStorage = createStorage({ home, readOnly: true });
  const matches = readOnlyStorage.searchSessions({
    cwd,
    query: "alpha beta gamma delta epsilon",
    limit: 5,
  });

  assert.deepEqual(matches.map((match) => match.session_id), ["strong-evidence", "recent-adjacent"]);
  assert.equal(matches[0].best_match?.score, 4);
  assert.equal(matches[1].best_match?.score, 2);

  readOnlyStorage.close();
});

test("session summary topics prefer signal terms over prompt filler", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({
      session_id: "topic-quality-session",
      cwd: "/tmp/topic-quality",
      prompt: "What is the summary stop words in the code? Why is that there? Is that kind of hacky? If so, improve it.",
    }),
    env: {},
    now,
  }));

  const summary = storage.getSessionMemorySummary("topic-quality-session");

  assert.ok(summary);
  assert.deepEqual(summary.topics.slice(0, 5), ["summary", "stop", "words", "code", "hacky"]);
  assert.equal(summary.topics.includes("that"), false);
  assert.equal(summary.topics.includes("there"), false);

  storage.close();
});

test("packed summaries expose latest matching prompts in long sessions", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const sessionId = "summary-tail-session";
  const cwd = "/tmp/summary-tail";

  for (let index = 0; index < 8; index += 1) {
    storage.ingest(normalizeHookEvent({
      hookEvent: "UserPromptSubmit",
      rawInput: JSON.stringify({
        session_id: sessionId,
        cwd,
        prompt: index === 7
          ? "LATEST-TAIL-PROMPT improve codex-lcm retrieval summaries"
          : `older prompt ${index}`,
      }),
      env: {},
      now: () => new Date(Date.UTC(2026, 5, 9, 12, 0, index)),
    }));
  }

  const summary = storage.getSessionMemorySummary(sessionId);
  assert.ok(summary);
  assert.deepEqual(summary.topics.slice(0, 2), ["latest-tail-prompt", "codex-lcm"]);

  const packed = storage.packContext({
    cwd,
    query: "LATEST-TAIL-PROMPT retrieval summaries",
    budgetTokens: 320,
  });

  const latestPromptIndex = packed.markdown.indexOf("LATEST-TAIL-PROMPT");
  const rawEventIndex = packed.markdown.indexOf("UserPromptSubmit");
  assert.notEqual(latestPromptIndex, -1);
  assert.notEqual(rawEventIndex, -1);
  assert.equal(latestPromptIndex < rawEventIndex, true);

  storage.close();
});

test("session summaries include latest high-signal events in very long sessions", () => {
  const home = tempHome();
  const storage = createStorage({ home });
  const sessionId = "long-summary-session";
  const cwd = "/tmp/long-summary";

  for (let index = 0; index < 1001; index += 1) {
    storage.ingest(normalizeHookEvent({
      hookEvent: "UserPromptSubmit",
      rawInput: JSON.stringify({
        session_id: sessionId,
        cwd,
        prompt: index === 0 ? "Initial long session summary topic" : `summary filler prompt ${index}`,
      }),
      env: {},
      now: () => new Date(Date.UTC(2026, 5, 9, 12, 0, index)),
    }));
  }
  storage.ingest(normalizeHookEvent({
    hookEvent: "Stop",
    rawInput: JSON.stringify({
      session_id: sessionId,
      cwd,
      last_assistant_message: "FINAL-LONG-SUMMARY-OUTCOME captured after the first thousand events.",
    }),
    env: {},
    now: () => new Date(Date.UTC(2026, 5, 9, 12, 20, 0)),
  }));

  const summary = storage.getSessionMemorySummary(sessionId);

  assert.ok(summary);
  assert.equal(summary.updated_at, "2026-06-09T12:20:00.000Z");
  assert.equal(summary.outcomes.some((outcome) => outcome.includes("FINAL-LONG-SUMMARY-OUTCOME")), true);
  assert.equal(summary.source_event_ids.length > 0, true);

  storage.close();
});

test("still appends raw JSONL when SQLite index is unavailable", () => {
  const home = tempHome();
  fs.mkdirSync(path.join(home, "index.sqlite"));
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "raw-first", cwd: "/tmp/raw", prompt: "raw append survives" }),
    env: {},
    now,
  }));

  const raw = fs.readFileSync(path.join(home, "events.jsonl"), "utf8");
  assert.match(raw, /raw append survives/u);
  assert.equal(storage.health().event_count, 1);

  storage.close();
});

test("health falls back to raw JSONL when SQLite queries fail after open", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "health-query-fail", cwd: "/tmp/raw", prompt: "raw health fallback" }),
    env: {},
    now,
  }));

  (storage as unknown as { db: { prepare: () => never; close: () => void } }).db = {
    prepare() {
      throw new Error("query failure");
    },
    close() {},
  };

  const health = storage.health();
  assert.equal(health.index_available, false);
  assert.match(health.index_error ?? "", /query failure/u);
  assert.equal(health.event_count, 1);
  assert.equal(health.session_count, 1);

  storage.close();
});

test("context plan falls back to raw JSONL when SQLite queries fail after open", () => {
  const home = tempHome();
  const storage = createStorage({ home });

  storage.ingest(normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "context-plan-query-fail", cwd: "/tmp/raw", prompt: "raw context plan fallback" }),
    env: {},
    now,
  }));

  (storage as unknown as { db: { prepare: () => never; close: () => void } }).db = {
    prepare() {
      throw new Error("query failure");
    },
    close() {},
  };

  const plan = storage.getContextPlan({ sessionId: "context-plan-query-fail" });
  assert.equal(plan.session_id, "context-plan-query-fail");
  assert.equal(plan.estimated_recent_tokens > 0, true);
  assert.equal(plan.state, "under_limit");

  storage.close();
});

function ingestStatsFixture(storage: ReturnType<typeof createStorage>): void {
  for (let index = 0; index < 8; index += 1) {
    storage.ingest(normalizeHookEvent({
      hookEvent: "UserPromptSubmit",
      rawInput: JSON.stringify({
        session_id: "stats-session",
        cwd: "/tmp/stats",
        prompt: `stats fixture high signal prompt ${index}`,
      }),
      env: {},
      now: () => new Date(Date.UTC(2026, 5, 9, 12, 0, index)),
    }));
  }
  storage.ingest(normalizeHookEvent({
    hookEvent: "PreCompact",
    rawInput: JSON.stringify({
      session_id: "stats-session",
      cwd: "/tmp/stats",
      trigger: "auto",
      reason: "stats fixture compact marker",
    }),
    env: {},
    now: () => new Date(Date.UTC(2026, 5, 9, 12, 0, 8)),
  }));
}

type ConcurrentIngestMode = "single" | "bulk";

async function runConcurrentIngestWriters(
  modes: readonly [ConcurrentIngestMode, ConcurrentIngestMode],
  event: NormalizedEvent,
): Promise<{ rawEventCount: number; indexedEventCount: number; rawAppendAttempts: number }> {
  const home = tempHome("codex-lcm-concurrent-ingest-");
  const rawLogPath = path.join(home, "events.jsonl");
  const initializedStorage = createStorage({ home });
  initializedStorage.close();
  const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 5);
  const state = new Int32Array(barrier);
  const workerScript = String.raw`
    const fs = require("node:fs");
    const { workerData } = require("node:worker_threads");
    const state = new Int32Array(workerData.barrier);
    const signal = (index) => {
      Atomics.add(state, index, 1);
      Atomics.add(state, 4, 1);
      Atomics.notify(state, 4);
    };
    const originalAppendFileSync = fs.appendFileSync;
    fs.appendFileSync = (...args) => {
      if (args[0] === workerData.rawLogPath) signal(2);
      return originalAppendFileSync(...args);
    };

    (async () => {
      const { createStorage } = await import(workerData.storageUrl);
      const storage = createStorage({ home: workerData.home });
      const originalExec = storage.db.exec.bind(storage.db);
      storage.db.exec = (sql) => {
        if (sql === "BEGIN IMMEDIATE") signal(3);
        return originalExec(sql);
      };
      const readyWorkers = Atomics.add(state, 0, 1) + 1;
      if (readyWorkers === 2) {
        Atomics.store(state, 1, 1);
        Atomics.notify(state, 1);
      } else {
        Atomics.wait(state, 1, 0);
      }
      try {
        if (workerData.mode === "single") {
          storage.ingest(workerData.event);
        } else {
          storage.ingestMany([workerData.event], { rebuildSummaries: false });
        }
      } finally {
        storage.close();
      }
    })();
  `;
  const workers = modes.map((mode) => new Worker(workerScript, {
    eval: true,
    workerData: {
      barrier,
      event,
      home,
      mode,
      rawLogPath,
      storageUrl: new URL("../src/storage.ts", import.meta.url).href,
    },
  }));

  try {
    await Promise.all(workers.map((worker) => new Promise<void>((resolve, reject) => {
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ingest worker exited with code ${code}`));
      });
    })));

    const reopened = createStorage({ home, readOnly: true });
    const indexedEventCount = reopened.health().event_count;
    reopened.close();
    return {
      rawEventCount: readJsonl(rawLogPath).length,
      indexedEventCount,
      rawAppendAttempts: Atomics.load(state, 2),
    };
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    fs.rmSync(home, { recursive: true, force: true });
  }
}
