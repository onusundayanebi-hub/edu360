# EduPro: website, API and database for Render

One Node service serves both the website and the API. Data is kept in PostgreSQL.

## Deploy
1. Put the **contents** of this folder in a private GitHub repository (`render.yaml` at the top level).
2. In Render: **New > Blueprint**, pick the repository. It creates `edupro-db` and `edupro`. The file selects paid plans; check the price Render shows before confirming.
3. Fill in the variables it asks for:

| Name | Value |
|---|---|
| `ADMIN_EMAIL` | your own email (becomes the Super Admin) |
| `ADMIN_PASSWORD` | a new password of 12 or more characters |
| `PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY` | start with the **test** keys |
| `RESEND_API_KEY`, `MAIL_FROM` | from resend.com with a verified sender; leave blank to start |
| `APP_URL` | blank, unless you add your own domain (`https://your-domain`) |

4. In the Paystack dashboard set the webhook URL to `https://<your-service>.onrender.com/api/webhooks/paystack`.

Without `RESEND_API_KEY` and `MAIL_FROM`, **no email is sent**. Each message, including verification and invitation links, is printed in the service's *Logs* in Render. Set up email before real users register.

## Before real students or money
- Make one test payment for a subscription and one for school fees with Paystack test keys.
- Write your Privacy Policy and Terms (the pages are placeholders) and change the contact email and phone on the home page.
- Set up email: password reset needs it. Without a provider the reset link only appears in Render's logs, where anyone with access to the logs can use it.

## How it works, and its limits
- `logic.js` runs the same business rules as the demo (from `public/index.html` and `public/phase9.js`) on the server. Edit those files to change behaviour; keep the comment markers.
- All records are stored in **one database row**, and requests are handled one at a time. That keeps data consistent and suits a pilot with a few schools. It will slow down as data grows; move to separate tables before scaling up.
- A copy of the data is kept daily for 14 days (`app_state_backup`). It lives in the same database, so also use Render's database backups. Uploaded files are in the `files` table.
- "Forgot password?" on the sign-in page emails a single-use link that lasts 30 minutes; saving a new password signs out other sessions.
- Passwords are stored as salted scrypt hashes. Sessions end after 12 hours.
- School access by the platform owner is read-only, starts at once, lasts up to 4 hours, and the school owner is told and can end it.
- This is a new backend. It does not use your earlier NestJS files or SQL scripts, and it cannot read a database created by them.

## Run locally
`npm install`, then `DATABASE_URL=postgres://... APP_SECRET=anything ADMIN_EMAIL=you@x.com ADMIN_PASSWORD=... npm start`
