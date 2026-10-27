# Project Tracker

A lightweight, ADO-style tracker for planning projects and sharing them with other people. It forecasts completion dates from effort estimates against each person's real availability: working pattern, bank holidays, leave and part-day absences.

## Setup

```bash
npm install
cp .env.example .env      # then set DATABASE_URL to your Postgres connection string
npm run dev               # http://localhost:5173 (API + app with hot reload)
```

Tables are created automatically when the server starts. Accounts are username and password; there's no SSO.

**Production:** `npm run build`, then `npm start`. Express serves the API and the built app on `PORT` (default 3000). Put it behind HTTPS (Azure App Service, Render, Fly, a VM with nginx, etc.). The session cookie is marked `Secure` automatically when the request arrives over HTTPS.

### Cloud Run via Cloud Build trigger (europe-west2)

Every push to `main` runs [cloudbuild.yaml](cloudbuild.yaml). It builds the [Dockerfile](Dockerfile), pushes the image to Artifact Registry (`tracker` repo) and deploys the `ptsg-project-tracker` Cloud Run service.

**One-time setup:**

1. **Connect the GitHub repo.** In the console go to Cloud Build → Repositories → **2nd gen**, region **europe-west2**. Choose *Create host connection* → GitHub, then *Link repository*. Note the connection name.
2. **Run the setup script** (needs `.env` with `DATABASE_URL` locally):
   ```bash
   gcloud auth login && gcloud config set project ptsg-dexter-asis-sandbox
   CONNECTION=<connection-name> CLOUDSQL_INSTANCE=<project>:europe-west2:<instance> bash scripts/setup-cloudbuild.sh
   ```
   It's safe to re-run. It creates:
   - the `tracker-runtime` (Cloud Run) and `tracker-deployer` (trigger) service accounts, with only the roles they need
   - the Artifact Registry repo
   - the `tracker-database-url` secret, read from `.env` and never printed
   - the push-to-`main` trigger
3. **Deploy:** push to `main`, or run `gcloud builds triggers run ptsg-project-tracker-main --region europe-west2 --branch main`.

With `CLOUDSQL_INSTANCE`, the secret uses the Cloud SQL connector socket, so traffic is encrypted and no IP allow-list is needed. Without it, `DATABASE_URL` is used as-is, and the database must accept connections from Cloud Run. Update the secret with `UPDATE_SECRET=1 bash scripts/setup-cloudbuild.sh`. Trigger substitutions (`_ALLOW_SIGNUP`, `_CLOUDSQL_INSTANCE`, …) can be edited in the console.

| Env var | |
|---|---|
| `DATABASE_URL` | **Required.** Postgres connection string. Add `?sslmode=require` for most hosted databases. |
| `DATABASE_SSL` | Optional: `require` or `no-verify` (for self-signed certificates) if you can't set `sslmode` in the URL. |
| `PORT` | Optional (dev 5173, production 3000). |
| `ALLOW_SIGNUP` | Default `true`. Set it to `false` once everyone who needs an account has one. |
| `SESSION_DAYS` | Default 30. |

## Sharing

Open a project → **Edit** → **People**, enter someone's username and choose **Can edit** or **Can view**. The other person needs an account first; your username is shown under the avatar menu.

| Role | Can |
|---|---|
| Owner | Everything, including sharing, roles and deleting the project |
| Editor | Add, edit, move and delete items; edit project details and baseline |
| Viewer | See everything; change nothing |

Items can be **assigned** to any project member. Each person's own calendar (hours per day, working days, holidays, leave) drives their part of the forecast. If a collaborator also has work in projects you can't see, that work is counted as anonymous load (no titles), so your forecast isn't over-optimistic.

Changes from collaborators appear within about 30 seconds, and immediately when you switch back to the tab.

## Views

| View | |
|---|---|
| **Dashboard** | Covers: <ul><li>Forecast completion, with the change since last week and a contingency-buffered date</li><li>Progress, remaining effort, throughput, blockers and scope change</li><li>Auto-generated **insights** (risks, slippage, stale work, unestimated items, leave impact)</li><li>**Next up**, **burn-down** (actual vs forecast), weekly **throughput**, **forecast drift** against target</li><li>Per-project pace (hours/day needed vs planned), the item that sets the finish date, and team workload</li></ul> |
| **Board** | Kanban with Trello-style drag and drop. On a phone, press and hold a card to drag it. |
| **List** | Grouped table in queue order; ↑ ↓ re-prioritises. |
| **Timeline** | Gantt chart of forecast bars, with weekends, holidays, leave, target and baseline shown. |
| **Availability** | Your hours per day, working days, scheduling mode, contingency %, leave and holidays, and a capacity heatmap. |

## How the forecast works

Starting today, the engine walks forward one day at a time, for each person:

1. **Capacity:** hours per day on a working day; 0 on weekends and holidays; minus absence hours.
2. **Spending it:** capacity goes on the **remaining effort** of that person's open items, which is `(days × hours/day + hours) × (1 − progress%)`.
   - **Single queue:** one item at a time, in rank order.
   - **Parallel by allocation:** the day is split across projects by that person's allocation %. Unused share flows to their other projects.
3. **What waits:** items wait for their **dependencies** and their project's **start date**. On-hold projects aren't scheduled.
4. **The result:** an item finishes on the day its remaining effort reaches 0. A project's forecast is its latest finish.

The **buffered** forecast reruns the same plan with the contingency % (default 20%) added to remaining effort.

**Variance** is counted in working days on the project owner's calendar. **Set baseline** saves the forecast at that moment; items created afterwards default to *Added* scope.

A snapshot of each project's forecast is saved once a day. Those snapshots power the burn-down "actual" line, week-over-week deltas and forecast drift.

## Phone / PWA

The app is an installable PWA. Once it's hosted over HTTPS, open it on your phone:

- **iPhone (Safari):** Share → *Add to Home Screen*.
- **Android (Chrome):** ⋮ → *Install app*.

Data syncs through the server. If the connection drops, the last synced copy stays viewable (read-only).

## Importing

- **Excel:** save the sheet as CSV, then **⋯ → Import items from CSV**. Headers are matched loosely: `Project, Title/Task/Item, Type, Status, Priority, Est Days, Est Hours, Progress/% Complete, Scope, Blocker, Description/Notes`.
- **Backups:** **⋯ → Export/Import backup (JSON)**. An import always creates new copies, so it never overwrites existing data.
- **Data from the browser-only version:** **⋯ → Import data saved in this browser** appears when old data is found.

## Code map

- `server/`: Express API
  - `db.ts`: pool and schema
  - `auth.ts`: bcrypt, sessions, CSRF, rate limiting
  - `api.ts`: routes and permissions
- `src/forecast.ts`: multi-person scheduling engine (pure functions)
- `src/insights.ts`: dashboard insight rules
- `src/store.tsx`: workspace state, optimistic sync, polling and the offline cache
- `src/charts.tsx`: line and column charts (SVG)
- `src/views/*`: Dashboard, Board (dnd-kit), List, Timeline, Availability
- `src/editors.tsx`: item, project/sharing and account dialogs
