/**
 * Phase 1 (verification repair) unit tests: the Geoapify discovery adapter.
 *
 * These pin the exact failure the production dashboard showed —
 * "Geoapify API probe failed: DNS resolution failure" — which was NOT an
 * infrastructure problem: the adapter built its URL from a hardcoded
 * hostname spelled `api.geopify.com` (one `a` short), a name that does not
 * resolve anywhere, while the real API lives at `api.geoapify.com`.
 *
 * Proves:
 *  - the probe and the search target the REAL hostname (regression guard
 *    for the typo, and for the sourceUrl attribution link);
 *  - the API key is trimmed before it is sent (an untrimmed key is an auth
 *    failure, 401/403, and must never masquerade as reachability);
 *  - DNS failures are distinguished from auth failures (401/403 name
 *    GEOAPIFY_API_KEY), from timeouts and from HTTP status errors;
 *  - a transient DNS failure gets exactly ONE short-backoff retry, and no
 *    other failure class is retried;
 *  - the probe is free: limit=1 count probe, no city search;
 *  - a missing key performs NO network I/O at all.
 *
 * Every test injects a fake fetch: this file can never reach a real network
 * (and never places a call — discovery has no telephony surface).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createGeoapifyDiscoveryAdapter } from '../../src/adapters/discovery/geoapify.ts';
import { AdapterError, type FetchLike } from '../../src/adapters/types.ts';

type Handler = (call: number, url: string) => Response;

/** Build a fetch stub that answers via `handler` and records every URL. */
function stub(handler: Handler): { fetchImpl: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    return handler(calls.length, url);
  };
  return { fetchImpl, calls };
}

function okFeatures(features: unknown[]): Response {
  return new Response(JSON.stringify({ features }), { status: 200 });
}

function httpError(status: number): Response {
  return new Response(JSON.stringify({ error: { message: 'nope' } }), { status });
}

/** undici-style `fetch failed` whose cause carries the libuv code. */
function transportFailure(code: string, message: string): Error {
  const cause = Object.assign(new Error(message), { code });
  return Object.assign(new TypeError('fetch failed'), { cause });
}

const dnsFailure = (): Error =>
  transportFailure('ENOTFOUND', 'getaddrinfo ENOTFOUND api.geoapify.com');

const timeoutFailure = (): Error =>
  transportFailure('ETIMEDOUT', 'connect ETIMEDOUT 104.20.44.30:443');

const PLACES = [
  { id: 'way-1', properties: { name: 'Smile Dental Clinic', geopify_id: '51a2b3c4', address: { city: 'Karachi' } } },
];

describe('Geoapify probe (ping): the hostname that actually resolves', () => {
  test('the probe targets api.geoapify.com — never the non-resolving geopify.com typo', async () => {
    const { fetchImpl, calls } = stub(() => okFeatures([]));
    const adapter = createGeoapifyDiscoveryAdapter({ apiKey: 'k123', fetchImpl });

    const pong = await adapter.ping!();

    assert.equal(pong.ok, true, 'a healthy provider answers the free count probe');
    assert.equal(calls.length, 1);
    const url = new URL(calls[0]!);
    assert.equal(url.origin, 'https://api.geoapify.com', 'the real, resolvable Geoapify host');
    assert.ok(!calls[0]!.includes('geopify.com'), 'the one-letter-short hostname must never come back');
  });

  test('the probe is a FREE count probe: limit=1, no city search, no billable query', async () => {
    const { fetchImpl, calls } = stub(() => okFeatures([]));
    const adapter = createGeoapifyDiscoveryAdapter({ apiKey: 'k123', fetchImpl });

    await adapter.ping!();

    const url = new URL(calls[0]!);
    assert.equal(url.searchParams.get('limit'), '1');
    assert.equal(url.searchParams.get('filter'), 'amenity=restaurant');
    assert.equal(url.searchParams.get('city'), null, 'a probe never searches a city');
  });

  test('the API key is trimmed before it leaves the process', async () => {
    const { fetchImpl, calls } = stub(() => okFeatures([]));
    const adapter = createGeoapifyDiscoveryAdapter({ apiKey: '  sk-live-key \n', fetchImpl });

    await adapter.ping!();

    assert.ok(calls[0]!.includes('apiKey=sk-live-key'), 'no padding survives into the request');
    assert.ok(!calls[0]!.includes('%20'), 'whitespace would have been percent-encoded if untrimmed');
  });

  test('a missing key performs NO network I/O and names the env var', async () => {
    const { fetchImpl, calls } = stub(() => okFeatures([]));
    const adapter = createGeoapifyDiscoveryAdapter({ apiKey: '   ', fetchImpl });

    const pong = await adapter.ping!();

    assert.equal(pong.ok, false);
    assert.ok(pong.detail?.includes('GEOAPIFY_API_KEY'), 'the fix must be named, not guessed');
    assert.equal(calls.length, 0, 'never call a provider without credentials');
  });
});

