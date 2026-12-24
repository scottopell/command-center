import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createPupReader, pupCancelled, pupTimedOut} from '../packages/backend/src/datadog.ts';

const alias = 'metrics-eu';
const token = 'fake.token_123';
const input = {
  query: '  avg:system.cpu.user{env:prod,service:café} by {host}.rollup(avg, 60) + 2 * sum:demo{label:a&b=c#d?}  ',
  from: 1_700_000_000,
  to: 1_700_000_120,
};
const query = (org = alias, expression = input.query) => ({kind: 'query', alias: org, input: {...input, query: expression}});
const connections = {kind: 'connections'};
const signal = () => new AbortController().signal;
const session = (overrides: Record<string, unknown> = {}) => ({
  org: alias, site: 'datadoghq.eu', org_uuid: 'fixture-uuid', status: 'valid', expires_at: null,
  has_refresh: true, scopes: ['metrics_read'], ...overrides,
});
const sessions = (...data: ReturnType<typeof session>[]) => JSON.stringify({status: 'success', data});
const empty = {status: 'ok', series: []};
const pointlist = [[1_700_000_000_000, 1.25], [1_700_000_060_000, null], [1_700_000_120_000, 0]];
const smallSeries = {metric: 'system.cpu.user', pointlist, length: pointlist.length};
const fixtureResponse = () => Response.json(empty);

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return {promise, resolve};
}

type Options = Parameters<typeof createPupReader>[0];
const pin = (alias: string, site = 'datadoghq.eu') => ({alias, site});
function fixture({environment = {}, runPup, fetch, connections = [pin(alias)]}: Partial<Options> = {}) {
  const commands: {args: string[]; env: NodeJS.ProcessEnv}[] = [];
  const requests: {url: URL; init?: RequestInit}[] = [];
  const read = createPupReader({
    environment,
    connections,
    runPup: async (args, env, abort) => {
      commands.push({args, env});
      if (runPup) return runPup(args, env, abort);
      return args[1] === 'list' ? sessions(session()) : ` ${token}\n`;
    },
    fetch: async (url, init) => {
      requests.push({url: new URL(String(url)), init});
      return fetch ? fetch(url, init) : fixtureResponse();
    },
  });
  return {read, commands, requests};
}

test('Pup lists only approved named sessions and routes one exact alias with clean environments', async () => {
  const clean = {
    HOME: '/fixture/home', USER: 'fixture', LANG: 'en_US.UTF-8', XDG_CONFIG_HOME: '/fixture/xdg',
    DD_TOKEN_STORAGE: 'file', PUP_CONFIG_DIR: '/fixture/pup',
  };
  const {read, commands, requests} = fixture({
    connections: [pin(alias), pin('sample-us', 'datadoghq.com'), pin('unavailable'), pin('ambiguous'), pin('moved')],
    environment: {...clean, PATH: '/fixture/bin', DD_ORG: 'wrong-org', DD_SITE: 'datadoghq.com', DD_API_KEY: 'fixture-api-key',
      DD_APP_KEY: 'fixture-app-key', DD_ACCESS_TOKEN: 'fixture-access-token', PUP_OUTPUT: 'yaml', HTTPS_PROXY: 'http://fixture.invalid', NODE_OPTIONS: '--fixture'},
    runPup: async args => args[1] === 'list' ? sessions(
      session({org: null}), session({org: '__default__'}), session({org: 'sample-us', site: 'datadoghq.com', status: 'expired', expires_at: '2020-01-01T00:00:00Z'}),
      session({org: 'unavailable', status: 'no token', org_uuid: null, has_refresh: false}),
      session({org: 'unapproved'}), session({org: 'moved', site: 'datadoghq.com'}),
      session({org: 'ambiguous'}), session({org: 'ambiguous', site: 'datadoghq.com'}),
      session({org_uuid: null, access_token: 'fixture-not-public'}),
    ) : `${token}\n`,
  });
  const cleanWithPath = {...clean, PATH: '/fixture/bin:/opt/homebrew/bin:/usr/local/bin'};
  const listing = {args: ['auth', 'list', '--output', 'json'], env: {...cleanWithPath, DD_ACCESS_TOKEN: 'cc-session-list-only', DD_SITE: 'datadoghq.com'}};
  assert.deepEqual(await read(connections, signal()), [
    {alias: 'sample-us', site: 'datadoghq.com', orgUuid: 'fixture-uuid', status: 'expired', expiresAt: '2020-01-01T00:00:00Z', hasRefresh: true, scopes: ['metrics_read']},
    {alias: 'unavailable', site: 'datadoghq.eu', orgUuid: null, status: 'no_token', expiresAt: null, hasRefresh: false, scopes: ['metrics_read']},
    {alias, site: 'datadoghq.eu', orgUuid: null, status: 'valid', expiresAt: null, hasRefresh: true, scopes: ['metrics_read']},
  ]);
  assert.deepEqual(commands, [listing]);
  assert.equal(requests.length, 0);

  assert.deepEqual(await read(query(), signal()), {connection: {alias, site: 'datadoghq.eu', orgUuid: null}, ...input, series: []});
  assert.deepEqual(commands.slice(1), [
    listing,
    {args: ['auth', 'token', '--org', alias], env: {...cleanWithPath, DD_ORG: alias, DD_SITE: 'datadoghq.eu'}},
  ]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.origin, 'https://api.datadoghq.eu');
});

