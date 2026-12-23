# DEPLOY.md — Render deployment (human step, not done by the agent)

## Steps

1. Create a **public GitHub repo** (created after 21 Dec 2026) and push this
   directory to it. Verify: repo is public, contains `README.md` and
   `ARCHITECTURE.md`, no `.env` file and no secrets in history
   (`git log --all -p | grep -i -E 'JWT_SECRET|whsec|password' ` should show
   nothing except the documented test webhook secret and seed passwords,
   which are dev-only test logins).
2. On [Render](https://dashboard.render.com) → **New → Web Service** →
   **Build and deploy from a Git repository** → select the repo.
   (A `render.yaml` blueprint is included; using it is equivalent.)
3. Settings:
   - **Environment:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `node src/server.js`
   - **Plan:** Free
4. Environment variables (Render → Environment):
   - `EVAL_ENABLED` = `true`
   - `WEBHOOK_SECRET` = `whsec_aiopen_r2_test`
   - `JWT_SECRET` = generate a random value (Render "Generate" button)
   - `NODE_ENV` = `production`
   - `REDIS_URL` = leave unset (in-memory mode)
5. Deploy, then verify in an incognito window:
   - `GET https://<your-app>.onrender.com/health` → `{"ok":true}`
   - `GET https://<your-app>.onrender.com/docs` → Swagger UI loads
   - Run the smoke flow in the README against the live URL (eval actors →
     order → webhook → ACCEPTED → READY → offer → accept → DELIVERED).
6. Keep the service up until **31 Jan 2027** (brief requirement). Render
   free instances sleep after inactivity; the first request after sleep takes
   ~30–60 s to wake — that is normal and the tests should tolerate it. If
   wake latency is a problem, upgrade to the paid instance (no sleep).

## Notes

- Do **not** set `EVAL_ENABLED=false` on the graded deployment — the
  automated tests need `/api/eval/actors`.
- Do **not** change `WEBHOOK_SECRET` from `whsec_aiopen_r2_test` — the tests
  sign webhooks with that secret.
- The seeded test logins (`admin@tomato.local` etc.) are dev conveniences;
  they are harmless on the graded deployment but rotate/remove them before
  any real use.
