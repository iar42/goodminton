import { Hono } from 'hono';
import teamRoutes from './routes/team.js';
import adminRoutes from './routes/admin.js';
import { checkAndSendReminders } from './services/scheduler.js';

const app = new Hono();

/** Serves a file from the static assets (public/) bundle. */
const serveAsset = (c, path) => c.env.ASSETS.fetch(new URL(path, c.req.url));

// API routes
app.route('/api', teamRoutes);
app.route('/admin', adminRoutes);

// Front page
app.get('/', (c) => serveAsset(c, '/index.html'));

// Team player page: /t/:slug
app.get('/t/:slug', (c) => serveAsset(c, '/team.html'));

// Admin UI: /admin and any sub-path
app.get('/admin', (c) => serveAsset(c, '/admin.html'));
app.get('/admin/*', (c) => serveAsset(c, '/admin.html'));

// Anything else: static assets (404 if missing)
app.notFound((c) => c.env.ASSETS.fetch(c.req.raw));

app.onError((err, c) => {
  console.error('[error]', err);
  return c.json({ error: err.message || 'Internal Server Error' }, 500);
});

export default {
  fetch: app.fetch,

  // Cron Trigger (replaces node-cron): fires reminders every 30 minutes
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      checkAndSendReminders(env).catch(err => console.error('[scheduler] Error:', err.message)),
    );
  },
};
