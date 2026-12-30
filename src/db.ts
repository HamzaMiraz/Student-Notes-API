import { mkdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

// notes         - every note, as the student wrote it (never edited)
// profile_items - the current profile, one row per skill/interest/experience/goal
// changes       - append-only log linking each profile change to the note behind it
const SCHEMA = `
CREATE TABLE IF NOT EXISTS students (
  id         TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notes (
  id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id),
  text       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS profile_items (
  id            INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  student_id    TEXT NOT NULL REFERENCES students(id),
  category      TEXT NOT NULL CHECK (category IN ('skill', 'interest', 'experience', 'goal')),
  name          TEXT NOT NULL,
  name_key      TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('active', 'past')),
  first_note_id INTEGER NOT NULL REFERENCES notes(id),
  last_note_id  INTEGER NOT NULL REFERENCES notes(id),
  UNIQUE (student_id, category, name_key)
);

CREATE TABLE IF NOT EXISTS changes (
  id            INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  student_id    TEXT NOT NULL REFERENCES students(id),
  note_id       INTEGER NOT NULL REFERENCES notes(id),
  item_id       INTEGER NOT NULL REFERENCES profile_items(id),
  action        TEXT NOT NULL CHECK (action IN ('added', 'updated', 'removed', 'replaced', 'restored')),
  item_name     TEXT NOT NULL,
  previous_name TEXT
);

CREATE INDEX IF NOT EXISTS idx_notes_student ON notes (student_id, id);
CREATE INDEX IF NOT EXISTS idx_changes_student ON changes (student_id, id);
`;

/** Runs one SQL statement and returns its rows. */
export type Query = <Row>(sql: string, params?: unknown[]) => Promise<Row[]>;

export interface Database {
  query: Query;
  /** Either everything inside fn is saved or nothing is. */
  transaction<T>(fn: (query: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** A normal PostgreSQL server. */
export async function connectToServer(connectionString: string): Promise<Database> {
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 5000 });
  // Without this handler, a dropped idle connection would crash the process.
  pool.on("error", (err) => console.error(`Database connection lost: ${err.message}`));
  await pool.query(SCHEMA);

  return {
    query: async (sql, params) => (await pool.query(sql, params)).rows,
    async transaction(fn) {
      const client = await pool.connect();
      let failed: Error | undefined;
      try {
        await client.query("BEGIN");
        const result = await fn(async (sql, params) => (await client.query(sql, params)).rows);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch((rollbackError) => (failed = rollbackError));
        throw err;
      } finally {
        client.release(failed);
      }
    },
    close: () => pool.end(),
  };
}

/** PGlite: PostgreSQL running inside this process, so there is nothing to install. No folder = in memory. */
export async function openEmbedded(folder?: string): Promise<Database> {
  if (folder) mkdirSync(folder, { recursive: true });
  const db = await PGlite.create(folder);
  await db.exec(SCHEMA);

  return {
    query: async <Row>(sql: string, params?: unknown[]) => (await db.query<Row>(sql, params)).rows,
    transaction: (fn) =>
      db.transaction((tx) => fn(async <Row>(sql: string, params?: unknown[]) => (await tx.query<Row>(sql, params)).rows)),
    close: () => db.close(),
  };
}
