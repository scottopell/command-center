import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { API_EPOCH, epochError } from '../packages/packs/src/runtime-contract.ts';
import { defineContract, operation } from '../packages/sdk/src/contracts.ts';
import { z } from 'zod';
import { inspectFunction } from '../scripts/check-function-boundaries.mjs';
// REQ-FF-006: reject common ways to accidentally retain big payloads across launches.
test('function source guard rejects retained mutable state and globals',()=>{
  for(const source of ['let blob;','const cache = new Map();','const draft = {};','function View(){window.blob = result;}','globalThis.blob = data;'])assert.ok(inspectFunction(source).length);
  assert.deepEqual(inspectFunction('const code = "DRQS"; function View(){const [data,setData]=useState(null);} export const drqs=defineFunction({});'),[]);
});

// REQ-QL-010: declarations are module metadata, not an exception for invocation state.
test('function source guard allows query declarations but not query caches or controller state', () => {
  assert.deepEqual(inspectFunction(`
    import {defineQuery, text} from '@command-center/sdk/queries';
    import {contract} from './contract.ts';
    const detail = defineQuery({operation: [contract, 'get'], label: 'Record'});
    const list = defineQuery({operation: [contract, 'list'], label: 'Records',
      filters: {search: text({label: 'Search'})}, toInput: filters => ({search: filters.search})});
  `), []);
  for (const source of [
    'const cache = new QueryClient();',
    'const filters = new FilterController(fields);',
    'const data = makeQueryCache();',
    "let query = defineQuery({operation: [contract, 'get'], label: 'Record'});",
  ]) assert.ok(inspectFunction(source).length, source);
});

// Resolve the package's real public specifiers from within the SDK, even when a worktree
// finds npm dependencies in a parent checkout. Bundle JSX for Node; no renderer is used.
async function publicQueryExports() {
  const result = await build({
    stdin: {
      contents: `export * as sdk from '@command-center/sdk'; export * as queries from '@command-center/sdk/queries';`,
      resolveDir: fileURLToPath(new URL('../packages/sdk/', import.meta.url)),
      sourcefile: 'query-public-boundary.ts',
    },
    bundle: true, platform: 'node', format: 'esm', write: false,
  });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64')) as Promise<{
    sdk: typeof import('../packages/sdk/src/index.ts');
    queries: typeof import('../packages/sdk/src/queries.tsx');
  }>;
}

// REQ-QL-010: introducing framework controls must not replace the legacy query surface.
test('epoch 1 adds public data queries while retaining the same legacy query exports', async () => {
  const {sdk, queries} = await publicQueryExports();
  assert.equal(API_EPOCH, 1);
  assert.equal(epochError(1), undefined);
  for (const name of [
    'defineQuery', 'useDataQuery', 'QueryContent', 'QueryStatus', 'FilterBar', 'text', 'choice', 'toggle', 'dateRange',
    'useWorkerQuery', 'useWorkerMutation', 'InvocationQueries', 'InvocationQueryProvider', 'EntryQueryProvider', 'WorkerMutationHandle',
  ] as const) {
    assert.equal(typeof queries[name], 'function', name);
    assert.equal(sdk[name], queries[name], name);
  }
  assert.equal(typeof sdk.Link, 'function', 'Link');
  assert.equal(typeof sdk.useOpenExternal, 'function', 'useOpenExternal');
  assert.equal(typeof sdk.useOpenBrowser, 'function', 'useOpenBrowser');
  assert.equal(Object.hasOwn(queries, 'FilterController'), false);
  assert.equal(Object.hasOwn(queries, 'useOperationQuery'), false);
});

test('public query declarations freeze metadata and reject invalid operation or page bounds', async () => {
  const {queries: {defineQuery, text}} = await publicQueryExports();
  const contract = defineContract('QUERYTEST', {
    list: operation(z.strictObject({search: z.string()}), z.array(z.string())),
    save: operation(z.string(), z.boolean(), true),
  });
  const regular = defineQuery({operation: [contract, 'list'], label: 'Records'});
  assert.ok(Object.isFrozen(regular));
  assert.ok(Object.isFrozen(regular.operation));
  assert.equal(Reflect.set(regular.operation, 1, 'save'), false);
  const fields = {search: text({label: 'Search'})};
  const filtered = defineQuery({operation: [contract, 'list'], label: 'Records', filters: fields,
    toInput: ({search}) => ({search}), pageSize: 10});
  assert.ok(Object.isFrozen(filtered.filters));
  assert.notEqual(filtered.filters, fields);
  for (const op of ['save', 'unknown', 'toString']) {
    assert.throws(() => defineQuery({operation: [contract, op as 'list'], label: 'Invalid'}), /registered read/i);
  }
  for (const pageSize of [0, -1, 1.5, Infinity, 10_001]) {
    assert.throws(() => defineQuery({...filtered, pageSize}), /page size/i);
  }
});
