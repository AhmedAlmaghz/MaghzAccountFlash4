import { describe, it, expect, vi } from 'vitest';
import { createAiProxy } from './aiProxy.js';
import { issueRelayToken } from '../relayAuth.js';

const ENV = {
  MAGHZ_RELAY_SECRET: 'test-secret-that-is-long-enough-0123456789',
  VERCEL_OIDC_TOKEN: 'oidc-token',
  AI_GATEWAY_URL: 'https://gateway.test',
};
const DB_URL = 'postgres://u:p@db.example.com:5432/tenant';
const CID = '00000000-0000-0000-0000-000000000001';
const UID = '00000000-0000-0000-0000-000000000099';
const HOST = 'acme.maghz.app';

function makeRes() {
  const out = { statusCode: 0, headers: {}, body: null, chunks: [], ended: false };
  const res = {
    status(code) {
      out.statusCode = code;
      return { json: (b) => { out.body = b; } };
    },
    setHeader(k, v) { out.headers[String(k).toLowerCase()] = v; },
    write(chunk) { out.chunks.push(Buffer.from(chunk)); },
    end() { out.ended = true; },
  };
  return { res, out };
}

function ctx(overrides = {}) {
  return {
    ok: true,
    host: HOST,
    dbUrl: DB_URL,
    tenant: { id: 'ten_1', slug: 'acme', status: 'active', readOnly: false },
    readOnly: false,
    features: { ai: true },
    limits: { maxTokensPerRequest: 100 },
    ai: { models: ['m1', 'm2'], defaultModel: 'm1' },
    ...overrides,
  };
}

function token({ role = 'admin', permissions = [], databaseUrl = DB_URL } = {}) {
  return issueRelayToken({ databaseUrl, userId: UID, companyId: CID, role, permissions }, ENV, Date.now());
}

function makeProxy({ tenantCtx = ctx(), authorize, commit, fetchImpl, env = ENV } = {}) {
  const aiAuthorize = vi.fn(authorize || (async () => ({ ok: true, status: 200, data: { allowed: true, reservationId: 'res_1', remainingUsd: 0.4 } })));
  const aiCommit = vi.fn(commit || (async () => ({ ok: true, status: 200, data: { ok: true, remainingUsd: 0.35 } })));
  const runtime = {
    enabled: true,
    misconfigured: false,
    resolveHost: vi.fn(async () => tenantCtx),
    platform: { aiAuthorize, aiCommit },
  };
  const proxy = createAiProxy({ runtime, env, fetchImpl, now: () => Date.now() });
  return { proxy, aiAuthorize, aiCommit, runtime };
}

function headers(bearer = token()) {
  return { host: HOST, authorization: `Bearer ${bearer}` };
}

