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
   firebase use YOUR_PROJECT_ID        # or edit .firebaserc
   npm --prefix functions install
   ```
4. Create the bot with @BotFather on Telegram (`/newbot`), then store the secrets:
   ```
   firebase functions:secrets:set TELEGRAM_BOT_TOKEN   # paste the bot token
   firebase functions:secrets:set APP_PASSWORD         # a password you both know
   ```
5. Optional: set your timezone in `functions/.env` (default `Africa/Porto-Novo`).
6. Deploy:
   ```
   firebase deploy
   ```
   If the CLI asks about cleaning up container images, answer yes (keep 1 day).
7. Open `https://YOUR_PROJECT_ID.web.app`, log in, click the gear:
   - press **Activate Telegram bot** once;
   - send each person their Telegram link; opening it and pressing Start
     connects their chat.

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
   - `TELEGRAM_BOT_TOKEN`: the token from @BotFather
   - `APP_PASSWORD`: the password you both use
4. Push to `main` (or run the workflow from the Actions tab). The workflow
   stores the two app secrets in Firebase and deploys everything.
5. Then do step 7 of "Deploy": open the site, press **Activate Telegram bot**.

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
