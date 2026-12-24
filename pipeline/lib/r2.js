/**
 * Cloudflare R2 client (S3-compatible API) with a dependency-free AWS SigV4
 * signer. Only PUT / GET / DELETE on object keys are needed by the pipeline.
 *
 * R2 credentials are read from the environment:
 *   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
 */

import crypto from 'node:crypto';

const ALGORITHM = 'AWS4-HMAC-SHA256';
export const R2_REGION = 'auto';
export const R2_SERVICE = 's3';

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function sha256hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** RFC 3986 encoding as required by SigV4 (stricter than encodeURIComponent). */
export function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** 2026-12-24T10:20:30.000Z -> 20261224T102030Z */
export function toAmzDate(date = new Date()) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

/**
 * AWS Signature Version 4 for a single request.
 * Exported so the test suite can check it against the AWS documentation
 * example vector.
 */
export function signV4({
  method,
  uri,
  query = '',
  headers,
  payloadHash,
  accessKeyId,
  secretAccessKey,
  region = R2_REGION,
  service = R2_SERVICE,
  amzDate,
  dateStamp = amzDate.slice(0, 8),
}) {
  const lower = {};
  for (const [k, v] of Object.entries(headers)) {
    lower[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  }
  const names = Object.keys(lower).sort();
  const canonicalHeaders = names.map((n) => `${n}:${lower[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    method.toUpperCase(),
    uri,
    query,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [ALGORITHM, amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  const authorization =
    `${ALGORITHM} Credential=${accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { authorization, canonicalRequest, stringToSign, signature, signedHeaders, scope };
}

export class R2Client {
  constructor({
    accountId,
    accessKeyId,
    secretAccessKey,
    bucket,
    endpoint = null,
    region = R2_REGION,
    fetchImpl = globalThis.fetch,
  }) {
    if (!accountId) throw new Error('R2: missing R2_ACCOUNT_ID');
    if (!accessKeyId) throw new Error('R2: missing R2_ACCESS_KEY_ID');
    if (!secretAccessKey) throw new Error('R2: missing R2_SECRET_ACCESS_KEY');
    if (!bucket) throw new Error('R2: missing R2_BUCKET');
    this.accountId = accountId;
    this.accessKeyId = accessKeyId;
    this.secretAccessKey = secretAccessKey;
    this.bucket = bucket;
    this.region = region;
    this.endpoint = (endpoint ?? `https://${accountId}.r2.cloudflarestorage.com`).replace(/\/+$/, '');
    this.fetch = fetchImpl;
  }

  static fromEnv(env = process.env) {
    return new R2Client({
      accountId: env.R2_ACCOUNT_ID,
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      bucket: env.R2_BUCKET,
      endpoint: env.R2_ENDPOINT || null,
    });
  }

  _uri(key) {
    const encoded = String(key)
      .split('/')
      .map(encodeRfc3986)
      .join('/');
    return `/${encodeRfc3986(this.bucket)}/${encoded}`;
  }

  _url(key) {
    return `${this.endpoint}${this._uri(key)}`;
  }

  async _send(method, key, { body = null, contentType = null, contentEncoding = null } = {}) {
    const url = this._url(key);
    const payloadHash = sha256hex(body ?? Buffer.alloc(0));
    const amzDate = toAmzDate();
    const signHeaders = {
      host: new URL(url).host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    if (contentType) signHeaders['content-type'] = contentType;
    if (contentEncoding) signHeaders['content-encoding'] = contentEncoding;

    const { authorization } = signV4({
      method,
      uri: this._uri(key),
      headers: signHeaders,
      payloadHash,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      region: this.region,
      amzDate,
    });

    const sendHeaders = { ...signHeaders, authorization };
    delete sendHeaders.host; // fetch sets Host from the URL; it is signed above

    return this.fetch(url, {
      method,
      headers: sendHeaders,
      body: body ?? undefined,
      signal: AbortSignal.timeout(180_000),
    });
  }

  async getObject(key) {
    const res = await this._send('GET', key);
    if (res.status === 404) return null;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`R2 GET ${key} failed: ${res.status} ${res.statusText} ${text.slice(0, 300)}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return { body: buf, etag: res.headers.get('etag') };
  }

  async putObject(key, body, { contentType = 'application/octet-stream', contentEncoding = null } = {}) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const res = await this._send('PUT', key, { body: buf, contentType, contentEncoding });
        if (res.ok) return { status: res.status, etag: res.headers.get('etag') };
        const text = await res.text().catch(() => '');
        if (res.status >= 500 && attempt < 3) {
          lastErr = new Error(`R2 PUT ${key} failed: ${res.status} ${text.slice(0, 200)}`);
        } else {
          throw new Error(`R2 PUT ${key} failed: ${res.status} ${res.statusText} ${text.slice(0, 300)}`);
        }
      } catch (err) {
        lastErr = err;
        if (attempt >= 3) throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
    }
    throw lastErr ?? new Error(`R2 PUT ${key} failed`);
  }

  async deleteObject(key) {
    const res = await this._send('DELETE', key);
    if (res.ok || res.status === 404) return true;
    const text = await res.text().catch(() => '');
    throw new Error(`R2 DELETE ${key} failed: ${res.status} ${res.statusText} ${text.slice(0, 300)}`);
  }
}

