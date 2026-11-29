import { constants as fsConstants, existsSync, rmSync, statSync } from "node:fs";
import { copyFile, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { initializeDatabaseSchema } from "@/lib/db";
import { createLibsqlClient } from "@/lib/libsql-client";

// Test-suite audit 2026-11-29 (T1, owner TG 5152): a fresh `initializeDatabaseSchema` runs every migration (about 130 ms
// on the T9, ~127 migrations), and the suite did it hundreds of times. This helper migrates ONE database per test process
// (each test file is its own process) and copies that file for every test that only needs "a database at the current
// schema", which costs a few milliseconds.
//
// What a copy is: exactly the file a fresh `initializeDatabaseSchema` leaves (checked: init writes no per-database unique
// value -- only the seeded `logical_paths` names and `schema_meta`), checkpointed and closed before it is copied, so the
// copy holds everything (no `-wal` content is left behind). Callers still run `initializeDatabaseSchema` on their own
// connection afterwards: on a current database it is the cheap "already current" pass, and it sets the per-connection
// PRAGMAs (busy_timeout, WAL) exactly as before.
//
// Not for tests ABOUT schema or migrations (fresh init, version stamps, idempotence, legacy upgrades, migration locks,
// staged snapshot migration): those keep a real fresh `initializeDatabaseSchema`.
//
// Isolation: the template lives in its own `mkdtemp` folder under os.tmpdir() -- under `npm test` that is the run's own
// folder (`ytm-test-run-<pid>-<ms>`, scripts/run-tests.mjs), never a shared or global place -- and is removed when the
// process exits.

let template: Promise<string> | null = null;

async function buildTemplate(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ytm-template-db-"));
  process.once("exit", () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // the run's folder is removed with the run anyway
    }
  });
  const file = path.join(dir, "template.db");
  const client = createLibsqlClient({ url: `file:${file}` });
  try {
    await initializeDatabaseSchema(client);
    // A partial checkpoint (busy = 1) would leave committed pages in `-wal`, which the copy would miss: fail loudly.
    const checkpoint = await client.execute("PRAGMA wal_checkpoint(TRUNCATE)");
    const busy = Number(checkpoint.rows[0]?.[0] ?? checkpoint.rows[0]?.busy);
    if (busy !== 0) throw new Error(`template database: wal_checkpoint(TRUNCATE) was not complete (busy=${busy})`);
  } finally {
    client.close();
  }
  const walBytes = existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0;
  if (walBytes !== 0) throw new Error(`template database: ${walBytes} bytes still in ${file}-wal after checkpoint and close`);
  return file;
}

/**
 * Copies this process's migrated template database to `file` (which must not exist yet) and returns its `file:` URL for
 * `createLibsqlClient`. The caller still calls `initializeDatabaseSchema` on the new connection.
 */
export async function migratedTestDbUrl(file: string): Promise<string> {
  template ??= buildTemplate().catch((error) => {
    template = null;
    throw error;
  });
  // COPYFILE_EXCL: never overwrite a database a test already made.
  await copyFile(await template, file, fsConstants.COPYFILE_EXCL);
  return `file:${file}`;
}
