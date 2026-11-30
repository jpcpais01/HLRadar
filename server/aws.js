// Minimal S3 client for Hyperliquid's requester-pays archive: AWS Signature V4, ListObjectsV2 and GetObject.
// No SDK: just node:crypto and fetch. The caller pays for the transfer, so every request carries
// x-amz-request-payer: requester (and must be signed with the user's own access key).
import crypto from 'node:crypto';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hmac = (key, s) => crypto.createHmac('sha256', key).update(s).digest();
// RFC 3986 encoding as AWS wants it (encodeURIComponent leaves !'()* alone).
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// Signs a request. headers must include host and x-amz-date. Returns the Authorization header value.
export function signV4({ method, path, query = {}, headers, payloadHash, region, service, keyId, secret }) {
  const amzDate = headers['x-amz-date'];
  const date = amzDate.slice(0, 8);
  const canonicalUri = path.split('/').map(enc).join('/');
  const canonicalQuery = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(String(query[k]))}`).join('&');
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const canonicalHeaders = names.map((h) => `${h}:${lower[h]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonical = [method, canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), service), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(toSign).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${keyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

const amzNow = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

// One signed GET/HEAD to any AWS endpoint. Throws an Error with code, status, method, url, region and request id,
// so the dashboard can show exactly which call AWS refused.
export async function awsCall({ host, region, service, path = '/', query = {}, method = 'GET', headers: extra = {}, keyId, secret, signal }) {
  const payloadHash = sha256('');
  const headers = { host, 'x-amz-date': amzNow(), ...(service === 's3' ? { 'x-amz-content-sha256': payloadHash } : {}), ...extra };
  const authorization = signV4({ method, path, query, headers, payloadHash, region, service, keyId, secret });
  const qs = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(String(query[k]))}`).join('&');
  const url = `https://${host}${path.split('/').map(enc).join('/')}${qs ? `?${qs}` : ''}`;
  const { host: _h, ...send } = headers;
  const res = await fetch(url, { method, headers: { ...send, authorization }, signal });
  if (res.ok) return res;
  const body = method === 'HEAD' ? '' : await res.text().catch(() => '');
  const code = body.match(/<Code>([^<]+)/)?.[1] || (res.status === 403 ? 'AccessDenied' : res.status === 404 ? 'NotFound' : String(res.status));
  const msg = body.match(/<Message>([^<]+)/)?.[1] || res.statusText || '';
  const requestId = res.headers.get('x-amz-request-id') || res.headers.get('x-amzn-requestid') || body.match(/<RequestId>([^<]+)/)?.[1] || null;
  throw Object.assign(new Error(`AWS ${code}: ${msg}`), { code, status: res.status, method, url, region, requestId, bucketRegion: res.headers.get('x-amz-bucket-region') });
}

// Who this key is (STS GetCallerIdentity). Works for any valid key, whatever its permissions.
export async function callerIdentity({ keyId, secret }) {
  const res = await awsCall({ host: 'sts.amazonaws.com', region: 'us-east-1', service: 'sts', query: { Action: 'GetCallerIdentity', Version: '2011-06-15' }, keyId, secret });
  const xml = await res.text();
  return { arn: xml.match(/<Arn>([^<]+)/)?.[1], account: xml.match(/<Account>([^<]+)/)?.[1] };
}

export class S3 {
  constructor({ bucket, region, keyId, secret }) {
    Object.assign(this, { bucket, region, keyId, secret });
  }

  // Every S3 call carries x-amz-request-payer: requester (signed), as requester-pays buckets demand.
  async request(path, query = {}, { region = this.region, retry = true, method = 'GET', headers = {}, signal } = {}) {
    try {
      return await awsCall({ host: `${this.bucket}.s3.${region}.amazonaws.com`, region, service: 's3', path, query, method, headers: { 'x-amz-request-payer': 'requester', ...headers }, keyId: this.keyId, secret: this.secret, signal });
    } catch (e) {
      // Wrong region: S3 says which one to use.
      if (retry && e.bucketRegion && e.bucketRegion !== region) { this.region = e.bucketRegion; return this.request(path, query, { region: e.bucketRegion, retry: false, method, headers, signal }); }
      throw e;
    }
  }

  // One level of "folders" and files under prefix. Returns { prefixes: [...], files: [{key, size}] }.
  async list(prefix, { delimiter = '/' } = {}) {
    const prefixes = [], files = [];
    let token = null;
    do {
      const q = { 'list-type': '2', prefix, ...(delimiter ? { delimiter } : {}), ...(token ? { 'continuation-token': token } : {}) };
      const xml = await (await this.request('/', q)).text();
      for (const m of xml.matchAll(/<CommonPrefixes>\s*<Prefix>([^<]+)<\/Prefix>/g)) prefixes.push(unxml(m[1]));
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = m[1].match(/<Key>([^<]+)/)?.[1];
        if (key) files.push({ key: unxml(key), size: Number(m[1].match(/<Size>(\d+)/)?.[1] || 0) });
      }
      token = /<IsTruncated>true/.test(xml) ? unxml(xml.match(/<NextContinuationToken>([^<]+)/)?.[1] || '') : null;
    } while (token);
    return { prefixes, files };
  }

  // Size of one object, or null if it doesn't exist. Needs only s3:GetObject.
  async head(key) {
    try {
      const res = await this.request(`/${key}`, {}, { method: 'HEAD' });
      return Number(res.headers.get('content-length') || 0);
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  // The first `bytes` bytes of an object (a cheap read test).
  async getRange(key, bytes = 1024) {
    const res = await this.request(`/${key}`, {}, { headers: { range: `bytes=0-${bytes - 1}` } });
    return Buffer.from(await res.arrayBuffer());
  }

  async get(key, { signal } = {}) {
    const res = await this.request(`/${key}`, {}, { signal });
    return Buffer.from(await res.arrayBuffer());
  }
}

const unxml = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
