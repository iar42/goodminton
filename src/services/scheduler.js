import { all, first, run } from '../lib/db.js';
import { getNextSessionDate, isInSeason, formatDate, zonedNow } from '../lib/dates.js';
import { sendReminderEmail } from './email.js';
import { sendReminderSMS } from './sms.js';

/**
 * Checks every team to see if a reminder should be sent right now.
 * Invoked by the Cron Trigger (every 30 minutes, see wrangler.jsonc).
 *
 * Each team has separate reminder windows for email and SMS
 * (reminder_hours_email / reminder_hours_sms). A channel fires when the
 * hours-until-game falls in its [hours, hours-0.5) window.
 *
 * Teams are skipped when the session date is a no-play date (global or
 * team-specific), even if the session row was created before the date was added.
 *
 * Players are skipped if:
 *  - They already received a reminder on that channel (email_sent / sms_sent)
 *  - They already responded In or Out for this session
 *  - Their reminder_pref excludes the channel ('none', 'email', 'sms', 'both')
 */
export async function checkAndSendReminders(env) {
  const db = env.DB;
  const teams = await all(db, 'SELECT * FROM teams');
  const now = zonedNow(env.TIMEZONE);

  for (const team of teams) {
    const sessionDate = getNextSessionDate(team.day_of_week, team.play_time, now);
    if (!isInSeason(sessionDate, team.season_start, team.season_end)) continue;

    const [hh, mm] = team.play_time.split(':').map(Number);
    const gameTime = new Date(sessionDate);
    gameTime.setUTCHours(hh, mm, 0, 0);

    const hoursUntilGame = (gameTime - now) / (1000 * 60 * 60);

    const emailInWindow = team.reminder_hours_email > 0 &&
      hoursUntilGame <= team.reminder_hours_email &&
      hoursUntilGame >  team.reminder_hours_email - 0.5;

    const smsInWindow = team.reminder_hours_sms > 0 &&
      hoursUntilGame <= team.reminder_hours_sms &&
      hoursUntilGame >  team.reminder_hours_sms - 0.5;

    if (!emailInWindow && !smsInWindow) continue;

    const dateStr = formatDate(sessionDate);

    const noPlay = await first(db,
      'SELECT 1 FROM no_play_dates WHERE date = ? AND (team_id IS NULL OR team_id = ?)',
      dateStr, team.id);
    if (noPlay) continue;
    const session = await first(db,
      'SELECT * FROM sessions WHERE team_id = ? AND session_date = ?', team.id, dateStr);
    if (!session) continue;

    const players = await all(db, `
      SELECT p.*,
             COALESCE(gp.reminder_pref, 'both') AS reminder_pref,
             COALESCE(rs.email_sent, 0)          AS email_sent,
             COALESCE(rs.sms_sent,   0)          AS sms_sent
      FROM players p
      LEFT JOIN global_players gp ON gp.id = p.global_player_id
      LEFT JOIN reminders_sent rs ON rs.session_id = ? AND rs.player_id = p.id
      WHERE p.team_id = ? AND p.active = 1 AND p.role = 'regular'
        AND NOT EXISTS (
          SELECT 1 FROM responses r
          WHERE r.session_id = ? AND r.player_id = p.id AND r.status != 'pending'
        )
    `, session.id, team.id, session.id);

    for (const player of players) {
      const pref = player.reminder_pref || 'both';
      const sendEmail = emailInWindow && !player.email_sent &&
        (pref === 'email' || pref === 'both') && player.email;
      const sendSms = smsInWindow && !player.sms_sent &&
        (pref === 'sms' || pref === 'both') && player.phone;

      if (!sendEmail && !sendSms) continue;

      const args = {
        playerName:  player.name,
        teamName:    team.name,
        sessionDate: session.session_date,
        playTime:    team.play_time,
        location:    team.location,
        teamSlug:    team.slug,
      };

      // Only record channels that actually went out, so a failed send can be
      // retried by the next cron run while still inside the reminder window.
      const emailOk = sendEmail ? (await sendReminderEmail(env, { ...args, to: player.email })).sent : false;
      const smsOk   = sendSms   ? (await sendReminderSMS(env, { ...args, to: player.phone })).sent : false;
      if (!emailOk && !smsOk) continue;

      await run(db, `
        INSERT INTO reminders_sent (session_id, player_id, email_sent, sms_sent)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(session_id, player_id)
        DO UPDATE SET email_sent = email_sent OR excluded.email_sent,
                      sms_sent   = sms_sent   OR excluded.sms_sent
      `, session.id, player.id, emailOk ? 1 : 0, smsOk ? 1 : 0);
    }
  }
}
