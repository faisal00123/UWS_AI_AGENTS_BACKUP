/**
 * Telephony hardening unit tests — mocked providers only, zero network.
 *
 * These cover the unit seams of the six hardening items that do not need a
 * server or a database:
 *
 *   (a) `adaptersFromDeps()` must carry `voiceStatusUrl` along with the
 *       answer URL. Without it a CloudyVoice deployment sends its signed
 *       status callbacks down Twilio's path, where they are rejected;
 *   (c) every `TelephonyPort` implements `hangupCall()` (STOP ALL), and the
 *       mock records exactly which provider call ids were hung up;
 *   (e) the per-lead retry ceiling defaults to 2 live dials per 7 days, is
 *       configurable through env, and can be switched off with 0.
 *
 * Nothing here dials, and no request leaves the process.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { adaptersFromDeps } from '../../src/http/routes/outreach.routes.ts';
import type { AppDeps } from '../../src/http/types.ts';
import { createMockTelephonyAdapter } from '../../src/adapters/mock/index.ts';
import { loadConfig } from '../../src/core/config.ts';

const BASE_ENV = {
  NODE_ENV: 'test',
  SESSION_SECRET: 'test'.padEnd(48, '0'),
  DATABASE_PATH: ':memory:',
};

/** The route helper only reads `deps.adapters`; nothing else is needed here. */
function depsWithAdapters(registry: unknown): AppDeps {
  return { adapters: registry } as unknown as AppDeps;
}

describe('hardening (a): status URL wiring', () => {
  test('voiceStatusUrl travels with the answer URL', () => {
    const out = adaptersFromDeps(
      depsWithAdapters({
        telephony: null,
        whatsapp: null,
        portfolioTemplate: null,
        voiceAnswerUrl: 'https://uws-ai-agent-backend.onrender.com/api/webhooks/telephony/twilio/voice',
        voiceStatusUrl: 'https://uws-ai-agent-backend.onrender.com/api/webhooks/telephony/twilio',
      }),
    );
    assert.equal(
      out.voiceAnswerUrl,
      'https://uws-ai-agent-backend.onrender.com/api/webhooks/telephony/twilio/voice',
    );
    assert.equal(
      out.voiceStatusUrl,
      'https://uws-ai-agent-backend.onrender.com/api/webhooks/telephony/twilio',
      'the gateway status callback must reach the gateway, not fall back to a Twilio path',
    );
  });

  test('a missing status URL stays null — the wiring never invents a vendor path', () => {
    const out = adaptersFromDeps(depsWithAdapters({ voiceAnswerUrl: 'https://x/voice', voiceStatusUrl: null }));
    assert.equal(out.voiceStatusUrl, null);
    assert.equal(out.voiceAnswerUrl, 'https://x/voice');
  });

  test('an absent registry yields null ports instead of throwing', () => {
    const out = adaptersFromDeps(depsWithAdapters(undefined));
    assert.equal(out.telephony, null);
    assert.equal(out.voiceAnswerUrl, null);
    assert.equal(out.voiceStatusUrl, null);
  });
});

describe('hardening (c): hangup on every telephony port', () => {
  test('the mock port hangs up the call it created and records the id', async () => {
    const mock = createMockTelephonyAdapter();
    const created = await mock.createCall({
      to: '+923001234567',
      answerUrl: 'https://x/voice',
      statusCallbackUrl: 'https://x/status',
      metadata: { businessId: 'biz_unit_hangup', attemptId: 'oat_unit_hangup' },
    });
    assert.equal(created.providerCallId, 'mock_call_1');

    await mock.hangupCall({ providerCallId: created.providerCallId });
    assert.deepEqual(mock.hangups, [created.providerCallId], 'STOP ALL must be able to see what it hung up');

    // Idempotent: hanging up twice is not an error (the provider may already
    // have ended the call by the time we ask).
    await mock.hangupCall({ providerCallId: created.providerCallId });
    assert.equal(mock.hangups.length, 2);
  });

  test('the mock rejects a non-dialable destination before creating a call', async () => {
    const mock = createMockTelephonyAdapter();
    await assert.rejects(
      () =>
        mock.createCall({
          to: 'not-a-number',
          answerUrl: 'https://x/voice',
          statusCallbackUrl: 'https://x/status',
          metadata: { businessId: 'biz_unit_invalid', attemptId: 'oat_unit_invalid' },
        }),
      (err: { code?: string }) => err.code === 'invalid_destination',
    );
    assert.equal(mock.calls.length, 0, 'nothing is recorded for a refused destination');
  });
});

describe('hardening (e): per-lead retry ceiling configuration', () => {
  test('defaults to 2 attempts per 7 days', () => {
    const cfg = loadConfig(BASE_ENV);
    assert.equal(cfg.leadRetryLimit, 2, 'LEAD_RETRY_LIMIT default');
    assert.equal(cfg.leadRetryWindowDays, 7, 'LEAD_RETRY_WINDOW_DAYS default');
  });

  test('both knobs are configurable from the environment', () => {
    const cfg = loadConfig({ ...BASE_ENV, LEAD_RETRY_LIMIT: '5', LEAD_RETRY_WINDOW_DAYS: '14' });
    assert.equal(cfg.leadRetryLimit, 5);
    assert.equal(cfg.leadRetryWindowDays, 14);
  });

  test('0 disables the per-lead ceiling (the daily cap still applies)', () => {
    const cfg = loadConfig({ ...BASE_ENV, LEAD_RETRY_LIMIT: '0' });
    assert.equal(cfg.leadRetryLimit, 0);
  });

  test('an out-of-range value is rejected rather than silently clamped', () => {
    assert.throws(() => loadConfig({ ...BASE_ENV, LEAD_RETRY_LIMIT: '-1' }));
    assert.throws(() => loadConfig({ ...BASE_ENV, LEAD_RETRY_WINDOW_DAYS: '0' }));
  });
});