test('unapproved aliases never run Pup; an approved alias cannot move sites', async () => {
  const {read, commands, requests} = fixture({runPup: async () => sessions(session({site: 'datadoghq.com'}))});
  await assert.rejects(read(query('unapproved'), signal()), {code: 'datadog_connection'});
  assert.equal(commands.length, 0);
  await assert.rejects(read(query(), signal()), {code: 'datadog_connection'});
  assert.deepEqual(commands.map(({args}) => args[1]), ['list']);
  assert.equal(requests.length, 0);
});

test('v1 GET sends the complete expression and maps milliseconds, null points, and empty metadata', async () => {
  const {read, requests} = fixture({fetch: async () => Response.json({
    status: 'ok', partial: false, truncated: false,
    series: [
      {...smallSeries, scope: 'host:a', tag_set: ['host:a', 'env:prod'], interval: 60_000, expression: 'fixture.a', query_index: 0},
      {pointlist: [], interval: null, expression: 'fixture.b', query_index: 1}, {pointlist: []},
    ],
  })});
  const abort = signal();
  assert.deepEqual(await read(query(), abort), {
    connection: {alias, site: 'datadoghq.eu', orgUuid: 'fixture-uuid'}, ...input,
    series: [
      {metric: 'system.cpu.user', scope: 'host:a', tags: ['host:a', 'env:prod'], points: pointlist, interval: 60_000, expression: 'fixture.a', queryIndex: 0},
      {metric: '', scope: '', tags: [], points: [], interval: null, expression: 'fixture.b', queryIndex: 1},
      {metric: '', scope: '', tags: [], points: [], interval: null},
    ],
  });
  assert.equal(requests.length, 1);
  const [{url, init}] = requests;
  assert.equal(url.pathname, '/api/v1/query');
  assert.deepEqual(Object.fromEntries(url.searchParams), {query: input.query, from: String(input.from), to: String(input.to)});
  assert.equal(url.searchParams.size, 3);
  assert.equal(url.hash, '');
  assert.deepEqual({method: init?.method, redirect: init?.redirect, body: init?.body}, {method: 'GET', redirect: 'error', body: undefined});
  const headers = new Headers(init?.headers);
  assert.deepEqual(Object.fromEntries(headers), {accept: 'application/json', authorization: `Bearer ${token}`});
  assert.equal(init?.signal?.aborted, false);
});

test('Pup rejects invalid selectors, queries, and ranges before any process or HTTP call', async () => {
  const {read, commands, requests} = fixture();
  const invalid = [
    {kind: 'logs'}, {...connections, org: alias}, {...query(), alias: undefined},
    query(''), query('   '), query('--org'), query('metrics\0eu'), query('metrics\neu'), query('a'.repeat(129)),
    query(alias, ''), query(alias, ' \n\t '), query(alias, 'a'.repeat(32_001)), query(alias, 'invalid \ud800'),
    {...query(), input: {...input, from: -1}}, {...query(), input: {...input, from: input.from + 0.5}},
    {...query(), input: {...input, from: input.to}}, {...query(), input: {...input, to: input.from - 1}},
    {...query(), input: {...input, to: input.to * 1000}}, {...query(), input: {...input, to: Infinity}},
    {...query(), input: {...input, from: String(input.from)}}, {...query(), input: {...input, site: 'datadoghq.com'}},
  ];
  for (const [i, bad] of invalid.entries()) await assert.rejects(read(bad, signal()), {code: 'validation'}, `invalid case ${i + 1}`);
  assert.equal(commands.length, 0);
  assert.equal(requests.length, 0);
});

