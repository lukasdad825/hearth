# Hearth — Classroom & Filter

A free, self-hosted web filter and classroom tool for school Chromebooks and iPads.

- **Server** (`server/`): Node + Express + WebSockets. Stores data in Postgres (`DATABASE_URL`) or, for local testing, JSON files in `server/data/`.
- **Dashboard**: for teachers and admins, served by the server at `/`.
- **Extension** (`extension/`): a Manifest V3 Chrome extension that is force-installed on student Chromebooks.
- **iPad filter**: a built-in DNS-over-HTTPS filter. Each iPad installs a free configuration profile that sends its lookups to Hearth.

## What it does

| Teachers | Students |
|---|---|
| See every student’s open tabs and a live picture of their screen (at any time) | See a “Managed by Hearth” badge and a sign-in notice |
| Lock one screen or the whole class with a message | Get a locked screen that returns to their page when unlocked |
| Push a website to the class or one student | Get the pushed site as a new tab |
| Close one tab or all tabs | — |
| Class focus: only the class’s focus sites open | Other sites show a “Class focus” block page |
| **Turn Hearth off** for a class for 30 min, 1 hour, or until switched back on | Nothing is blocked while it’s off |
| Approve or deny unblock requests | Click “Ask my teacher” on a blocked page |
| Review today’s browsing timeline and each student’s last 7 days | — |

**Hearth on/off:** a teacher can switch Hearth off for a class for 30 minutes, 1 hour, or until switched back on. While it’s off, nothing is blocked, and screens, tabs and browsing are **not visible or recorded** for those students. Hall passes keep working.

**Hall passes:** students ask for a pass from the Chromebook toolbar icon or the iPad’s Hall Pass home-screen icon. Teachers approve or deny it, or issue a pass directly. Each pass has a timer (shown as overdue when time runs out), and teachers can add 5 minutes or end it. Admins set the destinations and their time limits, how many students can be out per class at once, a daily limit per student, and whether passes need approval. Passes show on the classroom page, the timeline, each student’s page and in Reports.

**Customizable classroom page:** choose which cards appear (Class at a glance, Live screens, Hall passes, Unblock requests, Recent blocks, Top sites today, Today’s browsing). You can reorder them, make any card full width, set the screen tile size and sort order, hide offline students, and pick which class opens first. The layout is saved per teacher. **Big view** shows every screen at a large size.

**More views:** each student has a full page with their live screen and tabs (with an Open button for each tab), searchable browsing history (today, 7 or 30 days, blocked only), hall pass history and devices. **Reports** cover a class or the whole school over today, 7, 30 or 90 days: top sites, categories, most-blocked sites, a student table, and hall pass statistics.

**Filter controls for each policy:**
- Blocked categories, plus a separate after-hours set with start and end times and weekends, in the school’s time zone
- Block and allow lists that accept paths, e.g. `youtube.com/shorts` or `reddit.com/r/learnmath`
- Blocked keywords in web addresses and searches
- Allow-only mode: only allowed categories’ known sites and the Always allow list
- SafeSearch, and YouTube restriction (off, moderate or strict)
- Block risky downloads (.exe, .apk, .dmg, .msi, scripts, torrents and similar)
- “Check a site” to see exactly why an address is blocked or allowed
- A custom message on the block page (Setup & devices)

Keywords, paths and download blocking work on Chromebooks only. Everything else also works on iPads.

Admins also manage staff accounts, students (CSV import), and filter policies (12 categories, block and allow lists, and SafeSearch for Google, Bing and DuckDuckGo plus YouTube Restricted Mode). Proxy/VPN, Gambling and Adult are always blocked.

Hearth does **not** take attendance. It only shows whether a Chromebook is online.

## iPads

iPads can’t run Chrome extensions, so Hearth filters them at the DNS level.

1. In the dashboard, open a student and choose **Set up an iPad**.
2. Open the link on the iPad in Safari, download the profile, and install it in Settings.
3. Under **Settings → General → VPN & Device Management → DNS**, make sure **Hearth** is selected.

| Works on iPad | Not possible over DNS (use Apple’s free **Classroom** app) |
|---|---|
| Category filter, block and allow lists | Screen pictures |
| SafeSearch (Google, Bing, DuckDuckGo) and YouTube Restricted Mode | Tab lists, closing tabs |
| Class focus, the Hearth on/off switch | Pushing a website |
| **Pause** (blocks all browsing except Apple services) | Locking the screen |
| Sites-visited history and online status | |

