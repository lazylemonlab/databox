# 02 - Set up Cloudflare R2 (one time, no domain needed)

Three things, kept apart:

| thing | who uses it |
|-------|-------------|
| **bucket** `databox` | where the files live |
| **API token** | write credentials for `upload` |
| **public URL** (`https://pub-xxxx.r2.dev`) | the apps read from it |

The free tier (10 GB, no egress fees) is plenty: a full release is ~13 MB.

## 1. Create the bucket

R2 Object Storage → **Create bucket** → name `databox` (must match `R2_BUCKET`)
→ Location **Automatic** → do not enable public access yet.

## 2. Create an API token

R2 → **Manage R2 API Tokens** → **Create API Token** → **Object Read & Write**
→ **Apply to specific buckets only** → `databox` → copy the **Access Key ID**
and **Secret Access Key**. Note your **Account ID** (R2 overview, top right).

## 3. Make the bucket readable

**Option A - `r2.dev` (works today, no domain):** bucket → **Settings** →
**Public access** → **R2.dev subdomain** → **Allow** → copy the URL
(`https://pub-1a2b3c4d5e6f.r2.dev`). Cloudflare rate-limits `r2.dev`; the apps
stay well under it (one `latest.json` check a day, one download per city file).

**Option B - custom domain:** bucket → **Settings** → **Custom Domains** →
connect e.g. `data.example.com`. Cache rules worth adding: `latest.json` edge
TTL 60 s, `r/<release>/` and `f/` edge TTL 1 year (their paths never change).

### CORS (needed for the web app)

`roomingo-web` fetches from the browser, so add a CORS policy on the bucket:
bucket → **Settings** → **CORS Policy** → allow `GET` (and `HEAD`) from the web
origin(s). React Native does not need it.

## 4. Credentials in `.env`

```powershell
Copy-Item .env.example .env
```

```dotenv
R2_ACCOUNT_ID=your-account-id
R2_ACCESS_KEY_ID=your-access-key-id
R2_SECRET_ACCESS_KEY=your-secret-access-key
R2_BUCKET=databox
DATABOX_PUBLIC_URL=https://pub-1a2b3c4d5e6f.r2.dev
```

`DATABOX_PUBLIC_URL` is only used by `doctor --url`.

## 5. Test it (read-only)

```powershell
node pipeline/index.js doctor --r2
```

```text
PASS  r2 remote - bucket "databox" reachable, no latest.json published yet
```

After a publish it shows the release instead:
`PASS  r2 remote - release 2026-12-26-5, 115 cities, 680,476 records`.

- `401` / `403` → token scope or wrong Access Key / Secret.
- `404` → `R2_BUCKET` does not match the bucket name.
- `SignatureDoesNotMatch` → wrong Secret, or the system clock is off.

Write access is proven by the first `upload` ([00-runbook.md](00-runbook.md)).

## Rotating a token

Create a new token, update the four values in `.env`. Nothing else changes.
