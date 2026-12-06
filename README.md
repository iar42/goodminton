# Goodminton 🏸

A lightweight weekly badminton attendance tracker. Players mark themselves **In** or **Out** for the upcoming session via a simple mobile-friendly page — no login required. Admins manage teams, players, and schedules through a password-protected panel.

## Features

### Front page (`/`)
- Team slug lookup — enter a team code to jump straight to its page

### Player-facing team page (`/t/:slug`)
- One-tap **In / Out** registration for the upcoming session
- Live count of confirmed players vs. the minimum needed
- **Game on** banner when enough players have confirmed
- **Response log** — timestamped record of who registered In or Out
- **Season attendance** — each player's play count for the current season
- **Vacation registration** — players can block out date ranges in advance; sessions within the window are automatically marked Out; a progress bar shows how far through the vacation period the player currently is
- **Messages** — players can post short notes to teammates; messages are scoped to the current session and auto-refresh with the page
- **No session notice** — when the upcoming session falls on a registered no-play date (e.g. a public holiday), the page shows a notice instead of registration buttons
- Collapsible **team description**
- Auto-refreshes every 30 seconds

### Admin panel (`/admin`)
- **Teams** — create and manage multiple teams, each with its own schedule, season dates, location, minimum player count, and per-channel reminder timing
- **Player inventory** — centralized player list; add a player once and assign them to any number of teams without re-entering their details
- **Regular vs. backup players** — backup players appear in a separate section on the team page and are excluded from email/SMS reminders; their responses still count toward the session total
- **Session history** — per-team log of past sessions with In/Out/pending counts; click any session to see a timestamped response log
- **Season attendance log** — per-player play counts for the current season
- **Vacation management** — view and delete vacation periods for any player
- **No-play dates** — register global or team-specific dates (public holidays, closures, etc.) that cancel sessions; accessible via the **🚫 Holidays** button
- **Test notifications** — send a test email/SMS to any player directly from the inventory or team player list to verify contact details
- **Database browser** — inspect the SQLite database directly in the browser: browse any table with pagination and sortable columns, view schema, and run raw SELECT queries

### Reminders
- Automatic **email** reminders via [Resend](https://resend.com) (free tier: 3,000 emails/month)
- Automatic **SMS** reminders via [Twilio](https://twilio.com)
- Email and SMS reminder timing are **configurable independently** per team (e.g. email 48 h before, SMS 2 h before; set to 0 to disable a channel)
- Each player has a **reminder preference**: `both`, `email only`, `SMS only`, or `none`
- Only **regular** players receive reminders — backup players are always skipped
- Players who have already responded In or Out are not reminded
- Each player is notified at most once per channel per session

## Tech stack

| Layer | Technology |
|---|---|
| Server | [Cloudflare Workers](https://developers.cloudflare.com/workers/) + [Hono](https://hono.dev) |
| Database | [Cloudflare D1](https://developers.cloudflare.com/d1/) (SQLite) |
| Scheduler | Workers Cron Triggers (every 30 min) |
| Email | Resend (REST API) |
| SMS | Twilio (REST API) |
| Frontend | Vanilla HTML/CSS/JS served as Workers static assets (no build step) |

## Getting started (local development)

### 1. Clone and install

```bash
git clone https://github.com/iar42/goodminton.git
cd goodminton
npm install
```

### 2. Configure local secrets

```bash
cp .dev.vars.example .dev.vars
```

Edit `.dev.vars` and set at minimum `ADMIN_PASSWORD` and `SESSION_SECRET`.
Email and SMS keys are optional — leave them blank to disable those reminder channels.

### 3. Create the local database and run

```bash
npm run db:migrate:local   # applies migrations/ to a local D1 database in .wrangler/
npm run dev
```

The app starts on [http://localhost:8787](http://localhost:8787).

- **Admin panel:** http://localhost:8787/admin
- **Team page:** http://localhost:8787/t/`<slug>` (slug is set when creating a team)
- **Trigger the reminder cron manually:** `npx wrangler dev --test-scheduled`, then open
  http://localhost:8787/cdn-cgi/handler/scheduled

## Configuration

Non-secret settings live in `vars` in `wrangler.jsonc`:

| Variable | Purpose |
|---|---|
| `TIMEZONE` | IANA timezone for session dates and reminder timing (default `Atlantic/Reykjavik`) |
| `APP_URL` | Public URL of the app, used in reminder links |
| `EMAIL_FROM` | "From" address for reminder emails (domain must be verified in Resend) |

Secrets are set with `npx wrangler secret put <NAME>` (locally: `.dev.vars`):
`ADMIN_PASSWORD`, `SESSION_SECRET`, `RESEND_API_KEY`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`.

## Project structure

```
├── wrangler.jsonc           # Worker config: D1 binding, static assets, cron, vars
├── migrations/
│   └── 0001_initial.sql     # D1 schema
├── src/
│   ├── index.js             # Worker entry: routing, static pages, cron handler
│   ├── routes/
│   │   ├── admin.js         # Admin API (teams, players, inventory, sessions, DB browser)
│   │   └── team.js          # Player-facing API (session, responses, vacations, messages)
│   ├── services/
│   │   ├── scheduler.js     # Reminder logic run by the Cron Trigger
│   │   ├── email.js         # Resend email helper
│   │   └── sms.js           # Twilio SMS helper
│   └── lib/
│       ├── auth.js          # Signed-cookie admin sessions
│       ├── dates.js         # Timezone-aware date helpers
│       ├── db.js            # D1 query helpers
│       └── body.js          # Request body parsing
└── public/
    ├── index.html           # Front page (team slug lookup)
    ├── team.html            # Player-facing SPA
    └── admin.html           # Admin SPA
```

## Deploying to Cloudflare

```bash
npx wrangler login
npx wrangler d1 create goodminton          # copy the database_id into wrangler.jsonc
npm run db:migrate:remote                  # create the schema in D1
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put SESSION_SECRET     # e.g. output of: openssl rand -hex 32
# optional: RESEND_API_KEY, TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER
npm run deploy
```

Then set `APP_URL` in `wrangler.jsonc` to the deployed URL (e.g. `https://goodminton.<subdomain>.workers.dev`) and deploy again.

Schema changes go in new numbered files under `migrations/`, applied with `npm run db:migrate:remote`.