describe('Geoapify probe: DNS vs auth vs timeout', () => {
  test('a transient DNS failure is retried once and then recovers', async () => {
    const { fetchImpl, calls } = stub((n) => {
      if (n === 1) throw dnsFailure();
      return okFeatures([]);
    });
    const adapter = createGeoapifyDiscoveryAdapter({ apiKey: 'k123', fetchImpl, retryDelayMs: 0 });

    const pong = await adapter.ping!();

    assert.equal(pong.ok, true, 'one resolver blip must not turn a healthy API red');
    assert.equal(calls.length, 2, 'exactly one retry — never a retry loop');
  });

  test('a DNS failure that persists is reported as DNS after exactly one retry', async () => {
    const { fetchImpl, calls } = stub(() => {
      throw dnsFailure();
    });
    const adapter = createGeoapifyDiscoveryAdapter({ apiKey: 'k123', fetchImpl, retryDelayMs: 0 });

    const pong = await adapter.ping!();

    assert.equal(pong.ok, false);
    assert.ok(pong.detail?.includes('DNS resolution failure'), `got: ${pong.detail}`);
    assert.ok(pong.detail?.includes('api.geoapify.com'), 'the operator must see WHICH host failed');
    assert.equal(calls.length, 2, 'one retry, then honest failure');
  });

  test('a timeout is NOT retried (it is not a DNS problem)', async () => {
    const { fetchImpl, calls } = stub(() => {
      throw timeoutFailure();
    });
    const adapter = createGeoapifyDiscoveryAdapter({ apiKey: 'k123', fetchImpl, retryDelayMs: 0 });

    const pong = await adapter.ping!();

    assert.equal(pong.ok, false);
    assert.ok(pong.detail?.includes('connection timeout'), `got: ${pong.detail}`);
    assert.ok(!pong.detail?.includes('DNS'), 'a timeout must never be reported as DNS');
    assert.equal(calls.length, 1, 'only transient DNS earns a retry');
  });

  test('HTTP 401 is reported as rejected credentials, never as a transport fault', async () => {
    const { fetchImpl } = stub(() => httpError(401));
    const adapter = createGeoapifyDiscoveryAdapter({ apiKey: 'bad-key', fetchImpl, retryDelayMs: 0 });

    const pong = await adapter.ping!();

    assert.equal(pong.ok, false);
    assert.ok(pong.detail?.includes('401'), `got: ${pong.detail}`);
    assert.ok(pong.detail?.includes('GEOAPIFY_API_KEY'), 'name the env var the owner must fix');
    assert.ok(!pong.detail?.includes('DNS'), 'an auth failure is never a DNS failure');
  });

  test('HTTP 403 is treated as credentials too', async () => {
    const { fetchImpl } = stub(() => httpError(403));
    const adapter = createGeoapifyDiscoveryAdapter({ apiKey: 'k123', fetchImpl, retryDelayMs: 0 });

    const pong = await adapter.ping!();

    assert.equal(pong.ok, false);
    assert.ok(pong.detail?.includes('403'));
    assert.ok(pong.detail?.includes('GEOAPIFY_API_KEY'));
  });

  test('429 and 5xx keep their own honest wording', async () => {
    const limited = createGeoapifyDiscoveryAdapter({
      apiKey: 'k123',
      fetchImpl: stub(() => httpError(429)).fetchImpl,
      retryDelayMs: 0,
    });
    const busy = await limited.ping!();
    assert.equal(busy.ok, false);
    assert.ok(busy.detail?.includes('rate-limited'), `got: ${busy.detail}`);

    const broken = createGeoapifyDiscoveryAdapter({
      apiKey: 'k123',
      fetchImpl: stub(() => httpError(503)).fetchImpl,
      retryDelayMs: 0,
    });
    const serverErr = await broken.ping!();
    assert.equal(serverErr.ok, false);
    assert.ok(serverErr.detail?.includes('server error'), `got: ${serverErr.detail}`);
  });
});

