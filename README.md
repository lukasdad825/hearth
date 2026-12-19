# Hearth — Classroom & Filter

A self-hosted web filter and classroom tool for school Chromebooks.

- **Server** (`server/`): Node + Express + WebSockets. Stores data in Postgres (`DATABASE_URL`) or, for local testing, JSON files in `server/data/`.
- **Dashboard**: for teachers and admins, served by the server at `/`.
- **Extension** (`extension/`): a Manifest V3 Chrome extension that is force-installed on student Chromebooks.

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

Admins also manage staff accounts, students (CSV import), and filter policies (12 categories, block and allow lists, and SafeSearch for Google, Bing and DuckDuckGo plus YouTube Restricted Mode). Proxy/VPN, Gambling and Adult are always blocked.

Hearth does **not** take attendance. It only shows whether a Chromebook is online.

## Deploy on Render

1. Push this repo to GitHub.
2. In Render, choose **New → Blueprint** and pick the repo. `render.yaml` creates the web service and a Postgres database.
3. Set `STUDENT_EMAIL_DOMAIN` (for example `students.yourschool.org`) so only school accounts can enroll.
4. Open the service URL. The first visit asks you to create the admin account.

Use a paid plan for the web service. Free services sleep when idle, which disconnects every Chromebook.

## Package the extension

On a computer with Google Chrome, run this from the repo root after the server is live:

```
node scripts/pack-extension.mjs https://YOUR-HEARTH-URL
```

This writes `server/public/ext/hearth.crx` and `extension.json`, and creates `hearth-extension-key.pem`. **Keep the .pem private and back it up.** Every future update must be signed with it, or Chromebooks will treat the update as a different extension. Commit the `.crx` and `.json` (the `.pem` is gitignored), then redeploy.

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
