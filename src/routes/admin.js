import { Hono } from 'hono';
import { all, first, run, prepare } from '../lib/db.js';
import { readBody } from '../lib/body.js';
import { createSession, destroySession, isAuthenticated, requireAuth, safeEqual } from '../lib/auth.js';
import { getCurrentSeasonRange, formatDate, zonedNow } from '../lib/dates.js';
import { sendReminderEmail } from '../services/email.js';
import { sendReminderSMS } from '../services/sms.js';

const admin = new Hono();

const SLUG_RE = /^[a-z0-9-]+$/;
const isUniqueError = (e) => /UNIQUE/i.test(e?.message || '');

// ── Auth ──────────────────────────────────────────────────────────────────────

admin.post('/api/login', async (c) => {
  const { password } = await readBody(c);
  const { ADMIN_PASSWORD, SESSION_SECRET } = c.env;

  if (!ADMIN_PASSWORD || !SESSION_SECRET) {
    return c.json({ error: 'Server is missing ADMIN_PASSWORD or SESSION_SECRET' }, 500);
  }
  if (typeof password === 'string' && safeEqual(password, ADMIN_PASSWORD)) {
    await createSession(c);
    return c.json({ success: true });
  }
  return c.json({ error: 'Invalid password' }, 401);
});

admin.post('/api/logout', (c) => {
  destroySession(c);
  return c.json({ success: true });
});

admin.get('/api/me', async (c) => c.json({ authenticated: await isAuthenticated(c) }));

// Everything below requires an authenticated admin
admin.use('/api/*', requireAuth);

// ── Teams ─────────────────────────────────────────────────────────────────────

admin.get('/api/teams', async (c) => {
  return c.json(await all(c.env.DB, `
    SELECT t.*,
      (SELECT COUNT(*) FROM players WHERE team_id = t.id AND active = 1) AS player_count
    FROM teams t
    ORDER BY t.name COLLATE NOCASE
  `));
});

