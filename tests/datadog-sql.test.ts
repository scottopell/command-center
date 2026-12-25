import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {claimDataDirectory} from '../packages/backend/src/data-directory-lease.ts';
import {createPupReader, pupCancelled, type PupRead} from '../packages/backend/src/datadog.ts';
import {startServer} from '../packages/backend/src/server.ts';
import {storageNamespace} from '../packages/packs/src/manifest.ts';

const alias = 'fixture-sql', metricsAlias = 'fixture-metrics', site = 'datadoghq.eu';
const token = 'fixture.ddsql-token_123';
const pin = {alias, site, ddsql: true as const};
const oldPin = {alias: metricsAlias, site};
const connection = {alias, site, orgUuid: 'fixture-uuid'};
const input = {query: '  SELECT hostname, 1.25 AS score, TRUE AS healthy FROM dd.hosts  ', from: 1_750_000_021, to: 1_750_000_183, rowLimit: 10};
const metricsInput = {query: 'avg:fixture.requests{*}', from: input.from, to: input.to};
const request = (bounds: unknown = input, org = alias) => ({kind: 'ddsql', alias: org, input: bounds});
const signal = () => new AbortController().signal;
const submitURL = `https://api.${site}/api/v2/ddsql/query/tabular`;
const fetchURL = `${submitURL}/fetch`;
const continuation = 'fixture-cursor/+==';
const nextContinuation = 'fixture-next/+==';
const metricURL = `https://api.${site}/api/v1/query`;
const metricsEnvelope = {status: 'ok', series: []};
const columns = [
  {name: 'hostname', type: 'VARCHAR', values: ['café', 'node-b']},
  {name: 'score', type: 'DECIMAL', values: [1.25, null]},
  {name: 'healthy', type: 'BOOLEAN', values: [true, false]},
];
const session = (org = alias, reportedSite = site) => ({
  org, site: reportedSite, org_uuid: connection.orgUuid, status: 'valid', expires_at: null, has_refresh: true,
  scopes: ['metrics_read', 'timeseries_query'],
});
const sessions = (...data: ReturnType<typeof session>[]) => JSON.stringify({status: 'success', data});
const envelope = (attributes: Record<string, unknown>) => ({
  data: {id: 'fake', type: 'ddsql_query_response', attributes}, meta: {elapsed: 1, request_id: 'fake-request'},
});
const completed = (resultColumns: unknown = columns, flags = {}) => envelope({state: 'completed', columns: resultColumns, ...flags});
const running = (queryId = continuation, flags = {}) => envelope({state: 'running', query_id: queryId, ...flags});
const result = {
  connection, query: input.query, from: input.from, to: input.to,
  columns: columns.map(({name, type}) => ({name, type})), rows: [['café', 1.25, true], ['node-b', null, false]],
};

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return {promise, resolve};
}

type Options = Parameters<typeof createPupReader>[0];
type Call = {url: string; init?: RequestInit; time: number};
function fixture({connections = [pin], runPup, fetch}: Partial<Options> = {}) {
  const commands: {args: string[]; env: NodeJS.ProcessEnv}[] = [], calls: Call[] = [];
  const read = createPupReader({
    connections, environment: {DD_ORG: 'wrong-org', DD_SITE: 'datadoghq.com', DD_ACCESS_TOKEN: 'wrong-token'},
    runPup: async (args, env, abort) => {
      commands.push({args, env});
      return runPup ? runPup(args, env, abort) : args[1] === 'list' ? sessions(session()) : ` ${token}\n`;
    },
    fetch: async (url, init) => {
      calls.push({url: String(url), init, time: performance.now()});
      return fetch ? fetch(url, init) : Response.json(completed());
    },
  });
  return {read, commands, calls};
}

function body(call: Call) {
  assert.equal(typeof call.init?.body, 'string');
  return JSON.parse(call.init!.body as string) as {data: {attributes: {query?: string}}};
}

