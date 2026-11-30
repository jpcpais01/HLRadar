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

export class S3 {
  constructor({ bucket, region, keyId, secret }) {
    Object.assign(this, { bucket, region, keyId, secret });
  }

  async request(path, query = {}, { region = this.region, retry = true, method = 'GET' } = {}) {
    const host = `${this.bucket}.s3.${region}.amazonaws.com`;
    const amzDate = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const payloadHash = sha256('');
    const headers = { host, 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash, 'x-amz-request-payer': 'requester' };
    const authorization = signV4({ method, path, query, headers, payloadHash, region, service: 's3', keyId: this.keyId, secret: this.secret });
    const qs = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(String(query[k]))}`).join('&');
    const { host: _h, ...send } = headers;
    const res = await fetch(`https://${host}${path.split('/').map(enc).join('/')}${qs ? `?${qs}` : ''}`, { method, headers: { ...send, authorization } });
    // Wrong region: S3 says which one to use.
    const actual = res.headers.get('x-amz-bucket-region');
    if (!res.ok && retry && actual && actual !== region) { this.region = actual; return this.request(path, query, { region: actual, retry: false, method }); }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const code = body.match(/<Code>([^<]+)/)?.[1] || (res.status === 403 ? 'AccessDenied' : res.status === 404 ? 'NotFound' : res.status);
      const msg = body.match(/<Message>([^<]+)/)?.[1] || res.statusText;
      throw Object.assign(new Error(`AWS ${code}: ${msg}`), { code, status: res.status });
    }
    return res;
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

  async get(key) {
    const res = await this.request(`/${key}`);
    return Buffer.from(await res.arrayBuffer());
  }
}

const unxml = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