admin.post('/api/teams', async (c) => {
  const db = c.env.DB;
  const { name, slug, description, location, day_of_week, play_time,
          season_start, season_end, min_players,
          reminder_hours_email, reminder_hours_sms } = await readBody(c);

  if (!SLUG_RE.test(slug)) {
    return c.json({ error: 'Slug must be lowercase letters, numbers, and hyphens only' }, 400);
  }

  try {
    const meta = await run(db, `
      INSERT INTO teams
        (name, slug, description, location, day_of_week, play_time, season_start, season_end,
         min_players, reminder_hours_email, reminder_hours_sms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, name, slug, description || null, location || null,
       day_of_week, play_time, season_start, season_end,
       min_players || 4,
       reminder_hours_email ?? 24,
       reminder_hours_sms   ?? 24);
    return c.json(await first(db, 'SELECT * FROM teams WHERE id = ?', meta.last_row_id));
  } catch (e) {
    if (isUniqueError(e)) return c.json({ error: 'That URL slug is already taken' }, 400);
    return c.json({ error: e.message }, 500);
  }
});

admin.put('/api/teams/:id', async (c) => {
  const db = c.env.DB;
  const id = c.req.param('id');
  const { name, slug, description, location, day_of_week, play_time,
          season_start, season_end, min_players,
          reminder_hours_email, reminder_hours_sms } = await readBody(c);

  if (!SLUG_RE.test(slug)) {
    return c.json({ error: 'Slug must be lowercase letters, numbers, and hyphens only' }, 400);
  }

  try {
    await run(db, `
      UPDATE teams SET
        name=?, slug=?, description=?, location=?, day_of_week=?, play_time=?,
        season_start=?, season_end=?, min_players=?,
        reminder_hours_email=?, reminder_hours_sms=?
      WHERE id=?
    `, name, slug, description || null, location || null,
       day_of_week, play_time, season_start, season_end,
       min_players,
       reminder_hours_email ?? 24,
       reminder_hours_sms   ?? 24,
       id);
    return c.json(await first(db, 'SELECT * FROM teams WHERE id = ?', id));
  } catch (e) {
    if (isUniqueError(e)) return c.json({ error: 'That URL slug is already taken' }, 400);
    return c.json({ error: e.message }, 500);
  }
});

admin.delete('/api/teams/:id', async (c) => {
  await run(c.env.DB, 'DELETE FROM teams WHERE id = ?', c.req.param('id'));
  return c.json({ success: true });
});

// ── Global player inventory ───────────────────────────────────────────────────

admin.get('/api/inventory', async (c) => {
  const db = c.env.DB;
  const [playersRes, membershipsRes] = await db.batch([
    prepare(db, `
      SELECT gp.*,
        (SELECT COUNT(*) FROM players p WHERE p.global_player_id = gp.id AND p.active = 1) AS team_count
      FROM global_players gp
      ORDER BY gp.name COLLATE NOCASE
    `),
    prepare(db, `
      SELECT p.global_player_id, p.role, t.name AS team_name, t.id AS team_id
      FROM players p
      JOIN teams t ON t.id = p.team_id
      WHERE p.active = 1 AND p.global_player_id IS NOT NULL
      ORDER BY t.name COLLATE NOCASE
    `),
  ]);

  const membershipMap = {};
  for (const m of membershipsRes.results) {
    (membershipMap[m.global_player_id] ||= []).push({ teamId: m.team_id, teamName: m.team_name, role: m.role });
  }

  return c.json(playersRes.results.map(p => ({ ...p, teams: membershipMap[p.id] || [] })));
});

admin.post('/api/inventory', async (c) => {
  const db = c.env.DB;
  const { name, email, phone, reminder_pref } = await readBody(c);
  if (!name || !String(name).trim()) return c.json({ error: 'Name is required' }, 400);

  const pref = ['none', 'email', 'sms', 'both'].includes(reminder_pref) ? reminder_pref : 'both';
  const meta = await run(db,
    'INSERT INTO global_players (name, email, phone, reminder_pref) VALUES (?, ?, ?, ?)',
    String(name).trim(), email || null, phone || null, pref);

  const gp = await first(db, 'SELECT * FROM global_players WHERE id = ?', meta.last_row_id);
  return c.json({ ...gp, teams: [] });
});

admin.put('/api/inventory/:id', async (c) => {
  const db = c.env.DB;
  const id = c.req.param('id');
  const { name, email, phone, reminder_pref } = await readBody(c);
  if (!name || !String(name).trim()) return c.json({ error: 'Name is required' }, 400);

  const pref = ['none', 'email', 'sms', 'both'].includes(reminder_pref) ? reminder_pref : 'both';
  const n = String(name).trim();

  await db.batch([
    prepare(db, 'UPDATE global_players SET name=?, email=?, phone=?, reminder_pref=? WHERE id=?',
      n, email || null, phone || null, pref, id),
    // Sync name/email/phone to all linked team player rows
    prepare(db, 'UPDATE players SET name=?, email=?, phone=? WHERE global_player_id=?',
      n, email || null, phone || null, id),
  ]);

  return c.json(await first(db, 'SELECT * FROM global_players WHERE id = ?', id));
});

/** Sends test email/SMS respecting the player's reminder preference. */
async function sendTestNotifications(env, { pref, email, phone, args }) {
  const result = { emailSent: false, smsSent: false, skippedEmail: null, skippedSms: null };

  if (pref === 'email' || pref === 'both') {
    if (email) {
      await sendReminderEmail(env, { ...args, to: email });
      result.emailSent = true;
    } else {
      result.skippedEmail = 'No email address on file';
    }
  } else {
    result.skippedEmail = 'Email reminders disabled for this player';
  }

  if (pref === 'sms' || pref === 'both') {
    if (phone) {
      await sendReminderSMS(env, { ...args, to: phone });
      result.smsSent = true;
    } else {
      result.skippedSms = 'No phone number on file';
    }
  } else {
    result.skippedSms = 'SMS reminders disabled for this player';
  }

  return result;
}

admin.post('/api/inventory/:id/test-notification', async (c) => {
  const db = c.env.DB;
  const gp = await first(db, 'SELECT * FROM global_players WHERE id = ?', c.req.param('id'));
  if (!gp) return c.json({ error: 'Player not found' }, 404);

  // Use their first active team for context, or fall back to placeholders
  const t = await first(db, `
    SELECT t.* FROM teams t
    JOIN players p ON p.team_id = t.id
    WHERE p.global_player_id = ? AND p.active = 1
    ORDER BY t.name COLLATE NOCASE LIMIT 1
  `, gp.id);

  const args = {
    playerName:  gp.name,
    teamName:    t ? t.name : 'Your Team',
    sessionDate: formatDate(zonedNow(c.env.TIMEZONE)),
    playTime:    t ? t.play_time : '20:00',
    location:    t ? t.location : null,
    teamSlug:    t ? t.slug : '',
    isTest:      true,
  };

  return c.json(await sendTestNotifications(c.env, {
    pref: gp.reminder_pref || 'both', email: gp.email, phone: gp.phone, args,
  }));
});

admin.delete('/api/inventory/:id', async (c) => {
  const db = c.env.DB;
  const id = c.req.param('id');
  // Removing from inventory does not remove team memberships: those stay as standalone players
  await db.batch([
    prepare(db, 'UPDATE players SET global_player_id = NULL WHERE global_player_id = ?', id),
    prepare(db, 'DELETE FROM global_players WHERE id = ?', id),
  ]);
  return c.json({ success: true });
});

// ── Players ───────────────────────────────────────────────────────────────────

admin.get('/api/teams/:id/players', async (c) => {
  return c.json(await all(c.env.DB,
    'SELECT * FROM players WHERE team_id = ? ORDER BY name COLLATE NOCASE', c.req.param('id')));
});

// Add a player to a team: either from inventory (globalPlayerId) or brand new
admin.post('/api/teams/:id/players', async (c) => {
  const db = c.env.DB;
  const teamId = c.req.param('id');
  const { globalPlayerId, role, name, email, phone } = await readBody(c);

  let resolvedName, resolvedEmail, resolvedPhone, resolvedGlobalId;

  if (globalPlayerId) {
    const gp = await first(db, 'SELECT * FROM global_players WHERE id = ?', globalPlayerId);
    if (!gp) return c.json({ error: 'Player not found in inventory' }, 404);

    const existing = await first(db,
      'SELECT id FROM players WHERE team_id = ? AND global_player_id = ?', teamId, globalPlayerId);
    if (existing) return c.json({ error: 'Player is already on this team' }, 400);

    resolvedName = gp.name;
    resolvedEmail = gp.email;
    resolvedPhone = gp.phone;
    resolvedGlobalId = gp.id;
  } else {
    if (!name || !String(name).trim()) return c.json({ error: 'Name is required' }, 400);
    resolvedName = String(name).trim();
    resolvedEmail = email || null;
    resolvedPhone = phone || null;

    // Also create a global player entry for the new person
    const meta = await run(db,
      'INSERT INTO global_players (name, email, phone) VALUES (?, ?, ?)',
      resolvedName, resolvedEmail, resolvedPhone);
    resolvedGlobalId = meta.last_row_id;
  }

  const playerRole = ['regular', 'backup'].includes(role) ? role : 'regular';

  const meta = await run(db, `
    INSERT INTO players (team_id, name, email, phone, global_player_id, role)
    VALUES (?, ?, ?, ?, ?, ?)
  `, teamId, resolvedName, resolvedEmail, resolvedPhone, resolvedGlobalId, playerRole);

  return c.json(await first(db, 'SELECT * FROM players WHERE id = ?', meta.last_row_id));
});

admin.put('/api/players/:id', async (c) => {
  const db = c.env.DB;
  const id = c.req.param('id');
  const { name, email, phone, active, role } = await readBody(c);
  const playerRole = ['regular', 'backup'].includes(role) ? role : 'regular';

  const player = await first(db, 'SELECT * FROM players WHERE id = ?', id);
  if (!player) return c.json({ error: 'Player not found' }, 404);
  if (!name || !String(name).trim()) return c.json({ error: 'Name is required' }, 400);

  const n = String(name).trim();
  const stmts = [
    prepare(db, 'UPDATE players SET name=?, email=?, phone=?, active=?, role=? WHERE id=?',
      n, email || null, phone || null, active ? 1 : 0, playerRole, id),
  ];

  // Sync contact info to the global player and all other teams this person is on
  if (player.global_player_id) {
    stmts.push(
      prepare(db, 'UPDATE global_players SET name=?, email=?, phone=? WHERE id=?',
        n, email || null, phone || null, player.global_player_id),
      prepare(db, 'UPDATE players SET name=?, email=?, phone=? WHERE global_player_id=? AND id != ?',
        n, email || null, phone || null, player.global_player_id, id),
    );
  }
  await db.batch(stmts);

  return c.json(await first(db, 'SELECT * FROM players WHERE id = ?', id));
});

admin.delete('/api/players/:id', async (c) => {
  await run(c.env.DB, 'DELETE FROM players WHERE id = ?', c.req.param('id'));
  return c.json({ success: true });
});

admin.post('/api/players/:id/test-notification', async (c) => {
  const db = c.env.DB;
  const player = await first(db, 'SELECT * FROM players WHERE id = ?', c.req.param('id'));
  if (!player) return c.json({ error: 'Player not found' }, 404);

  const t = await first(db, 'SELECT * FROM teams WHERE id = ?', player.team_id);

  const gp = player.global_player_id
    ? await first(db, 'SELECT reminder_pref FROM global_players WHERE id = ?', player.global_player_id)
    : null;

  const args = {
    playerName:  player.name,
    teamName:    t.name,
    sessionDate: formatDate(zonedNow(c.env.TIMEZONE)),
    playTime:    t.play_time,
    location:    t.location,
    teamSlug:    t.slug,
    isTest:      true,
  };

  return c.json(await sendTestNotifications(c.env, {
    pref: gp?.reminder_pref || 'both', email: player.email, phone: player.phone, args,
  }));
});

// ── Sessions ──────────────────────────────────────────────────────────────────

admin.get('/api/teams/:id/sessions', async (c) => {
  return c.json(await all(c.env.DB, `
    SELECT s.id, s.session_date,
      SUM(CASE WHEN r.status = 'in'      THEN 1 ELSE 0 END) AS confirmed,
      SUM(CASE WHEN r.status = 'out'     THEN 1 ELSE 0 END) AS declined,
      SUM(CASE WHEN r.status = 'pending' THEN 1 ELSE 0 END) AS pending
    FROM sessions s
    LEFT JOIN responses r ON r.session_id = s.id
    WHERE s.team_id = ?
    GROUP BY s.id
    ORDER BY s.session_date DESC
    LIMIT 30
  `, c.req.param('id')));
});

admin.get('/api/sessions/:sessionId/responses', async (c) => {
  return c.json(await all(c.env.DB, `
    SELECT p.name, p.role, r.status, r.updated_at, r.ip_address
    FROM responses r
    JOIN players p ON p.id = r.player_id
    WHERE r.session_id = ? AND r.status != 'pending'
    ORDER BY r.updated_at ASC
  `, c.req.param('sessionId')));
});

// ── Attendance ────────────────────────────────────────────────────────────────

admin.get('/api/teams/:id/attendance', async (c) => {
  const db = c.env.DB;
  const t = await first(db, 'SELECT * FROM teams WHERE id = ?', c.req.param('id'));
  if (!t) return c.json({ error: 'Team not found' }, 404);

  const range = getCurrentSeasonRange(t, zonedNow(c.env.TIMEZONE));

  const rows = await all(db, `
    SELECT p.id, p.name, p.role,
           COUNT(CASE WHEN r.status = 'in' THEN 1 END) AS played,
           COUNT(s.id) AS total_sessions
    FROM players p
    LEFT JOIN responses r ON r.player_id = p.id
    LEFT JOIN sessions s ON s.id = r.session_id
                        AND s.team_id = ?
                        AND s.session_date >= ?
                        AND s.session_date <= ?
    WHERE p.team_id = ? AND p.active = 1
    GROUP BY p.id
    ORDER BY p.role ASC, played DESC, p.name COLLATE NOCASE
  `, t.id, range.start, range.end, t.id);

  return c.json({ attendance: rows, seasonStart: range.start, seasonEnd: range.end });
});

// ── Vacations ─────────────────────────────────────────────────────────────────

admin.get('/api/teams/:id/vacations', async (c) => {
  return c.json(await all(c.env.DB, `
    SELECT v.id, v.start_date, v.end_date, v.note, p.name AS player_name
    FROM vacations v
    JOIN players p ON p.global_player_id = v.global_player_id
                   AND p.team_id = ? AND p.active = 1
    ORDER BY v.start_date DESC
  `, c.req.param('id')));
});

admin.delete('/api/vacations/:id', async (c) => {
  await run(c.env.DB, 'DELETE FROM vacations WHERE id = ?', c.req.param('id'));
  return c.json({ success: true });
});

// ── No-play dates ─────────────────────────────────────────────────────────────

admin.get('/api/no-play-dates', async (c) => {
  return c.json(await all(c.env.DB, `
    SELECT n.id, n.date, n.label, n.team_id, t.name AS team_name
    FROM no_play_dates n
    LEFT JOIN teams t ON t.id = n.team_id
    ORDER BY n.date DESC
  `));
});

admin.post('/api/no-play-dates', async (c) => {
  const db = c.env.DB;
  const { date, label, teamId } = await readBody(c);
  if (!date || !label) return c.json({ error: 'date and label are required' }, 400);

  const meta = await run(db,
    'INSERT INTO no_play_dates (date, label, team_id) VALUES (?, ?, ?)',
    date, String(label).trim(), teamId || null);

  return c.json(await first(db, `
    SELECT n.*, t.name AS team_name FROM no_play_dates n
    LEFT JOIN teams t ON t.id = n.team_id WHERE n.id = ?
  `, meta.last_row_id));
});

admin.delete('/api/no-play-dates/:id', async (c) => {
  await run(c.env.DB, 'DELETE FROM no_play_dates WHERE id = ?', c.req.param('id'));
  return c.json({ success: true });
});

// ── Database browser (read-only) ──────────────────────────────────────────────
// D1 has no read-only connection mode, so writes are prevented by only ever
// issuing SELECT/PRAGMA statements and rejecting anything else in /db/query.
// Cloudflare-internal tables (_cf_*) are hidden: D1 denies access to them.

const USER_TABLES_SQL = `
  SELECT name FROM sqlite_master
  WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'
`;

admin.get('/api/db/tables', async (c) => {
  const rows = await all(c.env.DB, `${USER_TABLES_SQL} ORDER BY name`);
  return c.json(rows.map(r => r.name));
});

admin.get('/api/db/tables/:table', async (c) => {
  const db = c.env.DB;
  const table = c.req.param('table');

  const exists = await first(db, `${USER_TABLES_SQL} AND name = ?`, table);
  if (!exists) return c.json({ error: 'Table not found' }, 404);

  const ident = `"${table.replace(/"/g, '""')}"`;
  const schema = await all(db, `PRAGMA table_info(${ident})`);

  const limit  = Math.min(parseInt(c.req.query('limit'))  || 50, 200);
  const offset = Math.max(parseInt(c.req.query('offset')) || 0, 0);
  const validCols = schema.map(col => col.name);
  const sortParam = c.req.query('sort');
  const sortCol = validCols.includes(sortParam) ? sortParam : (schema[0]?.name || 'rowid');
  const sortDir = c.req.query('dir') === 'ASC' ? 'ASC' : 'DESC';

  const [totalRes, rowsRes] = await db.batch([
    prepare(db, `SELECT COUNT(*) AS n FROM ${ident}`),
    prepare(db, `SELECT * FROM ${ident} ORDER BY "${sortCol.replace(/"/g, '""')}" ${sortDir} LIMIT ? OFFSET ?`,
      limit, offset),
  ]);

  return c.json({ schema, rows: rowsRes.results, total: totalRes.results[0].n, limit, offset });
});

admin.post('/api/db/query', async (c) => {
  const { sql: rawSql } = await readBody(c);
  const sql = String(rawSql || '').trim();
  if (!sql) return c.json({ error: 'SQL is required' }, 400);

  if (!/^select\s/i.test(sql)) {
    return c.json({ error: 'Only SELECT queries are allowed' }, 400);
  }
  if (sql.includes(';')) {
    return c.json({ error: 'Multiple statements are not allowed' }, 400);
  }

  try {
    const rows = await all(c.env.DB, sql);
    const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
    return c.json({ columns, rows, count: rows.length });
  } catch (e) {
    return c.json({ error: e.message }, 400);
  }
});

export default admin;
