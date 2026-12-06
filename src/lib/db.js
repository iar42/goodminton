/**
 * Thin helpers over the D1 binding. D1 rejects `undefined` bind values,
 * so they are normalised to null (matching what better-sqlite3 callers expected).
 */
function stmt(db, sql, params) {
  const s = db.prepare(sql);
  return params.length ? s.bind(...params.map(v => (v === undefined ? null : v))) : s;
}

export async function all(db, sql, ...params) {
  const { results } = await stmt(db, sql, params).all();
  return results;
}

export async function first(db, sql, ...params) {
  return stmt(db, sql, params).first();
}

/** Runs a write; returns D1 meta (last_row_id, changes, ...). */
export async function run(db, sql, ...params) {
  const { meta } = await stmt(db, sql, params).run();
  return meta;
}

/** Builds a prepared statement for use with db.batch(). */
export function prepare(db, sql, ...params) {
  return stmt(db, sql, params);
}
