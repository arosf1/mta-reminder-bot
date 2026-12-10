# Shared calendar + Telegram reminders (Firebase)

Calendar page on Firebase Hosting, data in Firestore, Cloud Functions for the
API, the Telegram bot and a once-a-minute reminder check.

## Deploy

1. Create a project at https://console.firebase.google.com.
   - Upgrade it to the **Blaze** plan (needed for Cloud Functions). Usage for
     two people stays inside the free quotas. Add a budget alert (for example
     1 EUR) in Google Cloud Billing as a safety net.
   - Build > Firestore Database > Create database (production mode, an EU
     location such as `eur3` or `europe-west1`).
2. Install the tools and sign in:
   ```
   npm install -g firebase-tools
   firebase login
   ```
3. In this folder, point to your project and install dependencies:
   ```
   firebase use beninex-50b5d          # already set in .firebaserc
   npm --prefix functions install
   ```
4. Nothing secret is needed to deploy: the calendar has no login (anyone with
   the address can edit it, so keep the address to yourself).
5. Optional: set your timezone in `functions/.env` (default `Africa/Porto-Novo`).
6. Deploy:
   ```
   firebase deploy
   ```
   If the CLI asks about cleaning up container images, answer yes (keep 1 day).
7. Open https://tolani-reminder.web.app (the Hosting site named in
   `firebase.json`). The calendar works right
   away. Telegram is optional and can be added any time:
   - create a bot with @BotFather on Telegram (`/newbot`) and copy its token;
   - click the gear, paste the token under "Telegram bot" and press
     **Save and activate** (the token is kept server-side in Firestore, which
     browsers cannot read, and is never sent back to the page);
   - send each person their Telegram link; opening it and pressing Start
     connects their chat. Reminders start from then on.

Until a bot is added, no reminders are sent and nothing else is affected.

## Automatic deploys from GitHub (optional)

`.github/workflows/deploy.yml` runs the tests and deploys to Firebase on every
push to `main`. One-time setup:

1. Do steps 1 of "Deploy" above (project, Blaze, Firestore).
2. In Google Cloud Console > IAM > Service Accounts, create a service account
   for deploys and grant it these roles: Firebase Admin, Cloud Functions Admin,
   Cloud Scheduler Admin, Secret Manager Admin, Service Account User, Artifact
   Registry Administrator. Create a JSON key for it.
   (If a run fails on permissions, its log names the missing role.)
3. In the GitHub repo > Settings > Secrets and variables > Actions, add
   repository secrets:
   - `FIREBASE_SERVICE_ACCOUNT`: the full contents of the JSON key
   - `FIREBASE_PROJECT_ID`: your Firebase project id
4. Push to `main` (or run the workflow from the Actions tab). The workflow
   deploys everything.
5. Then do step 7 of "Deploy": open the site. Add the Telegram bot
   later from the settings, when you are ready.

**Shortcut with the Firebase CLI instead of a service account:** on your
computer run `firebase login:ci`, sign in, and copy the token it prints. Add it
as the repository secret `FIREBASE_TOKEN` (instead of
`FIREBASE_SERVICE_ACCOUNT`). Google marks this method as deprecated, and the
token carries your own access, so keep it private.

Until the project id and one of those two credentials exist, the workflow only
runs the tests.

## Notes

- Reminders are checked every minute by Cloud Scheduler (1 job, within the 3 free).
- Change the schedule any time from the page; nothing to redeploy.
- Run the tests with `npm --prefix functions test`.

## Dashboard and score

`/dashboard.html` shows the performance score, completion, on-time rate, streak, a daily chart and a per-habit table.
Reminders are ticked off in Telegram (✅ Done), in the calendar (the circle next to today's reminders) or on the dashboard.
Points per reminder: within 15 min 100, 15-60 min 85, 1-3 h 60, later the same day 40, not done 0 (a back-dated tick counts 40).
The score is the average over every reminder that was due (today included, for reminders whose time has passed). Done-records are kept for 400 days.
