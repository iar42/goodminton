/**
 * Stateless admin sessions: replaces express-session (whose in-memory store
 * does not exist on Workers) with an HMAC-signed cookie.
 *
 * Cookie value: "<expiry-ms>.<base64url HMAC-SHA256(SESSION_SECRET, 'admin:<expiry-ms>')>"
 */
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';

const COOKIE_NAME = 'goodminton_admin';
const MAX_AGE_SECONDS = 24 * 60 * 60; // 24 hours, as before

const enc = new TextEncoder();

function b64url(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(s + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
}

function hmacKey(secret) {
  return crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'],
  );
}

/** Constant-time string comparison. */
export function safeEqual(a, b) {
  const ab = enc.encode(String(a));
  const bb = enc.encode(String(b));
  if (ab.byteLength !== bb.byteLength) return false;
  return crypto.subtle.timingSafeEqual(ab, bb);
}

export async function createSession(c) {
  const exp = String(Date.now() + MAX_AGE_SECONDS * 1000);
  const key = await hmacKey(c.env.SESSION_SECRET);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`admin:${exp}`));
  setCookie(c, COOKIE_NAME, `${exp}.${b64url(sig)}`, {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure: new URL(c.req.url).protocol === 'https:',
    maxAge: MAX_AGE_SECONDS,
  });
}

export function destroySession(c) {
  deleteCookie(c, COOKIE_NAME, { path: '/' });
}

export async function isAuthenticated(c) {
  const secret = c.env.SESSION_SECRET;
  const value = getCookie(c, COOKIE_NAME);
  if (!secret || !value) return false;

  const [exp, sig] = value.split('.');
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;

  try {
    const key = await hmacKey(secret);
    return await crypto.subtle.verify('HMAC', key, fromB64url(sig), enc.encode(`admin:${exp}`));
  } catch {
    return false;
  }
}

/** Hono middleware equivalent of the old requireAuth. */
export async function requireAuth(c, next) {
  if (await isAuthenticated(c)) return next();
  return c.json({ error: 'Unauthorized' }, 401);
}
