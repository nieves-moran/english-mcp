import pg from "pg";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set. Add a Postgres database in Railway and reference its DATABASE_URL.");
  process.exit(1);
}

// Return DATE columns as plain "YYYY-MM-DD" strings.
pg.types.setTypeParser(1082, (v) => v);

// "Today" follows the learner's clock, not the server's.
export const TIMEZONE = process.env.TIMEZONE || "America/Mexico_City";

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === "true" ? { rejectUnauthorized: false } : undefined,
  max: 5,
});

pool.on("error", (err) => console.error("Postgres pool error:", err.message));

export const q = (text, params) => pool.query(text, params);

export async function transaction(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn((text, params) => client.query(text, params));
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function today(query = q) {
  const { rows } = await query(`SELECT (now() AT TIME ZONE $1)::date AS d`, [TIMEZONE]);
  return rows[0].d;
}

// Creates tables if they don't exist. Safe to run on every start:
// it never drops or changes existing data.
export async function migrate() {
  await q(`
    CREATE TABLE IF NOT EXISTS items (
      id          SERIAL PRIMARY KEY,
      kind        TEXT NOT NULL CHECK (kind IN ('mistake', 'vocabulary')),
      category    TEXT NOT NULL DEFAULT 'other',
      wrong       TEXT NOT NULL DEFAULT '',
      correct     TEXT NOT NULL,
      explanation TEXT NOT NULL DEFAULT '',
      example     TEXT NOT NULL DEFAULT '',
      source      TEXT NOT NULL DEFAULT '',
      times_made  INTEGER NOT NULL DEFAULT 1,
      streak      INTEGER NOT NULL DEFAULT 0,
      next_review DATE NOT NULL,
      mastered_at TIMESTAMPTZ,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS items_review_idx ON items(next_review);

    CREATE TABLE IF NOT EXISTS attempts (
      id         SERIAL PRIMARY KEY,
      item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      answer     TEXT NOT NULL,
      correct    BOOLEAN NOT NULL,
      note       TEXT NOT NULL DEFAULT '',
      day        DATE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS attempts_item_idx ON attempts(item_id, day);
  `);
}