describe('Geoapify search', () => {
  test('search hits the real host and attributes every lead to geoapify.com', async () => {
    const { fetchImpl, calls } = stub(() => okFeatures(PLACES));
    const adapter = createGeoapifyDiscoveryAdapter({ apiKey: 'k123', fetchImpl });

    const hits = await adapter.search({ query: 'clinic', city: 'Karachi', country: 'PK' });

    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.name, 'Smile Dental Clinic');
    assert.equal(hits[0]!.source, 'geoapify');
    assert.equal(hits[0]!.sourceUrl, 'https://www.geoapify.com/place/51a2b3c4');
    assert.ok(!hits[0]!.sourceUrl!.includes('geopify.com'), 'attribution must not link to a dead host');
    assert.ok(new URL(calls[0]!).hostname === 'api.geoapify.com');
  });

  test('search with no key rejects as unconfigured BEFORE any network call', async () => {
    const { fetchImpl, calls } = stub(() => okFeatures(PLACES));
    const adapter = createGeoapifyDiscoveryAdapter({ apiKey: '', fetchImpl });

    await assert.rejects(
      () => adapter.search({ query: 'clinic', city: 'Karachi' }),
      (err: unknown) => err instanceof AdapterError && err.code === 'unconfigured',
    );
    assert.equal(calls.length, 0);
  });

  test('search 401 is a non-retryable credentials error naming the env var', async () => {
    const { fetchImpl } = stub(() => httpError(401));
    const adapter = createGeoapifyDiscoveryAdapter({ apiKey: 'bad-key', fetchImpl });

    await assert.rejects(
      () => adapter.search({ query: 'clinic', city: 'Karachi' }),
      (err: unknown) => {
        assert.ok(err instanceof AdapterError);
        assert.equal(err.code, 'provider_error');
        assert.equal(err.retryable, false, 'retrying bad credentials can only fail again');
        assert.equal(err.providerStatus, 401);
        assert.ok(err.message.includes('GEOAPIFY_API_KEY'));
        return true;
      },
    );
  });

  test('search 429 stays rate_limited and retryable', async () => {
    const { fetchImpl } = stub(() => httpError(429));
    const adapter = createGeoapifyDiscoveryAdapter({ apiKey: 'k123', fetchImpl });

    await assert.rejects(
      () => adapter.search({ query: 'clinic', city: 'Karachi' }),
      (err: unknown) => err instanceof AdapterError && err.code === 'rate_limited' && err.retryable,
    );
  });
});

describe('Geoapify status (the dashboard row)', () => {
  test('a healthy probe reports configured with the effective host and no error', async () => {
    const { fetchImpl } = stub(() => okFeatures(PLACES));
    const adapter = createGeoapifyDiscoveryAdapter({ apiKey: 'k123', fetchImpl });

    const status = await adapter.status();

    assert.equal(status.implementation, 'geoapify');
    assert.equal(status.state, 'configured');
    assert.equal(status.lastError, null);
    assert.ok(status.features?.some((f) => f.includes('api: api.geoapify.com')), 'show the real host');
  });

  test('a persistent DNS failure reports state=error with the DNS detail', async () => {
    const { fetchImpl } = stub(() => {
      throw dnsFailure();
    });
    const adapter = createGeoapifyDiscoveryAdapter({ apiKey: 'k123', fetchImpl, retryDelayMs: 0 });

    const status = await adapter.status();

    assert.equal(status.implementation, 'geoapify', 'the implementation is known even while red');
    assert.equal(status.state, 'error');
    assert.ok(status.lastError?.includes('DNS resolution failure'), `got: ${status.lastError}`);
  });
});