// REQ-DD-001/002/004/007: only the named, individually granted session can send DDSQL.
test('DDSQL validates the complete request and per-pin grant before invoking Pup', async () => {
  const {read, commands, calls} = fixture({connections: [pin, oldPin]});
  for (const invalid of [
    request({...input, query: ' \n\t '}), request({...input, query: 'SELECT \ud800'}),
    request({...input, from: input.from + 0.5}), request({...input, to: input.from}),
    request({...input, to: input.to * 1000}), request({...input, rowLimit: undefined}),
    request({...input, rowLimit: 0}), request({...input, rowLimit: 10_001}), request({...input, rowLimit: 1.5}),
    request({...input, site: 'datadoghq.com'}), {...request(), fetchUrl: 'https://fixture.invalid/'},
    request(input, '--org'),
  ]) await assert.rejects(read(invalid, signal()), {code: 'validation'});
  for (const org of [metricsAlias, 'fixture-unapproved']) {
    await assert.rejects(read(request(input, org), signal()), {code: 'datadog_connection'});
  }
  assert.deepEqual(commands, []);
  assert.deepEqual(calls, []);

  for (const data of [sessions(), sessions(session(), session()), sessions(session(alias, 'datadoghq.com'))]) {
    const moved = fixture({runPup: async () => data});
    await assert.rejects(moved.read(request(), signal()), {code: 'datadog_connection'});
    assert.deepEqual(moved.commands.map(({args}) => args[1]), ['list']);
    assert.deepEqual(moved.calls, []);
  }
});

test('DDSQL posts the documented envelope and transposes completed columns without leaking metadata', async () => {
  const {read, commands, calls} = fixture();
  assert.deepEqual(await read(request(), signal()), result);
  assert.deepEqual(commands.map(({args}) => args), [['auth', 'list', '--output', 'json'], ['auth', 'token', '--org', alias]]);
  assert.equal(commands[1].env.DD_ORG, alias);
  assert.equal(commands[1].env.DD_SITE, site);
  assert.equal(commands[1].env.DD_ACCESS_TOKEN, undefined);
  assert.deepEqual(calls.map(({url}) => url), [submitURL]);
  const [call] = calls;
  assert.equal(call.init?.method, 'POST');
  assert.equal(call.init?.redirect, 'error');
  assert.deepEqual(Object.fromEntries(new Headers(call.init?.headers)), {
    accept: 'application/json', authorization: `Bearer ${token}`, 'content-type': 'application/json',
  });
  assert.deepEqual(body(call), {data: {type: 'ddsql_query_request', attributes: {
    query: input.query, time: {from_timestamp: input.from * 1000, to_timestamp: input.to * 1000}, row_limit: input.rowLimit,
  }}});

  const empty = fixture({fetch: async () => Response.json(completed(columns.map(col => ({...col, values: []}))))});
  assert.deepEqual(await empty.read(request({...input, rowLimit: 1}), signal()), {...result, rows: []});
});

test('DDSQL polls every second with the latest opaque cursor and the original bearer token', {timeout: 6_000}, async () => {
  const replies = [running(), running(nextContinuation), completed()];
  const {read, commands, calls} = fixture({fetch: async () => Response.json(replies.shift())});
  assert.deepEqual(await read(request(), signal()), result);
  assert.deepEqual(calls.map(({url}) => url), [submitURL, fetchURL, fetchURL]);
  assert.deepEqual(calls.slice(1).map(body), [continuation, nextContinuation].map(query_id => ({
    data: {type: 'ddsql_query_fetch_request', attributes: {query_id}},
  })));
  assert.deepEqual(commands.map(({args}) => args[1]), ['list', 'token']);
  for (const [i, call] of calls.entries()) {
    assert.equal(call.init?.method, 'POST');
    assert.equal(call.init?.redirect, 'error');
    assert.equal(new Headers(call.init?.headers).get('authorization'), `Bearer ${token}`);
    if (i) assert.ok(call.time - calls[i - 1].time >= 950, 'fetch fired before the one-second poll interval');
  }
});

