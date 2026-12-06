import { Hono } from 'hono';
import { all, first, run, prepare } from '../lib/db.js';
import { readBody } from '../lib/body.js';
import {
  getNextSessionDate, isInSeason, formatDate, zonedNow, getCurrentSeasonRange,
} from '../lib/dates.js';

const team = new Hono();

const getTeam = (db, slug) => first(db, 'SELECT * FROM teams WHERE slug = ?', slug);

/**
 * Finds or creates the current week's session for a team.
 * Also ensures every active player has a response row, and auto-marks
 * vacationing players as 'out'.
 */
async function getOrCreateSession(env, t) {
  const db = env.DB;
  const sessionDate = getNextSessionDate(t.day_of_week, t.play_time, zonedNow(env.TIMEZONE));

  if (!isInSeason(sessionDate, t.season_start, t.season_end)) {
    return { inSeason: false, sessionDate };
  }

  const dateStr = formatDate(sessionDate);

  // Check for a no-play date (global or team-specific; team-specific takes priority)
  const noPlayDate = await first(db, `
    SELECT id, label FROM no_play_dates
    WHERE date = ? AND (team_id IS NULL OR team_id = ?)
    ORDER BY team_id IS NULL ASC
    LIMIT 1
  `, dateStr, t.id);

  if (noPlayDate) return { inSeason: true, sessionDate, noPlayDate };

  await run(db, 'INSERT OR IGNORE INTO sessions (team_id, session_date) VALUES (?, ?)', t.id, dateStr);
  const session = await first(db,
    'SELECT * FROM sessions WHERE team_id = ? AND session_date = ?', t.id, dateStr);

  // Ensure every active player has a response row, then auto-mark vacationers 'out'
  // (only overrides 'pending'). Done as one batch (single round trip, atomic).
  await db.batch([
    prepare(db, `
      INSERT OR IGNORE INTO responses (session_id, player_id, status)
      SELECT ?, id, 'pending' FROM players WHERE team_id = ? AND active = 1
    `, session.id, t.id),
    prepare(db, `
      UPDATE responses SET status = 'out', updated_at = CURRENT_TIMESTAMP
      WHERE session_id = ?
        AND status = 'pending'
        AND player_id IN (
          SELECT p.id FROM players p
          JOIN vacations v ON v.global_player_id = p.global_player_id
          WHERE v.start_date <= ? AND v.end_date >= ?
            AND p.active = 1
        )
    `, session.id, dateStr, dateStr),
  ]);

  return { inSeason: true, session, sessionDate };
}

// ── GET /api/t/:slug/session ──────────────────────────────────────────────────
team.get('/t/:slug/session', async (c) => {
  const db = c.env.DB;
  const t = await getTeam(db, c.req.param('slug'));
  if (!t) return c.json({ error: 'Team not found' }, 404);

  const { inSeason, session, sessionDate, noPlayDate } = await getOrCreateSession(c.env, t);

  const teamPublic = {
    id: t.id,
    name: t.name,
    description: t.description,
    location: t.location,
    play_time: t.play_time,
    day_of_week: t.day_of_week,
    min_players: t.min_players,
  };

  if (!inSeason) {
    return c.json({
      team: teamPublic,
      inSeason: false,
      seasonStart: t.season_start,
      seasonEnd: t.season_end,
      sessionDate: formatDate(sessionDate),
    });
  }

  if (noPlayDate) {
    return c.json({ team: teamPublic, inSeason: true, sessionDate: formatDate(sessionDate), noPlayDate });
  }

  const players = await all(db, `
    SELECT p.id, p.name, p.role,
           COALESCE(r.status, 'pending') AS status,
           r.updated_at
    FROM players p
    LEFT JOIN responses r ON r.player_id = p.id AND r.session_id = ?
    WHERE p.team_id = ? AND p.active = 1
    ORDER BY p.role ASC, p.name COLLATE NOCASE
  `, session.id, t.id);

  return c.json({
    team: teamPublic,
    inSeason: true,
    session: { id: session.id, date: session.session_date },
    players,
    confirmed: players.filter(p => p.status === 'in').length,
    declined:  players.filter(p => p.status === 'out').length,
    pending:   players.filter(p => p.status === 'pending').length,
  });
});

