import { formatSessionDate } from '../lib/dates.js';

/**
 * Sends a game reminder SMS via the Twilio REST API (the twilio Node SDK
 * does not run on Workers). Silently skips if Twilio is not configured.
 */
export async function sendReminderSMS(env, { to, teamName, sessionDate, playTime, teamSlug, isTest = false }) {
  const sid = env.TWILIO_ACCOUNT_SID;
  const token = env.TWILIO_AUTH_TOKEN;
  const from = env.TWILIO_FROM_NUMBER;
  if (!sid || !token || !from || !to) return;

  const dateLabel = formatSessionDate(sessionDate);
  const teamUrl = `${env.APP_URL || 'http://localhost:8787'}/t/${teamSlug}`;
  const testPrefix = isTest ? '[TEST] ' : '';

  try {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${btoa(`${sid}:${token}`)}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        From: from,
        To: to,
        Body: `${testPrefix}🏸 ${teamName} plays ${dateLabel} at ${playTime}. Mark attendance: ${teamUrl}`,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    console.log(`[sms] Reminder sent to ${to} for ${teamName} on ${sessionDate}`);
  } catch (err) {
    console.error(`[sms] Failed to send to ${to}:`, err.message);
  }
}
