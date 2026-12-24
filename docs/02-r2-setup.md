# 02 - Set up Cloudflare R2 (no domain required)

**Goal:** the pipeline can write to a bucket, and your React Native app can read
from it over plain HTTPS.

> This guide is independent of the build: you can do it before or after
> [01-local-build.md](01-local-build.md). Nothing here publishes anything - the
> only commands are `doctor` (read-only) and editing `.env`.
> Ordered checklist for everything: [00-runbook.md](00-runbook.md).

Three separate things are involved. Keep them apart in your head:

| thing | what it is | who uses it |
|-------|------------|-------------|
| **bucket** | where the files live | - |
| **API token** | write credentials (S3 API) | the pipeline / CI |
| **public URL** | read-only HTTPS URL | the React Native app |

You do **not** need a domain. The free `r2.dev` URL is enough to run the app.
A custom domain is an optional upgrade later (step 6).

R2's free tier covers 10 GB storage with no egress charges; this dataset is
about 4 MB per version.

---

## 1. Create the bucket

1. Cloudflare dashboard -> **R2 Object Storage** -> **Create bucket**.
2. Name: `databox` (any name works - it must match `R2_BUCKET`).
3. Location: **Automatic**.
4. **Do not** enable public access here yet (step 3 does it deliberately).

**Check:** the bucket appears in the R2 bucket list.

---

## 2. Create an API token (write access)

1. R2 -> **Manage R2 API Tokens** -> **Create API Token**.
2. Permissions: **Object Read & Write**.
3. Scope: **Apply to specific buckets only** -> `databox`.
4. TTL: forever (rotate whenever you like).
5. Create, then copy **Access Key ID** and **Secret Access Key**.
6. Note your **Account ID** (R2 overview page, top right).

**Check:** you now hold four values: Account ID, Access Key ID,
Secret Access Key, bucket name.

---

## 3. Make the bucket readable by the app

Pick **one** option.

### Option A - `r2.dev` public URL (works today, no domain)

1. R2 -> bucket `databox` -> **Settings** -> **Public access** ->
   **R2.dev subdomain** -> **Allow**.
2. Copy the URL, it looks like `https://pub-1a2b3c4d5e6f.r2.dev`.

Cloudflare rate-limits `r2.dev`, which is fine while developing and for a
low-traffic app. Nothing about the dataset layout changes if you move to a
domain later.

### Option B - custom domain (optional, needs a domain on Cloudflare)

R2 -> bucket `databox` -> **Settings** -> **Custom Domains** -> **Connect
Domain** -> e.g. `data.example.com`. Cloudflare creates the DNS record.

Recommended cache rules afterwards (zone -> **Caching** -> **Cache Rules**):

- `data.example.com/manifest.json` -> edge TTL 60 s, browser TTL 0.
- `data.example.com/v*/*` -> edge TTL 1 year (versioned paths never change).

### CORS

Not needed for React Native. Only add it if a **web** build of the app fetches
the dataset directly from a browser (bucket -> Settings -> CORS Policy -> allow
`GET` from your origin).

---

## 4. Put the credentials in `.env`

`.env` is git-ignored. Real environment variables always win over the file.

```powershell
Copy-Item .env.example .env
notepad .env
```

Fill in:

```dotenv
R2_ACCOUNT_ID=your-account-id
R2_ACCESS_KEY_ID=your-access-key-id
R2_SECRET_ACCESS_KEY=your-secret-access-key
R2_BUCKET=databox
DATABOX_PUBLIC_URL=https://pub-1a2b3c4d5e6f.r2.dev
```

`DATABOX_PUBLIC_URL` is only used by `doctor` to test public reads.

**Check:**

```powershell
node pipeline/index.js doctor
```

Expected: `PASS  r2 credentials - R2_ACCOUNT_ID, ... all set (bucket: databox)`.

---

## 5. Test the connection (read-only)

```powershell
node pipeline/index.js doctor --r2
```

Expected, first time:

```text
PASS  r2 remote - bucket "databox" reachable, no manifest.json published yet
```

After you have published something it shows the remote version instead:

```text
PASS  r2 remote - manifest v2026-12, 112047 records, 13257 objects
```

This call only **reads** `manifest.json`; it never writes.

**If it fails** the message tells you which of the four values is wrong:

- `401` / `403` -> token scope or wrong Access Key / Secret.
- `404` -> `R2_BUCKET` name does not match the bucket.
- `SignatureDoesNotMatch` -> wrong Secret Access Key, or your system clock is off.

More in [05-troubleshooting.md](05-troubleshooting.md).

---

## 6. Where you can stop

- after step 1: bucket exists
- after step 2: you can write to it from the pipeline
- after step 3: the app can read from it
- after step 5: read access is proven (`doctor --r2`)

Write access is only proven by the first real upload
([03-publish.md](03-publish.md)).

### Rotating a token later

Create a new token, then update the four values in `.env` **and** in the GitHub
repository secrets. Nothing else changes - the bucket, the public URL and the
dataset stay exactly where they are.