test('DDSQL rejects partial, ambiguous or malformed answers without returning rows or retrying', async () => {
  const privateDetail = `fixture upstream detail: ${token}`;
  for (const [label, response, code] of [
    ['warning', Response.json(completed(columns, {warnings: [privateDetail]})), 'datadog_partial'],
    ['warning while running', Response.json(running(continuation, {warnings: [privateDetail]})), 'datadog_partial'],
    ['partial', Response.json(completed(columns, {partial: true})), 'datadog_partial'],
    ['truncated', Response.json(completed(columns, {truncated: true})), 'datadog_partial'],
    ['HTTP 206', Response.json(completed(), {status: 206}), 'datadog_response'],
    ['Content-Range', Response.json(completed(), {headers: {'Content-Range': 'bytes 0-99/100'}}), 'datadog_response'],
    ['unknown state', Response.json(envelope({state: 'unknown', columns})), 'datadog_response'],
    ['mixed success and error envelope', Response.json({...completed(), errors: [{status: '500', title: privateDetail}]}), 'datadog_response'],
    ['missing running cursor', Response.json(envelope({state: 'running'})), 'datadog_response'],
    ['missing completed columns', Response.json(envelope({state: 'completed'})), 'datadog_response'],
    ['duplicate column', Response.json(completed([columns[0], columns[0]])), 'datadog_response'],
    ['missing column type', Response.json(completed([{name: 'hostname', values: ['node-a']}])), 'datadog_response'],
    ['uneven column lengths', Response.json(completed([columns[0], {...columns[1], values: [1.25]}])), 'datadog_response'],
    ['array cell', Response.json(completed([{name: 'names', type: 'VARCHAR[]', values: [['node-a']]}])), 'datadog_response'],
    ['object cell', Response.json(completed([{name: 'labels', type: 'JSON', values: [{fake: 1}]}])), 'datadog_response'],
    ['unsafe integer', Response.json(completed([{name: 'count', type: 'BIGINT', values: [Number.MAX_SAFE_INTEGER + 1]}])), 'datadog_response'],
  ] as const) {
    const {read, calls} = fixture({fetch: async () => response});
    await assert.rejects(read(request(), signal()), (error: Error & {code: string}) => {
      assert.equal(error.code, code, label);
      assert.ok(!error.message.includes(privateDetail) && !error.message.includes(token), label);
      return true;
    });
    assert.deepEqual(calls.map(({url}) => url), [submitURL], label);
  }
  for (const rowLimit of [1, 2]) {
    const {read, calls} = fixture();
    await assert.rejects(read(request({...input, rowLimit}), signal()), {code: 'datadog_partial'});
    assert.equal(calls.length, 1);
  }
});

test('DDSQL rejects oversized wire and normalized results instead of returning a prefix', async () => {
  const limit = 2 * 1024 * 1024;
  const values = Array.from({length: 512}, () => 'é'.repeat(2_040));
  const resultColumns = [{name: 'hostname', type: 'VARCHAR', values}];
  const wire = () => JSON.stringify(completed(resultColumns));
  values[0] += 'x'.repeat(limit - Buffer.byteLength(wire()) - 64);
  assert.ok(Buffer.byteLength(wire()) < limit);
  assert.ok(Buffer.byteLength(JSON.stringify({...result, columns: [{name: 'hostname', type: 'VARCHAR'}], rows: values.map(v => [v])})) > limit);
  for (const text of [wire(), wire() + ' '.repeat(128)]) {
    const {read, calls} = fixture({fetch: async () => new Response(text)});
    await assert.rejects(read(request({...input, rowLimit: 513}), signal()), {code: 'datadog_response_too_large'});
    assert.equal(calls.length, 1);
  }
});

