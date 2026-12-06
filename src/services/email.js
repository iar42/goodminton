import { formatSessionDate } from '../lib/dates.js';

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, ch => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

/**
 * Sends a game reminder email via the Resend REST API.
 * Returns { sent: true } on success, or { sent: false, reason } if email is
 * not configured, there is no address, or Resend rejected the request.
 */
export async function sendReminderEmail(env, { to, playerName, teamName, sessionDate, playTime, location, teamSlug, isTest = false }) {
  if (!env.RESEND_API_KEY) return { sent: false, reason: 'Email is not configured (RESEND_API_KEY missing)' };
  if (!to) return { sent: false, reason: 'No email address on file' };

  const dateLabel = formatSessionDate(sessionDate);
  const teamUrl = `${env.APP_URL || 'http://localhost:8787'}/t/${teamSlug}`;
  const subjectPrefix = isTest ? '[TEST] ' : '';

  const html = `
    <!DOCTYPE html>
    <html>
    <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f0fdf4;margin:0;padding:20px;">
      <div style="max-width:480px;margin:0 auto;background:white;border-radius:16px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.1);">
        <div style="background:#16a34a;padding:24px;color:white;">
          <div style="font-size:28px;margin-bottom:4px;">🏸</div>
          <h1 style="margin:0;font-size:20px;font-weight:700;">${esc(teamName)}</h1>
          <p style="margin:4px 0 0;opacity:0.85;font-size:14px;">${isTest ? 'Test notification' : 'Game reminder'}</p>
        </div>
        <div style="padding:24px;">
          <p style="margin:0 0 8px;color:#374151;">Hi <strong>${esc(playerName)}</strong>,</p>
          <p style="margin:0 0 20px;color:#374151;">
            Your game is coming up on <strong>${esc(dateLabel)} at ${esc(playTime)}</strong>${location ? ` at <strong>${esc(location)}</strong>` : ''}.
          </p>
          <p style="margin:0 0 16px;color:#374151;">Please mark whether you can make it:</p>
          <a href="${esc(teamUrl)}"
             style="display:block;background:#16a34a;color:white;text-align:center;padding:14px 24px;border-radius:10px;text-decoration:none;font-size:16px;font-weight:600;">
            Mark My Attendance →
          </a>
        </div>
        <div style="padding:16px 24px;border-top:1px solid #f0f0f0;">
          <p style="margin:0;color:#9ca3af;font-size:12px;">
            You received this because you are a member of ${esc(teamName)}.
          </p>
        </div>
      </div>
    </body>
    </html>
  `;

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: env.EMAIL_FROM || 'Badminton <noreply@example.com>',
        to,
        subject: `${subjectPrefix}🏸 Reminder: ${teamName} plays ${dateLabel}`,
        html,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    console.log(`[email] Reminder sent to ${to} for ${teamName} on ${sessionDate}`);
    return { sent: true };
  } catch (err) {
    console.error(`[email] Failed to send to ${to}:`, err.message);
    return { sent: false, reason: `Send failed: ${err.message}` };
  }
}
