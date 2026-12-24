import test from 'node:test';
import assert from 'node:assert/strict';
import { R2Client, encodeRfc3986, signV4, toAmzDate } from '../lib/r2.js';

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

test('toAmzDate formats the ISO timestamp the way SigV4 expects', () => {
  assert.equal(toAmzDate(new Date('2013-05-24T00:00:00.000Z')), '20130524T000000Z');
  assert.equal(toAmzDate(new Date('2026-12-24T10:20:30.123Z')), '20261224T102030Z');
});

test('encodeRfc3986 escapes the characters S3 cares about', () => {
  assert.equal(encodeRfc3986('v2026-12/pune/wa.json'), 'v2026-12%2Fpune%2Fwa.json');
  assert.equal(encodeRfc3986("a b!*'()~"), 'a%20b%21%2A%27%28%29~');
});

test('signV4 matches the AWS documentation example vector', () => {
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
  const result = signV4({
    method: 'GET',
    uri: '/test.txt',
    headers: {
      host: 'examplebucket.s3.amazonaws.com',
      range: 'bytes=0-9',
      'x-amz-content-sha256': EMPTY_SHA256,
      'x-amz-date': '20130524T000000Z',
    },
    payloadHash: EMPTY_SHA256,
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    service: 's3',
    amzDate: '20130524T000000Z',
  });

  assert.equal(
    result.canonicalRequest,
    [
      'GET',
      '/test.txt',
      '',
      'host:examplebucket.s3.amazonaws.com',
      'range:bytes=0-9',
      `x-amz-content-sha256:${EMPTY_SHA256}`,
      'x-amz-date:20130524T000000Z',
      '',
      'host;range;x-amz-content-sha256;x-amz-date',
      EMPTY_SHA256,
    ].join('\n'),
  );
  // documented canonical-request hash for this example
  assert.equal(
    result.stringToSign,
    [
      'AWS4-HMAC-SHA256',
      '20130524T000000Z',
      '20130524/us-east-1/s3/aws4_request',
      '7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972',
    ].join('\n'),
  );
  assert.match(
    result.authorization,
    /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20130524\/us-east-1\/s3\/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
  );
});

test('signV4 matches the official AWS get-vanilla test-suite signature', () => {
  const result = signV4({
    method: 'GET',
    uri: '/',
    headers: { host: 'example.amazonaws.com', 'x-amz-date': '20150830T123600Z' },
    payloadHash: EMPTY_SHA256,
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    service: 'service',
    amzDate: '20150830T123600Z',
  });
  assert.equal(
    result.signature,
    '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
  );
});

test('R2Client targets the account endpoint with a path-style key', async () => {
  const calls = [];
  const client = new R2Client({
    accountId: 'abc123',
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
    bucket: 'databox',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(null, { status: 200 });
    },
  });

  await client.putObject('v2026-12/pune/wa.json', Buffer.from('[]'), {
    contentType: 'application/json; charset=utf-8',
    contentEncoding: 'gzip',
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://abc123.r2.cloudflarestorage.com/databox/v2026-12/pune/wa.json');
  const headers = calls[0].init.headers;
  assert.equal(calls[0].init.method, 'PUT');
  assert.equal(headers['content-encoding'], 'gzip');
  assert.equal(headers['x-amz-content-sha256'], '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945');
  assert.equal(headers.host, undefined, 'host is signed but left for fetch to send');
  assert.match(
    headers.authorization,
    /^AWS4-HMAC-SHA256 Credential=AK\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=content-encoding;content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
  );
});

test('R2Client treats a missing manifest as null and deletes idempotently', async () => {
  const client = new R2Client({
    accountId: 'abc123',
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
    bucket: 'databox',
    fetchImpl: async (url, init) => new Response(null, { status: init.method === 'DELETE' ? 204 : 404 }),
  });

  assert.equal(await client.getObject('manifest.json'), null);
  assert.equal(await client.deleteObject('v2026-12/pune/wa.json'), true);
});

test('R2Client refuses to construct without credentials', () => {
  assert.throws(() => R2Client.fromEnv({}), /R2_ACCOUNT_ID/);
  assert.throws(
    () => R2Client.fromEnv({ R2_ACCOUNT_ID: 'a', R2_ACCESS_KEY_ID: 'b', R2_SECRET_ACCESS_KEY: 'c' }),
    /R2_BUCKET/,
  );
});