test('DDSQL does not poll after cancellation, timeout, or a failed fetch', {timeout: 6_000}, async () => {
  const submitted = gate<void>(), abort = new AbortController();
  const cancelled = fixture({fetch: async () => { submitted.resolve(); return Response.json(running()); }});
  const cancelledRead = assert.rejects(cancelled.read(request(), abort.signal), {code: 'datadog_cancelled'});
  await submitted.promise;
  await delay(20); // Let the reader consume the running envelope and begin the poll wait.
  abort.abort(pupCancelled());
  await cancelledRead;
  assert.deepEqual(cancelled.calls.map(({url}) => url), [submitURL]);

  const timed = fixture({fetch: async url => {
    assert.equal(String(url), submitURL, 'the budget must expire before the first poll');
    return Response.json(running());
  }});
  await assert.rejects(timed.read(request(), signal(), performance.now() + 500), {code: 'datadog_timeout'});
  assert.deepEqual(timed.calls.map(({url}) => url), [submitURL]);

  const failed = [
    {response: new Response(null, {status: 429}), code: 'datadog_rate_limited'},
    {response: Response.json(running(nextContinuation, {warnings: ['fixture warning on fetch']})), code: 'datadog_partial'},
  ];
  await Promise.all(failed.map(async ({response, code}) => {
    const {read, calls} = fixture({fetch: async url => String(url) === submitURL ? Response.json(running()) : response});
    await assert.rejects(read(request(), signal()), {code});
    assert.deepEqual(calls.map(({url}) => url), [submitURL, fetchURL]);
  }));
});

const packId = 'test.datadog-sql';
const forHost = (hostname: string) => ({...input, query: `SELECT hostname FROM dd.hosts WHERE hostname = '${hostname}'`});