test('missing, ambiguous, malformed, or untrusted sessions never reach token acquisition', async () => {
  for (const output of [sessions(), sessions(session({org: null})), sessions(session({org: alias.toUpperCase()})),
    sessions(session(), session()), sessions(session({site: 'datadoghq.eu.fixture.invalid'})), 'not JSON']) {
    const {read, commands, requests} = fixture({runPup: async () => output});
    await assert.rejects(read(query(), signal()), {code: 'datadog_connection'});
    assert.deepEqual(commands.map(({args}) => args[1]), ['list']);
    assert.equal(requests.length, 0);
  }
});

test('Pup process and token failures do not disclose private output or reach HTTP', async () => {
  const privateOutput = 'fixture-token-do-not-return';
  for (const [runPup, code, expectedCommands] of [
    [async () => { throw Object.assign(new Error(privateOutput), {code: 'ENOENT'}); }, 'datadog_unavailable', ['list']],
    [async () => { throw new Error(privateOutput); }, 'datadog_auth_required', ['list']],
    [async () => sessions(session({unused: '界'.repeat(180_000)})), 'datadog_auth_required', ['list']],
    [async (args: string[]) => args[1] === 'list' ? sessions(session()) : `${privateOutput}\nother`, 'datadog_auth_required', ['list', 'token']],
    [async (args: string[]) => args[1] === 'list' ? sessions(session()) : 'a'.repeat(16_385), 'datadog_auth_required', ['list', 'token']],
  ] as const) {
    const {read, commands, requests} = fixture({runPup});
    await assert.rejects(read(query(), signal()), (error: Error & {code: string}) => {
      assert.equal(error.code, code);
      assert.ok(!error.message.includes(privateOutput));
      return true;
    });
    assert.deepEqual(commands.map(({args}) => args[1]), expectedCommands);
    assert.equal(requests.length, 0);
  }
});

test('HTTP errors (including partial content) cancel the body and never retry', async () => {
  for (const [status, code] of [
    [400, 'datadog_query'], [401, 'datadog_auth_required'], [403, 'datadog_forbidden'],
    [414, 'datadog_query'], [429, 'datadog_rate_limited'], [503, 'datadog_unavailable'], [206, 'datadog_response'],
  ] as const) {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start: controller => controller.enqueue(new TextEncoder().encode(JSON.stringify(empty))),
      pull: controller => controller.close(),
      cancel: () => { cancelled = true; },
    });
    const {read, commands, requests} = fixture({fetch: async () => new Response(body, {status})});
    await assert.rejects(read(query(), signal()), {code}, `HTTP ${status}`);
    assert.ok(cancelled, `HTTP ${status} body not cancelled`);
    assert.equal(commands.length, 2);
    assert.equal(requests.length, 1);
  }

  const {read, requests} = fixture({fetch: async () => { throw new Error(`private upstream URL with ${token}`); }});
  await assert.rejects(read(query(), signal()), (error: Error & {code: string}) => {
    assert.equal(error.code, 'datadog_unavailable');
    assert.ok(!error.message.includes(token));
    return true;
  });
  assert.equal(requests.length, 1);
});

test('bad envelopes, malformed series, and invalid UTF-8 reject the whole response', async () => {
  const complete = {status: 'ok', series: [smallSeries]};
  const malformedUTF8 = Buffer.concat([
    Buffer.from('{"status":"ok","series":[{"pointlist":[],"metric":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}]}'),
  ]);
  for (const [label, response] of [
    ['no body', new Response(null)], ['invalid JSON', new Response('{')], ['invalid UTF-8', new Response(malformedUTF8)],
    ['wrong length', Response.json(complete, {headers: {'content-length': '1024'}})],
    ['body ended early', new Response(new ReadableStream({
      pull: controller => controller.error(new Error('fixture stream dropped')),
    }))],
    ['partial', Response.json({...complete, partial: true})], ['truncated', Response.json({...complete, truncated: true})],
    ['content range', Response.json(complete, {headers: {'content-range': 'bytes 0-999/1000'}})],
    ['echoed credentials', Response.json({...complete, series: [{...smallSeries, tag_set: [`unexpected:${token}`]}]})],
    ['error field', Response.json({...complete, error: 'fixture detail'})],
    ['error list', Response.json({...complete, errors: ['fixture detail']})],
    ['invalid error list', Response.json({...complete, errors: {message: 'fixture detail'}})],
    ['point count mismatch', Response.json({status: 'ok', series: [smallSeries, {...smallSeries, length: 4}]})],
    ['invalid point value', Response.json({status: 'ok', series: [smallSeries, {pointlist: [[1_700_000_000_000, 'bad']]}]})],
  ] as const) {
    const {read, requests} = fixture({fetch: async () => response});
    await assert.rejects(read(query(), signal()), {code: 'datadog_response'}, label);
    assert.equal(requests.length, 1);
  }
  const {read} = fixture({fetch: async () => Response.json({status: 'error', series: [smallSeries], errors: ['fixture detail']})});
  await assert.rejects(read(query(), signal()), {code: 'datadog_query'});
});