Notes:
- Filtering is by domain. A blocked site simply won’t load; there is no block page or “Ask my teacher” button on iPad.
- During Class focus, add any extra domains a focus site needs (for example its CDN) to the class’s focus list.
- On unmanaged iPads the student can remove the profile, and that iPad then shows as offline. With an MDM, push the same profile to supervised iPads so it can’t be removed.
- Apple Classroom’s unmanaged nearby classes need no MDM. Students join with a 4-digit code in Settings → Classroom.

## Deploy for free (Render + Neon)

Everything here runs on free tiers:

1. **Database:** create a free project at neon.tech and copy its connection string. (Render’s free Postgres is deleted after 30 days, so it isn’t used.)
2. **Code:** push this repo to GitHub.
3. **Server:** in Render, choose **New → Blueprint** and pick the repo. `render.yaml` creates a free web service. Paste the Neon connection string as `DATABASE_URL`, and set `STUDENT_EMAIL_DOMAIN` (for example `students.yourschool.org`).
4. Open the service URL. The first visit asks you to create the admin account.

What the free tier means in practice:
- The server sleeps after 15 minutes with no traffic and takes about a minute to wake. Connected Chromebooks and iPads keep it awake during the school day; it sleeps overnight, which also saves free hours (750 per month, enough for one service).
- Neon’s free plan gives 1 GB of storage. Keep the history setting (Setup & devices) at 30 days or less.
- Screen pictures are the biggest bandwidth cost. They are small (420 px), sent only when the screen changes, only to a teacher who has that class open, and paused when the dashboard tab is hidden. Watch outbound bandwidth on Render’s billing page. With no card on file, Render suspends free services rather than charging you.

### Free alternative with no limits: host it yourself

Hearth runs on any computer with Node 20, for example a spare school desktop. Run `cd server && npm install && npm start`. Data is kept in `server/data/` (no database needed). To give it a public https address for free, use a Cloudflare Tunnel.

## Package the extension

On a computer with Google Chrome, run this from the repo root after the server is live:

```
node scripts/pack-extension.mjs https://YOUR-HEARTH-URL
```

Self-hosting the extension is free; there is no Chrome Web Store fee. This writes `server/public/ext/hearth.crx` and `extension.json`, and creates `hearth-extension-key.pem`. **Keep the .pem private and back it up.** Every future update must be signed with it, or Chromebooks will treat the update as a different extension. Commit the `.crx` and `.json` (the `.pem` is gitignored), then redeploy.

## Install on Chromebooks (Google Admin)

The dashboard’s **Setup & devices** page shows these values filled in for your server.

1. Go to **Devices → Chrome → Apps & extensions → Users & browsers** and pick the students’ organizational unit.
2. Choose **+ → Add Chrome app or extension by ID → From a custom URL**. Enter the extension ID and `https://YOUR-HEARTH-URL/ext/update.xml`.
3. Set **Force install**.
4. In **Policy for extensions**, paste:
   ```json
   { "serverUrl": { "Value": "https://YOUR-HEARTH-URL" }, "enrollCode": { "Value": "YOUR-CODE" } }
   ```
5. Recommended: block Developer mode and `chrome://extensions` for students, and turn off Incognito and Guest mode.

Chromebooks enroll automatically with the signed-in school account. Students who aren’t on any roster get the Default policy.

## Run locally

```
cd server && npm install && npm start      # http://localhost:8080
```

To test with an unmanaged Chrome, load `extension/` unpacked. Then open the extension’s options page and enter the server URL and enrollment code. If Chrome isn’t signed in, set `devEmail` in the extension’s local storage. This test override is ignored whenever the extension is managed by policy.

## Privacy and compliance notes

- Browsing history is kept for the number of days set in **Setup & devices** (30 by default), then deleted.
- Every teacher action (lock, push, close, turning Hearth off, approving requests) is recorded in the admin log.
- Students are told, on screen, that teachers can see their tabs.
- If your district receives E-rate funding, CIPA requires filtering for minors. Check with your tech director before letting teachers turn filtering off entirely.
