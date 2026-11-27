import Database from "better-sqlite3";
import { mkdirSync, readdirSync, rmSync } from "fs";
import { join } from "path";
import { DATA_DIR } from "./db.js";

// VACUUM INTO writes a consistent copy even while the server is running. Keeps the newest `keep`.
export function backup(dataDir = DATA_DIR, keep = 7): string {
  const dir = join(dataDir, "backups");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `tracker-${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
  const src = new Database(join(dataDir, "tracker.db"), { readonly: true });
  try { src.prepare("VACUUM INTO ?").run(file); } finally { src.close(); }
  const old = readdirSync(dir).filter((f) => /^tracker-.*\.db$/.test(f)).sort().slice(0, -keep);
  for (const f of old) rmSync(join(dir, f));
  return file;
}

if (process.argv[1]?.endsWith("backup.ts")) console.log("backup written:", backup());