test('wire and projected metrics results cap bytes without returning partial data', async () => {
  const limit = 2 * 1024 * 1024;
  for (const declaredOversize of [true, false]) {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        if (declaredOversize) controller.enqueue(new Uint8Array(1));
        else for (let i = 0; i <= 9; i++) controller.enqueue(new Uint8Array(256 * 1024));
      },
      pull: controller => controller.close(),
      cancel: () => { cancelled = true; },
    });
    const headers = declaredOversize ? {'content-length': String(limit + 1)} : undefined;
    const {read, requests} = fixture({fetch: async () => new Response(body, {headers})});
    await assert.rejects(read(query(), signal()), {code: 'datadog_response_too_large'});
    assert.ok(cancelled, declaredOversize ? 'declared length' : 'streamed bytes');
    assert.equal(requests.length, 1);
  }
  const body = JSON.stringify({status: 'ok', series: Array.from({length: 40_000}, () => ({pointlist: []}))});
  assert.ok(Buffer.byteLength(body) < limit);
  const {read} = fixture({fetch: async () => new Response(body)});
  await assert.rejects(read(query(), signal()), {code: 'datadog_response_too_large'});
});

test('list and query share one active read and sixteen waiters, FIFO; aborted waiters make room without running', {timeout: 5_000}, async () => {
  const started = gate<void>(), release = gate<Response>();
  const aliases = Array.from({length: 13}, (_, i) => `queued-${i}`);
  const rows = ['active', 'cancelled', 'expired', 'overflow', 'replacement', ...aliases].map(org => session({org}));
  const {read, commands, requests} = fixture({
    connections: rows.map(({org}) => pin(org!)),
    runPup: async ([,step]) => step === 'list' ? sessions(...rows) : token,
    fetch: async () => {
      if (requests.length !== 1) return fixtureResponse();
      started.resolve();
      return release.promise;
    },
  });
  const active = read(query('active'), signal());
  await started.promise;
  const cancelled = new AbortController(), expired = new AbortController();
  const onCancel = assert.rejects(read(query('cancelled'), cancelled.signal), {code: 'datadog_cancelled'});
  const onExpire = assert.rejects(read(query('expired'), expired.signal), {code: 'datadog_timeout'});
  const queued = [read(connections, signal()), ...aliases.map(org => read(query(org), signal()))];
  try {
    await assert.rejects(read(query('overflow'), signal()), {code: 'datadog_busy'});
    assert.deepEqual(commands.map(({args}) => args[1]), ['list', 'token']);
    assert.equal(requests.length, 1);
    cancelled.abort(pupCancelled());
    expired.abort(pupTimedOut());
    await Promise.all([onCancel, onExpire]);
    queued.push(read(query('replacement'), signal()));
  } finally {
    cancelled.abort(pupCancelled());
    expired.abort(pupTimedOut());
    release.resolve(fixtureResponse());
    await Promise.allSettled([active, onCancel, onExpire, ...queued]);
  }
  const [listed] = await Promise.all(queued);
  assert.ok(Array.isArray(listed));
  assert.deepEqual(commands.map(({args}) => [args[1], args.at(-1)]), [
    ['list', 'json'], ['token', 'active'], ['list', 'json'],
    ...[...aliases, 'replacement'].flatMap(org => [['list', 'json'], ['token', org]]),
  ]);
  assert.equal(requests.length, 2 + aliases.length);
});