// ── POST /api/t/:slug/response ────────────────────────────────────────────────
team.post('/t/:slug/response', async (c) => {
  const db = c.env.DB;
  const { sessionId, playerId, status } = await readBody(c);

  if (!['in', 'out', 'pending'].includes(status)) {
    return c.json({ error: 'Invalid status' }, 400);
  }

  const t = await getTeam(db, c.req.param('slug'));
  if (!t) return c.json({ error: 'Team not found' }, 404);

  const player = await first(db,
    'SELECT id FROM players WHERE id = ? AND team_id = ? AND active = 1', playerId, t.id);
  if (!player) return c.json({ error: 'Player not found' }, 404);

  const session = await first(db,
    'SELECT id, session_date FROM sessions WHERE id = ? AND team_id = ?', sessionId, t.id);
  if (!session) return c.json({ error: 'Session not found' }, 404);

  const blocked = await first(db,
    'SELECT 1 FROM no_play_dates WHERE date = ? AND (team_id IS NULL OR team_id = ?)',
    session.session_date, t.id);
  if (blocked) return c.json({ error: 'No session on this date' }, 403);

  const ip = c.req.header('CF-Connecting-IP')
    || (c.req.header('X-Forwarded-For') || '').split(',')[0].trim()
    || null;

  const [, countsResult] = await db.batch([
    prepare(db, `
      INSERT INTO responses (session_id, player_id, status, ip_address, updated_at)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(session_id, player_id)
      DO UPDATE SET status = excluded.status, ip_address = excluded.ip_address, updated_at = CURRENT_TIMESTAMP
    `, session.id, player.id, status, ip),
    prepare(db, `
      SELECT
        SUM(CASE WHEN status = 'in'      THEN 1 ELSE 0 END) AS confirmed,
        SUM(CASE WHEN status = 'out'     THEN 1 ELSE 0 END) AS declined,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending
      FROM responses WHERE session_id = ?
    `, session.id),
  ]);

  return c.json({ success: true, ...countsResult.results[0] });
});

// ── GET /api/t/:slug/attendance ───────────────────────────────────────────────
// Returns per-player 'in' counts for the current season.
team.get('/t/:slug/attendance', async (c) => {
  const db = c.env.DB;
  const t = await getTeam(db, c.req.param('slug'));
  if (!t) return c.json({ error: 'Team not found' }, 404);

  const range = getCurrentSeasonRange(t, zonedNow(c.env.TIMEZONE));

  const rows = await all(db, `
    SELECT p.id, p.name,
           COUNT(CASE WHEN r.status = 'in' THEN 1 END) AS played,
           COUNT(CASE WHEN r.status IN ('in','out') THEN 1 END) AS responded,
           COUNT(s.id) AS total_sessions
    FROM players p
    LEFT JOIN responses r ON r.player_id = p.id
    LEFT JOIN sessions s ON s.id = r.session_id
                        AND s.team_id = ?
                        AND s.session_date >= ?
                        AND s.session_date <= ?
    WHERE p.team_id = ? AND p.active = 1
    GROUP BY p.id
    ORDER BY played DESC, p.name COLLATE NOCASE
  `, t.id, range.start, range.end, t.id);

  return c.json({ attendance: rows, seasonStart: range.start, seasonEnd: range.end });
});

// ── GET /api/t/:slug/vacations ────────────────────────────────────────────────
team.get('/t/:slug/vacations', async (c) => {
  const db = c.env.DB;
  const t = await getTeam(db, c.req.param('slug'));
  if (!t) return c.json({ error: 'Team not found' }, 404);

  const today = formatDate(zonedNow(c.env.TIMEZONE));
  const vacations = await all(db, `
    SELECT v.id, v.start_date, v.end_date, v.note, p.name AS player_name
    FROM vacations v
    JOIN players p ON p.global_player_id = v.global_player_id
                   AND p.team_id = ? AND p.active = 1
    WHERE v.end_date >= ?
    ORDER BY v.start_date ASC
  `, t.id, today);

  return c.json(vacations);
});