async function until(ready: () => boolean | Promise<boolean>, description: string) {
  const deadline = Date.now() + 8_000;
  while (!await ready()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`);
    await delay(10);
  }
}

async function makePack(root: string) {
  const source = path.join(root, 'source');
  await fs.cp(new URL('../examples/notes-pack', import.meta.url), source, {recursive: true});
  const manifestPath = path.join(source, 'command-center.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  await fs.writeFile(manifestPath, JSON.stringify({...manifest, id: packId}));
  await fs.appendFile(path.join(source, 'contract.ts'), `
    export const fixtureContract = defineContract('NOTES', {
      ...contract.operations,
      inspect: operation(z.strictObject({alias:z.string(), bounds:z.strictObject({query:z.string(),from:z.number(),to:z.number(),rowLimit:z.number()}), key:z.string().optional()}), z.unknown()),
      metrics: operation(z.strictObject({}), z.unknown()),
      list: operation(z.strictObject({}), z.unknown()),
    });
  `);
  await fs.writeFile(path.join(source, 'worker.ts'), `
    import {AppError,defineWorker,type WorkerContext} from '@command-center/sdk/worker';
    import {fixtureContract} from './contract.ts';
    async function release({kv}:WorkerContext,key:string){
      const deadline=Date.now()+12_000;
      while(!await kv.get('release/'+key)){
        if(Date.now()>=deadline)throw new Error('Fixture gate did not open: '+key);
        await new Promise(resolve=>setTimeout(resolve,10));
      }
    }
    export const notesWorker=defineWorker(fixtureContract,{
      read:async({kv})=>(await kv.list('note/')).map(({key,value})=>({key,text:String(value)})),
      async inspect(ctx,{alias,bounds,key}){
        if(key)await release(ctx,key);
        return (await ctx.datadog?.connection(alias).ddsql?.query(bounds)) ?? null;
      },
      metrics:async ctx=>(await ctx.datadog?.connection(${JSON.stringify(metricsAlias)}).metrics.query(${JSON.stringify(metricsInput)})) ?? null,
      list:async ctx=>(await ctx.datadog?.connections()) ?? null,
      async save(ctx,{text}){
        const key='note/'+text;
        await ctx.kv.put(key,'started');
        const ddsql=ctx.datadog?.connection(${JSON.stringify(alias)}).ddsql;
        if(!ddsql)throw new AppError('fixture_missing','DDSQL missing from the fixture worker');
        let state='completed';
        try{await ddsql.query({...${JSON.stringify(input)},query:"SELECT hostname FROM dd.hosts WHERE hostname = '"+text+"'"});}
        catch(error){
          if(!(error instanceof Error)||!('code' in error)||error.code!=='datadog_cancelled')throw error;
          state='cancelled';
        }
        await ctx.kv.put(key,state);
        await release(ctx,text);
        await ctx.kv.put(key,'finished after '+state);
        return {saved:true as const};
      },
    });
  `);
  return source;
}

function onAbort(abort: AbortSignal | null | undefined): Promise<never> {
  assert.ok(abort);
  return new Promise((_, reject) => {
    if (abort.aborted) reject(abort.reason);
    else abort.addEventListener('abort', () => reject(abort.reason), {once: true});
  });
}

// REQ-DD-005/006/007, REQ-PK-006: real loopback RPC, installed pack, worker IPC and data-directory lease.
// The only external command the reader can run is the synthetic executable below. All provider fetches are injected.
test('DDSQL opt-in, shared queue, and shutdown through the leased private worker', {skip: process.platform !== 'darwin'}, async t => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), 'cc-ddsql-'));
  let host: Awaited<ReturnType<typeof startServer>> | undefined;
  t.after(async () => { try { await host?.close(); } finally { await fs.rm(root, {recursive: true, force: true}); } });
  const directory = path.join(root, 'data'), configFile = path.join(directory, 'mcp-broker.json');
  const source = await makePack(root);
  await fs.mkdir(directory, {mode: 0o700});
  await fs.writeFile(path.join(directory, 'mcp-broker.key'), 'b'.repeat(64), {mode: 0o600});
  const executable = path.join(root, 'pup'), log = path.join(root, 'pup.log');
  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  await fs.writeFile(executable, `#!/bin/sh
    printf '%s\n' "$*" >> ${quote(log)}
    case "$*" in
      'auth list --output json') printf '%s\n' ${quote(sessions(session(), session(metricsAlias)))} ;;
      'auth token --org ${alias}') [ "$DD_ORG" = '${alias}' ] && [ "$DD_SITE" = '${site}' ] && printf '%s\n' '${token}' ;;
      'auth token --org ${metricsAlias}') [ "$DD_ORG" = '${metricsAlias}' ] && [ "$DD_SITE" = '${site}' ] && printf '%s\n' '${token}' ;;
      *) exit 2 ;;
    esac
  `, {mode: 0o700});
  const commandLog = () => fs.readFile(log, 'utf8');
  const calls: Call[] = [], admitted: {request: unknown; signal: AbortSignal}[] = [];
  const defaultReply = async (call: Call) => {
    if (call.url.startsWith(metricURL + '?')) return Response.json(metricsEnvelope);
    assert.equal(call.url, submitURL, 'unexpected fixture HTTP request');
    return Response.json(completed());
  };
  let reply = defaultReply;
  async function start(pupConnections: Options['connections']) {
    await fs.writeFile(configFile, JSON.stringify({
      version: 1, socketPath: path.join(root, 'unused.sock'), privateConsumer: {trustedPack: {id: packId, source}, tools: [], pupConnections},
    }), {mode: 0o600});
    const read = createPupReader({connections: pupConnections, executable, environment: {PATH: root, HOME: root}, fetch: async (url, init) => {
      const call = {url: String(url), init, time: performance.now()};
      calls.push(call);
      return reply(call);
    }});
    const pupRead: PupRead = (request, signal, deadline) => {
      admitted.push({request, signal});
      return read(request, signal, deadline);
    };
    host = await startServer({directory, port: 0, privateTools: true, pupRead});
    return host;
  }
  async function rpc(operation: string, input: unknown = {}, caller?: AbortSignal) {
    const {url, token} = host!.connection;
    const timeout = AbortSignal.timeout(18_000);
    const response = await fetch(url + '/rpc', {
      method: 'POST', headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({function: 'NOTES', operation, input}), signal: caller ? AbortSignal.any([caller, timeout]) : timeout,
    });
    return response.json() as Promise<{ok: boolean; result?: unknown; error?: {code: string}}>;
  }
  const inspect = (bounds = input, org = alias, key?: string, caller?: AbortSignal) => rpc('inspect', {alias: org, bounds, key}, caller);
  const stale = await start([oldPin]);
  await stale.packs.add(source);
  await stale.packs.apply(packId, stale.packs.list().find(pack => pack.id === packId)!.candidate!);
  await t.test('an old pin omits DDSQL but still serves metrics', async () => {
    assert.deepEqual(await inspect(input, metricsAlias), {ok: true, result: null});
    assert.deepEqual(admitted, []);
    assert.deepEqual(await rpc('metrics'), {ok: true, result: {connection: {...connection, alias: metricsAlias}, ...metricsInput, series: []}});
  });
  await stale.close();
  const service = await start([oldPin, pin]);
  const kv = service.store.scoped(storageNamespace(packId, 'notes'));

  await t.test('only the enabled connection exposes DDSQL and the real reader serves it over IPC', async () => {
    const before = admitted.length;
    const commandStart = (await commandLog()).length;
    assert.deepEqual(await inspect(input, metricsAlias), {ok: true, result: null});
    assert.deepEqual(await inspect(), {ok: true, result});
    assert.deepEqual(admitted.slice(before).map(entry => entry.request), [request()]);
    assert.equal((await commandLog()).slice(commandStart), `auth list --output json\nauth token --org ${alias}\n`);
    assert.equal(calls.at(-1)?.url, submitURL);
  });

  await t.test('DDSQL, listing, and metrics share sixteen FIFO waiters; disconnect frees only its own work', async () => {
    const readStart = admitted.length, fetchStart = calls.length;
    const activeAbort = new AbortController(), queuedAbort = new AbortController();
    const activeInput = forHost('disconnect'), queuedInput = forHost('drop-queued');
    reply = async call => call.url === submitURL && body(call).data.attributes.query === activeInput.query ? onAbort(call.init?.signal) : defaultReply(call);
    const disconnected = assert.rejects(rpc('save', {text: 'disconnect'}, activeAbort.signal), {name: 'AbortError'});
    const pending: ReturnType<typeof rpc>[] = [];
    let dropped: Promise<void> | undefined;
    try {
      await until(() => calls.length === fetchStart + 1, 'active DDSQL submit');
      const commandStart = await commandLog();
      dropped = assert.rejects(inspect(queuedInput, alias, undefined, queuedAbort.signal), {name: 'AbortError'});
      await until(() => admitted.length === readStart + 2, 'queued DDSQL');
      pending.push(rpc('list'));
      await until(() => admitted.length === readStart + 3, 'queued session listing');
      pending.push(rpc('metrics'));
      await until(() => admitted.length === readStart + 4, 'queued metrics');
      pending.push(...Array.from({length: 13}, (_, i) => inspect(forHost(`queued-${i}`))));
      await until(() => admitted.length === readStart + 17, 'full shared queue');
      assert.equal((await inspect(forHost('overflow'))).error?.code, 'datadog_busy');
      assert.equal(await commandLog(), commandStart, 'queued and rejected requests must not start Pup');
      queuedAbort.abort();
      await dropped;
      await until(() => admitted[readStart + 1].signal.aborted, 'queued cancellation');
      pending.push(inspect(forHost('replacement')));
      await until(() => admitted.length === readStart + 19, 'replacement waiter');
      assert.equal(calls.length, fetchStart + 1);
      activeAbort.abort();
      await disconnected;
      await until(async () => await kv.get('note/disconnect') === 'cancelled', 'worker observes active DDSQL cancellation');
      assert.equal(calls[fetchStart].init?.signal?.aborted, true);
      assert.ok((await Promise.all(pending)).every(answer => answer.ok));
      const started = calls.slice(fetchStart + 1);
      assert.ok(started[0].url.startsWith(metricURL + '?'), 'metrics must reach fetch before later DDSQL waiters');
      const queuedQueries = started.slice(1).map(call => body(call).data.attributes.query);
      assert.deepEqual([...queuedQueries].sort(), [forHost('replacement'), ...Array.from({length: 13}, (_, i) => forHost(`queued-${i}`))].map(({query}) => query).sort());
      assert.equal(queuedQueries.at(-1), forHost('replacement').query);
      assert.equal(service.runtime.activeHandlers, 1, 'disconnect must not cancel the admitted write');
    } finally {
      activeAbort.abort(); queuedAbort.abort();
      await kv.put('release/disconnect', true);
      await Promise.allSettled([disconnected, dropped, ...pending]);
      reply = defaultReply;
    }
    await until(async () => await kv.get('note/disconnect') === 'finished after cancelled', 'admitted write finishes');
  });

  await t.test('the twenty-second invocation budget includes handler time and time in the reader queue', async t => {
    let now = performance.now();
    t.mock.method(performance, 'now', () => now);
    const hold = gate<Response>(), heldInput = forHost('hold-budget');
    const preRead = inspect(input, alias, 'before-read'), inQueue = inspect(input, alias, 'in-queue');
    const readStart = admitted.length, fetchStart = calls.length;
    let active: ReturnType<typeof inspect> | undefined;
    reply = async call => call.url === submitURL && body(call).data.attributes.query === heldInput.query ? hold.promise : defaultReply(call);
    try {
      await until(() => service.runtime.activeHandlers === 2, 'handlers admitted before reads');
      now += 15_000;
      active = inspect(heldInput);
      await until(() => calls.length === fetchStart + 1, 'later invocation holds the reader');
      await kv.put('release/in-queue', true);
      await until(() => admitted.length === readStart + 2, 'earlier invocation enters the reader queue');
      const commands = await commandLog();
      now += 5_001;
      await kv.put('release/before-read', true);
      assert.equal((await preRead).error?.code, 'datadog_timeout');
      assert.equal(admitted.length, readStart + 2, 'this handler ran out of time before asking Pup');
      hold.resolve(Response.json(completed()));
      assert.deepEqual(await active, {ok: true, result: {...result, query: heldInput.query}});
      assert.equal((await inQueue).error?.code, 'datadog_timeout');
      assert.equal(await commandLog(), commands, 'expired waiter must not start Pup');
      assert.equal(calls.length, fetchStart + 1);
    } finally {
      await kv.put('release/before-read', true);
      await kv.put('release/in-queue', true);
      hold.resolve(Response.json(completed()));
      await Promise.allSettled([preRead, inQueue, active]);
      reply = defaultReply;
    }
  });

  // Only fixed phase names and elapsed milliseconds. The forced-close test
  // mocks performance.now(), so measure scheduling independently of that clock.
  function closeTrace(label: string) {
    const begin = process.hrtime.bigint(), wall = Date.now();
    const elapsed = () => Number((process.hrtime.bigint() - begin) / 1_000_000n);
    const phases: string[] = [];
    let last = 0, maxGap = 0;
    const sample = () => {
      const now = elapsed();
      maxGap = Math.max(maxGap, now - last);
      last = now;
    };
    const timer = setInterval(sample, 100);
    timer.unref();
    return {
      mark(name: string) { phases.push(`${name}:${elapsed()}`); },
      finish() {
        clearInterval(timer);
        sample();
        console.info(`DDSQL ${label} ms ${phases.join(' ')} total:${last} wall:${Date.now() - wall} maxGap:${maxGap}`);
      },
    };
  }

  await t.test('real close keeps the lease and lets an admitted DDSQL poll and write finish', async t => {
    const trace = closeTrace('graceful');
    t.after(() => trace.finish());
    const fetchStart = calls.length, submit = gate<Response>(), completion = gate<Response>();
    reply = async call => {
      trace.mark(call.url === submitURL ? 'submit' : 'poll');
      call.init?.signal?.addEventListener('abort', () => trace.mark('fetch-abort'), {once: true});
      if (call.url === submitURL) return submit.promise;
      assert.equal(call.url, fetchURL);
      return completion.promise;
    };
    const pending = rpc('save', {text: 'close'});
    const settled = Promise.allSettled([pending]);
    void settled.then(() => trace.mark('rpc-settled'));
    const checkLease = async () => (await claimDataDirectory(directory)).close();
    let closing: Promise<void> | undefined;
    const failures: unknown[] = [];
    try {
      await until(() => calls.length === fetchStart + 1, 'DDSQL submit before close');
      trace.mark('close');
      closing = service.close();
      await until(() => !service.runtime.admissionOpen, 'shutdown closes admission');
      trace.mark('lease-probe');
      await assert.rejects(checkLease(), {code: 'data_directory_busy'});
      trace.mark('lease-busy');
      // Release the submit response only after admission closes. The poll must start during drain.
      submit.resolve(Response.json(running()));
      await until(() => calls.length === fetchStart + 2, 'admitted DDSQL poll during close');
      assert.deepEqual(calls.slice(fetchStart).map(call => call.url), [submitURL, fetchURL]);
      assert.equal(calls[fetchStart + 1].init?.signal?.aborted, false);
      completion.resolve(Response.json(completed()));
      await until(async () => await kv.get('note/close') === 'completed', 'worker completes its DDSQL read while closing');
      assert.equal(service.runtime.activeHandlers, 1);
      await assert.rejects(checkLease(), {code: 'data_directory_busy'});
    } catch (error) {
      trace.mark('assertion-failed');
      failures.push(error);
    } finally {
      submit.resolve(Response.json(running()));
      completion.resolve(Response.json(completed()));
      // A late cleanup write can fail after drain. Keep the original assertion too,
      // and always finish this server before the forced-close case starts another.
      try { await kv.put('release/close', true); } catch (error) { failures.push(error); }
      try { await (closing ?? service.close()); } catch (error) { failures.push(error); }
      await settled;
      reply = defaultReply;
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, 'DDSQL graceful close and teardown failed');
    assert.deepEqual(await pending, {ok: true, result: {saved: true}});
    await checkLease();
  });

  // A failed child test does not stop the parent. Never reuse the closed service.
  const restarted = await start([oldPin, pin]);
  await t.test('both admitted writes survive restart', async () => {
    assert.deepEqual(await rpc('read'), {ok: true, result: [
      {key: 'note/close', text: 'finished after completed'}, {key: 'note/disconnect', text: 'finished after cancelled'},
    ]});
  });

  await t.test('after the close drain deadline, the worker and its active DDSQL fetch are stopped', async t => {
    const trace = closeTrace('forced');
    t.after(() => trace.finish());
    const fetchStart = calls.length;
    let now = performance.now();
    t.mock.method(performance, 'now', () => now);
    reply = async call => {
      trace.mark(call.url === submitURL ? 'submit' : 'poll');
      call.init?.signal?.addEventListener('abort', () => trace.mark('fetch-abort'), {once: true});
      if (call.url === submitURL) return Response.json(running());
      assert.equal(call.url, fetchURL);
      return onAbort(call.init?.signal);
    };
    const pending = rpc('save', {text: 'force-close'});
    const settled = Promise.allSettled([pending]);
    void settled.then(() => trace.mark('rpc-settled'));
    let closing: Promise<void> | undefined;
    try {
      await until(() => calls.length === fetchStart + 2, 'DDSQL continuation fetch before forced close');
      const poll = calls[fetchStart + 1];
      assert.equal(poll.url, fetchURL);
      trace.mark('close');
      closing = restarted.close();
      await until(() => !restarted.runtime.admissionOpen, 'shutdown closes admission');
      now += 30_001;
      trace.mark('advance');
      assert.equal((await pending).error?.code, 'outcome_unknown');
      assert.equal(poll.init?.signal?.aborted, true);
      assert.equal(poll.init?.signal?.reason.code, 'datadog_cancelled');
    } finally {
      closing ??= restarted.close();
      await until(() => !restarted.runtime.admissionOpen, 'shutdown closes admission');
      now += 30_001;
      await Promise.all([closing, settled]);
      reply = defaultReply;
    }
    await (await claimDataDirectory(directory)).close();
  });
});