describe('aiProxy — authentication and policy', () => {
  it('returns 404 when managed mode is disabled', async () => {
    const proxy = createAiProxy({ runtime: { enabled: false }, env: ENV });
    const { res, out } = makeRes();
    await proxy.handleModels({ method: 'GET', headers: {} }, res);
    expect(out.statusCode).toBe(404);
    expect(out.body.error.code).toBe('not_available');
  });

  it('requires a bearer session token (401 missing_session)', async () => {
    const { proxy } = makeProxy();
    const { res, out } = makeRes();
    await proxy.handleModels({ method: 'GET', headers: { host: HOST } }, res);
    expect(out.statusCode).toBe(401);
    expect(out.body.error.code).toBe('missing_session');
  });

  it('rejects a token bound to another database (401 session_expired)', async () => {
    const { proxy } = makeProxy();
    const { res, out } = makeRes();
    await proxy.handleModels({ method: 'GET', headers: headers(token({ databaseUrl: 'postgres://u:p@other.example.com:5432/x' })) }, res);
    expect(out.statusCode).toBe(401);
    expect(out.body.error.code).toBe('session_expired');
  });

  it('rejects a user without ai.use (403 forbidden)', async () => {
    const { proxy } = makeProxy();
    const { res, out } = makeRes();
    await proxy.handleModels({ method: 'GET', headers: headers(token({ role: 'mystery_role', permissions: [] })) }, res);
    expect(out.statusCode).toBe(403);
    expect(out.body.error.code).toBe('forbidden');
  });

  it('blocks suspended, archived, provisioning and ai-disabled tenants', async () => {
    const suspended = makeProxy({ tenantCtx: ctx({ tenant: { id: 'ten_1', status: 'suspended' } }) });
    const r1 = makeRes();
    await suspended.proxy.handleModels({ method: 'GET', headers: headers() }, r1.res);
    expect(r1.out.statusCode).toBe(403);
    expect(r1.out.body.error.code).toBe('tenant_suspended');

    const archived = makeProxy({ tenantCtx: ctx({ tenant: { id: 'ten_1', status: 'archived' } }) });
    const r2 = makeRes();
    await archived.proxy.handleModels({ method: 'GET', headers: headers() }, r2.res);
    expect(r2.out.statusCode).toBe(410);

    const provisioning = makeProxy({ tenantCtx: ctx({ tenant: { id: 'ten_1', status: 'provisioning' } }) });
    const r3 = makeRes();
    await provisioning.proxy.handleModels({ method: 'GET', headers: headers() }, r3.res);
    expect(r3.out.statusCode).toBe(423);

    const disabled = makeProxy({ tenantCtx: ctx({ features: { ai: false } }) });
    const r4 = makeRes();
    await disabled.proxy.handleModels({ method: 'GET', headers: headers() }, r4.res);
    expect(r4.out.statusCode).toBe(403);
    expect(r4.out.body.error.code).toBe('ai_disabled');
  });

  it('lists the plan allow-list and sets no-store', async () => {
    const { proxy } = makeProxy();
    const { res, out } = makeRes();
    await proxy.handleModels({ method: 'GET', headers: headers() }, res);
    expect(out.statusCode).toBe(200);
    expect(out.headers['cache-control']).toMatch(/no-store/);
    expect(out.body).toEqual({
      object: 'list',
      data: [
        { id: 'm1', object: 'model', owned_by: 'maghz' },
        { id: 'm2', object: 'model', owned_by: 'maghz' },
      ],
    });
  });
});

