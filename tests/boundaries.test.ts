import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { API_EPOCH, epochError } from '../packages/packs/src/runtime-contract.ts';
import { runtimeImports } from '../packages/packs/src/runtime-build.ts';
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
async function publicSdkExports() {
  const result = await build({
    stdin: {
      contents: `
        export * as sdk from '@command-center/sdk';
        export * as framework from '@command-center/sdk/framework';
        export * as runtime from '@command-center/sdk/runtime';
        export * as queries from '@command-center/sdk/queries';`,
      resolveDir: fileURLToPath(new URL('../packages/sdk/', import.meta.url)),
      sourcefile: 'sdk-public-boundary.ts',
    },
    bundle: true, platform: 'node', format: 'esm', write: false,
  });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64')) as Promise<{
    sdk: typeof import('../packages/sdk/src/index.ts');
    framework: typeof import('../packages/sdk/src/framework.tsx');
    runtime: typeof import('../packages/sdk/src/framework.tsx');
    queries: typeof import('../packages/sdk/src/queries.tsx');
  }>;
}

// REQ-QL-010: introducing framework controls must not replace the legacy query surface.
test('epoch 1 adds public data queries while retaining the same legacy query exports', async () => {
  const {sdk, queries} = await publicSdkExports();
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

test('bundled reader controls are not in the public SDK or its framework and runtime aliases', async () => {
  const {sdk, framework, runtime} = await publicSdkExports();
  for (const [name, namespace] of Object.entries({sdk, framework, runtime})) {
    assert.equal(Object.hasOwn(namespace, 'useReadingControls'), false, name);
    assert.equal(Object.hasOwn(namespace, 'ReadingControlsContext'), false, name);
  }
  const require = createRequire(new URL('../packages/sdk/package.json', import.meta.url));
  assert.throws(() => require.resolve('@command-center/sdk/reading-controls'), {code:'ERR_PACKAGE_PATH_NOT_EXPORTED'});
  await assert.rejects(build({
    stdin: {contents: `import '@command-center/runtime/builtin-reading';`},
    bundle: true, write: false, logLevel: 'silent', plugins: [runtimeImports()],
  }), /Unsupported host-provided module/);
});

test('public query declarations freeze metadata and reject invalid operation or page bounds', async () => {
  const {queries: {defineQuery, text}} = await publicSdkExports();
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