test('cancellation before token and timeout before fetch prevent the next step without releasing the slot early', {timeout: 5_000}, async () => {
  for (const [stopAt, reason] of [['list', pupCancelled()], ['token', pupTimedOut()]] as const) {
    const entered = gate<void>(), release = gate<void>();
    const abort = new AbortController();
    const {read, commands, requests} = fixture({connections: [pin('active'), pin('next')], runPup: async args => {
      const step = args[1];
      if (step === stopAt && commands.length === (step === 'list' ? 1 : 2)) {
        entered.resolve();
        await release.promise; // Simulate execFile still reaping the process after abort.
      }
      return step === 'list' ? sessions(session({org:'active'}), session({org:'next'})) : token;
    }});
    const active = assert.rejects(read(query('active'), abort.signal), {code: reason.code});
    await entered.promise;
    const next = read(query('next'), signal());
    try {
      abort.abort(reason);
      await delay(0);
      assert.deepEqual(commands.map(({args}) => args[1]), stopAt === 'list' ? ['list'] : ['list', 'token']);
      assert.equal(requests.length, 0);
    } finally {
      release.resolve();
      await Promise.all([active, next]);
    }
    assert.deepEqual(commands.map(({args}) => [args[1], args.at(-1)]), [
      ['list', 'json'], ...(stopAt === 'token' ? [['token', 'active']] : []), ['list', 'json'], ['token', 'next'],
    ]);
    assert.equal(requests.length, 1);
  }
});

test('cancelling a read aborts fetch and discards an in-flight response body', {timeout: 5_000}, async () => {
  const reading = gate<void>();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start: controller => controller.enqueue(new TextEncoder().encode('{"status":"ok","series":[')),
    pull: () => reading.resolve(),
    cancel: () => { cancelled = true; },
  });
  const {read, requests} = fixture({fetch: async () => new Response(body)});
  const abort = new AbortController();
  const result = assert.rejects(read(query(), abort.signal), {code: 'datadog_cancelled'});
  await reading.promise;
  abort.abort(pupCancelled());
  await result;
  assert.equal(requests[0].init?.signal?.aborted, true);
  assert.ok(cancelled);
});

test('native Pup runner terminates and reaps the fixture executable on abort', {skip: process.platform === 'win32'}, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cc-pup-fixture-'));
  const abort = new AbortController();
  let settled: Promise<void> | undefined;
  try {
    const pidFile = path.join(directory, 'ready');
    const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
    const script = `
      import {renameSync, writeFileSync} from 'node:fs';
      const args = process.argv.slice(1);
      if (args.join(' ') !== 'auth list --output json') process.exit(2);
      writeFileSync(${JSON.stringify(pidFile + '.tmp')}, String(process.pid));
      renameSync(${JSON.stringify(pidFile + '.tmp')}, ${JSON.stringify(pidFile)});
      setTimeout(() => process.exit(3), 10_000);
    `;
    const executable = path.join(directory, 'pup');
    assert.ok(!directory.includes(path.delimiter), 'fixture directory must be a single PATH entry');
    const environment = {PATH: directory, HOME: directory};
    await writeFile(executable, `#!/bin/sh\n[ "$1" = --fixture-check ] && exit 0\nexec ${shellQuote(process.execPath)} --input-type=module -e ${shellQuote(script)} -- "$@"\n`, {mode: 0o700});
    await new Promise<void>((resolve, reject) => {
      execFile(executable, ['--fixture-check'], {env: environment}, error => error ? reject(error) : resolve());
    });
    let fetched = false;
    const read = createPupReader({connections: [pin(alias)], environment, executable, fetch: async () => {
      fetched = true;
      return fixtureResponse();
    }});
    const result = read(query(), abort.signal);
    settled = result.then(() => {}, () => {});
    const deadline = performance.now() + 5_000;
    let pid: number;
    for (;;) {
      try { pid = Number(await readFile(pidFile, 'utf8')); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        assert.ok(performance.now() < deadline, 'fixture Pup did not start');
        await delay(10);
      }
    }
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.doesNotThrow(() => process.kill(pid, 0));
    const cancelled = assert.rejects(result, {code: 'datadog_cancelled'});
    abort.abort(pupCancelled());
    await cancelled;
    assert.throws(() => process.kill(pid, 0), {code: 'ESRCH'});
    assert.equal(fetched, false);
  } finally {
    abort.abort(pupCancelled());
    await settled;
    await rm(directory, {recursive: true, force: true});
  }
});