describe('aiProxy — chat completions', () => {
  const chatReq = (body, bearer) => ({ method: 'POST', headers: headers(bearer), body });

  it('rejects malformed bodies and models outside the allow-list', async () => {
    const { proxy } = makeProxy();
    const bad = makeRes();
    await proxy.handleChat(chatReq({ messages: [] }, undefined), bad.res);
    expect(bad.out.statusCode).toBe(400);
    expect(bad.out.body.error.code).toBe('bad_request');

    const model = makeRes();
    await proxy.handleChat(chatReq({ model: 'gpt-9', messages: [{ role: 'user', content: 'hi' }] }), model.res);
    expect(model.out.statusCode).toBe(400);
    expect(model.out.body.error.code).toBe('model_not_allowed');
  });

  it('maps wallet exhaustion (402) and platform failure (503)', async () => {
    const exhausted = makeProxy({ authorize: async () => ({ ok: false, status: 402, data: { error: { message: 'quota' } } }) });
    const r1 = makeRes();
    await exhausted.proxy.handleChat(chatReq({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] }), r1.res);
    expect(r1.out.statusCode).toBe(402);
    expect(r1.out.body.error.type).toBe('insufficient_quota');
    expect(exhausted.aiCommit).not.toHaveBeenCalled();

    const down = makeProxy({ authorize: async () => { throw new Error('platform down'); } });
    const r2 = makeRes();
    await down.proxy.handleChat(chatReq({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] }), r2.res);
    expect(r2.out.statusCode).toBe(503);
    expect(r2.out.body.error.code).toBe('platform_unavailable');
  });

  it('forwards with the gateway OIDC token, clamps max_tokens, commits usage and reports remaining credit', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
      text: async () => JSON.stringify({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    }));
    const { proxy, aiAuthorize, aiCommit } = makeProxy({ fetchImpl });
    const { res, out } = makeRes();

    await proxy.handleChat(chatReq({ model: 'm1', messages: [{ role: 'user', content: 'hi' }], max_tokens: 9999 }), res);

    expect(out.statusCode).toBe(200);
    expect(out.body.choices[0].message.content).toBe('ok');
    expect(out.headers['x-maghz-ai-remaining-usd']).toBe('0.35');

    expect(aiAuthorize).toHaveBeenCalledTimes(1);
    const authzArg = aiAuthorize.mock.calls[0][0];
    expect(authzArg).toMatchObject({ tenantId: 'ten_1', userId: UID, companyId: CID, model: 'm1' });
    expect(typeof authzArg.requestId).toBe('string');

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://gateway.test/v1/chat/completions');
    expect(init.headers.authorization).toBe('Bearer oidc-token');
    const forwarded = JSON.parse(init.body);
    expect(forwarded.max_tokens).toBe(100); // clamped to limits.maxTokensPerRequest

    expect(aiCommit).toHaveBeenCalledTimes(1);
    expect(aiCommit.mock.calls[0][0]).toMatchObject({
      reservationId: 'res_1',
      tenantId: 'ten_1',
      failed: false,
      model: 'm1',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, model: 'm1' },
    });
  });

  it('streams SSE bytes through and commits usage parsed from the final chunk', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"مر"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"حباً"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3,"total_tokens":10}}\n\n',
      'data: [DONE]\n\n',
    ].map((s) => Buffer.from(s, 'utf8'));
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
      body: {
        getReader: () => {
          let i = 0;
          return { read: async () => (i < sse.length ? { done: false, value: new Uint8Array(sse[i++]) } : { done: true, value: undefined }) };
        },
      },
    }));
    const { proxy, aiCommit } = makeProxy({ fetchImpl });
    const { res, out } = makeRes();

    await proxy.handleChat(chatReq({ model: 'm2', stream: true, messages: [{ role: 'user', content: 'hi' }] }), res);

    expect(out.statusCode).toBe(200);
    expect(out.headers['content-type']).toMatch(/text\/event-stream/);
    expect(out.ended).toBe(true);
    expect(Buffer.concat(out.chunks).toString('utf8')).toContain('data: [DONE]');

    const forwarded = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(forwarded.stream_options).toEqual({ include_usage: true });

    expect(aiCommit).toHaveBeenCalledTimes(1);
    expect(aiCommit.mock.calls[0][0]).toMatchObject({
      failed: false,
      usage: { promptTokens: 7, completionTokens: 3, totalTokens: 10, model: 'm2' },
    });
  });

  it('maps gateway errors to 502 and records the failed reservation', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 500,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({ error: { message: 'gateway exploded' } }),
    }));
    const { proxy, aiCommit } = makeProxy({ fetchImpl });
    const { res, out } = makeRes();

    await proxy.handleChat(chatReq({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] }), res);
    expect(out.statusCode).toBe(502);
    expect(out.body.error.code).toBe('gateway_error');
    expect(out.body.error.message).toBe('gateway exploded');
    expect(aiCommit).toHaveBeenCalledWith(expect.objectContaining({ failed: true, usage: null }));
  });

  it('returns 503 when no gateway token is configured', async () => {
    const { proxy } = makeProxy({ env: { MAGHZ_RELAY_SECRET: ENV.MAGHZ_RELAY_SECRET } });
    const { res, out } = makeRes();
    await proxy.handleChat(chatReq({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] }), res);
    expect(out.statusCode).toBe(503);
    expect(out.body.error.code).toBe('ai_gateway_unavailable');
  });
});