// ── POST /api/t/:slug/vacations ───────────────────────────────────────────────
team.post('/t/:slug/vacations', async (c) => {
  const db = c.env.DB;
  const { playerId, start_date, end_date, note } = await readBody(c);

  const t = await getTeam(db, c.req.param('slug'));
  if (!t) return c.json({ error: 'Team not found' }, 404);

  if (!playerId || !start_date || !end_date) {
    return c.json({ error: 'playerId, start_date, and end_date are required' }, 400);
  }
  if (start_date > end_date) {
    return c.json({ error: 'start_date must be before end_date' }, 400);
  }

  const player = await first(db,
    'SELECT id, global_player_id FROM players WHERE id = ? AND team_id = ? AND active = 1',
    playerId, t.id);
  if (!player) return c.json({ error: 'Player not found' }, 404);
  if (!player.global_player_id) return c.json({ error: 'Player account not linked' }, 400);

  const meta = await run(db,
    'INSERT INTO vacations (global_player_id, start_date, end_date, note) VALUES (?, ?, ?, ?)',
    player.global_player_id, start_date, end_date, note || null);

  // Auto-mark pending responses as 'out' across ALL teams for this player
  await run(db, `
    UPDATE responses SET status = 'out', updated_at = CURRENT_TIMESTAMP
    WHERE player_id IN (
      SELECT id FROM players WHERE global_player_id = ? AND active = 1
    )
    AND status = 'pending'
    AND session_id IN (
      SELECT id FROM sessions WHERE session_date >= ? AND session_date <= ?
    )
  `, player.global_player_id, start_date, end_date);

  return c.json(await first(db,
    'SELECT id, global_player_id, start_date, end_date, note, created_at FROM vacations WHERE id = ?',
    meta.last_row_id));
});

// ── DELETE /api/t/:slug/vacations/:id ────────────────────────────────────────
team.delete('/t/:slug/vacations/:id', async (c) => {
  const db = c.env.DB;
  const t = await getTeam(db, c.req.param('slug'));
  if (!t) return c.json({ error: 'Team not found' }, 404);

  // Verify the vacation is visible to a player on this team
  const vacation = await first(db, `
    SELECT v.id FROM vacations v
    JOIN players p ON p.global_player_id = v.global_player_id
    WHERE v.id = ? AND p.team_id = ?
  `, c.req.param('id'), t.id);
  if (!vacation) return c.json({ error: 'Vacation not found' }, 404);

  await run(db, 'DELETE FROM vacations WHERE id = ?', vacation.id);
  return c.json({ success: true });
});

// ── GET /api/t/:slug/messages ─────────────────────────────────────────────────
team.get('/t/:slug/messages', async (c) => {
  const db = c.env.DB;
  const t = await getTeam(db, c.req.param('slug'));
  if (!t) return c.json({ error: 'Team not found' }, 404);

  const sessionId = c.req.query('sessionId');
  if (!sessionId) return c.json({ error: 'sessionId is required' }, 400);

  const session = await first(db, 'SELECT id FROM sessions WHERE id = ? AND team_id = ?', sessionId, t.id);
  if (!session) return c.json({ error: 'Session not found' }, 404);

  return c.json(await all(db,
    'SELECT id, name, content, created_at FROM messages WHERE session_id = ? ORDER BY created_at DESC',
    session.id));
});

// ── POST /api/t/:slug/messages ────────────────────────────────────────────────
team.post('/t/:slug/messages', async (c) => {
  const db = c.env.DB;
  const { sessionId, name, content } = await readBody(c);

  const t = await getTeam(db, c.req.param('slug'));
  if (!t) return c.json({ error: 'Team not found' }, 404);

  if (!sessionId || !name || !content) {
    return c.json({ error: 'sessionId, name, and content are required' }, 400);
  }
  if (typeof name !== 'string' || name.trim().length === 0) return c.json({ error: 'Name cannot be empty' }, 400);
  if (typeof content !== 'string' || content.trim().length === 0) return c.json({ error: 'Message cannot be empty' }, 400);
  if (content.length > 500) return c.json({ error: 'Message too long (max 500 characters)' }, 400);

  const session = await first(db, 'SELECT id FROM sessions WHERE id = ? AND team_id = ?', sessionId, t.id);
  if (!session) return c.json({ error: 'Session not found' }, 404);

  const meta = await run(db,
    'INSERT INTO messages (session_id, name, content) VALUES (?, ?, ?)',
    session.id, name.trim(), content.trim());

  return c.json(await first(db,
    'SELECT id, name, content, created_at FROM messages WHERE id = ?', meta.last_row_id));
});

export default team;
