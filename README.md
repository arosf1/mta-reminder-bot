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

## Notes

- Reminders are checked every minute by Cloud Scheduler (1 job, within the 3 free).
- Change the schedule any time from the page; nothing to redeploy.
- Run the tests with `npm --prefix functions test`.
