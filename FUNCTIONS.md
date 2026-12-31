# Author a function pack

A pack is a source folder with `command-center.json`. Git is optional. CommandCenter snapshots the folder, type-checks it with its pinned SDK/compiler, and builds per-function browser assets and a worker module. No Swift build belongs in a pack. Start with [the NOTES example](examples/notes-pack/command-center.json).

Built-in functions and installed packs use minified browser JavaScript and CSS with separate source maps. Function artifacts contain application code and references to local host modules; the SDK, React and query providers are supplied by CC, with one identity per document. Worker SDK imports resolve through the host's local runtime too. No runtime modules come from the network. Worker bundles remain unminified.

```json
{
  "id": "example.notes",
  "apiEpoch": 1,
  "functions": [{
    "id": "notes", "mnemonic": "NOTES", "title": "Personal notes",
    "ui": "ui.tsx", "uiExport": "notes",
    "worker": "worker.ts", "workerExport": "notesWorker"
  }]
}
```

Pack and function IDs are permanent storage identities. A mnemonic is a globally unique launch label. Duplicate providers are rejected; there are no override priorities. Removing a pack retains its data. Only the internal management UI offers explicit deletion after removal.

## Screens mount before data

Command preparation is synchronous syntax parsing. It receives the tail, never a worker client. Return route parameters; load application data through non-suspending query hooks inside ordinary React components.

```tsx
import {defineFunction, useWorkerQuery} from '@command-center/sdk';
import {contract} from './contract.ts';

function NotesView() {
  const notes = useWorkerQuery(contract, 'read', {});
  return <main>
    <label>Draft<textarea data-initial-focus /></label>
    {notes.isPending && <p>Reading notes…</p>}
    {notes.error && <p role="alert">{notes.error.message}</p>}
    {notes.data?.map((note, index) => <p key={index}>{note}</p>)}
  </main>;
}
export const notes = defineFunction({
  mnemonic: 'NOTES', title: 'Personal notes',
  prepare({tail}) {
    if (tail.trim()) throw new Error('NOTES takes no arguments');
    return {};
  },
  View: NotesView,
});
```

Keep the real initial interaction surface mounted while queries load. Exactly one active-entry element must declare `data-initial-focus`: a usable input or a reading container with `tabIndex={0}`. Never replace a draft field when data arrives, key the whole form by query data, or reset draft state on refresh. Ordinary `useState`, uncontrolled fields, FormData and React cleanup remain supported. Query-dependent actions may remain disabled until validation data arrives. Suspense or a spinner must not replace the initial interaction surface.

Readiness is framework-owned: commit, destination validation, an animation-frame callback and a separately queued acknowledgment. There is no timer substitute for the frame. Hidden views may await resumed rendering before readiness; preparation and application queries can continue. Native timing is separate from actual focus/input activation, IME composition and buffer drainage. The 500 ms budget applies only while CC stays active and its window remains at least partially unoccluded. Switching away before detection permanently excludes that measurement; returning never restarts its clock. An already-detected straggler remains recorded. All raw durations remain inspectable, with excluded records omitted from SLO counts and maxima. No exact compositor-presentation or arbitrary-button correctness guarantee is made.

## Local typed worker contracts

```ts
import {z} from 'zod';
import {defineContract, operation, defineWorker} from '@command-center/sdk/contracts';

export const contract = defineContract('NOTES', {
  read: operation(z.strictObject({}), z.array(z.string())),
  save: operation(z.strictObject({text: z.string()}), z.null(), true),
});
export const notesWorker = defineWorker(contract, {
  async read({kv}) { return (await kv.list('note/')).map(row => String(row.value)); },
  async save({kv}, {text}) { await kv.put('note/current', text); return null; },
});
```

Queries accept only declared reads; mutation handles accept only declared writes. Types come from this contract object, not the host's other installed functions. The worker mnemonic must match its manifest entry. Results must be finite serializable JSON; use explicit null rather than undefined. KV is scoped to stable pack/function identity. Use its explicit transaction callback for related local reads/writes; never perform remote I/O inside it.

Workers are trusted local Node code, not a third-party sandbox. Finish all application work before the handler promise resolves. Do not perform application-data writes during module or worker initialization, detach background application work, or require automatic data migrations. An unknown mutation outcome is not a rejection; no automatic retry or semantic deduplication is supplied.

For a failure the caller should see, throw `new AppError(code, message, details)` from `@command-center/sdk/worker`. Use a code like `reauth_required`: start with a lowercase ASCII letter, then use lowercase ASCII letters, digits or underscores, up to 64 characters total. The CLI and view receive the code, message, and optional details. Use only small, public JSON values for details; the normal reply limit applies. If details can't be encoded, the caller still gets the code and message. Do not include credentials or raw upstream errors. A failure after a committed local write still reports `outcome_unknown`.

Use `useWorkerMutation(contract, 'save')`; the shared layer rejects duplicate pending/unknown submissions and invalidates invocation queries after success. New query observers display cached data immediately while refreshing. Back retains filters/drafts and restores the operator's place while owner data revalidates. Query defaults retain inactive cache for the invocation and disable automatic transport retries.

To inspect a Phoenix tool's input schema before authoring a pack, see [Phoenix tool discovery](docs/phoenix-discovery.md).

## Shared data queries and filters

Declare reads at module scope with `defineQuery` and call `useDataQuery` in the view. Regular and filtered queries share the validated worker inputs, invocation cache, cancellation, Back revalidation and mutation invalidation used by `useWorkerQuery`. Keep `useWorkerQuery` for existing views or when you need lower-level composition. Neither API gives authors separate cache or transport policy. A function that opts into `refresh: 'mounted-reads'` gives the native Refresh control its current screen’s `useDataQuery` reads. Direct `useWorkerQuery` reads are not included.

```tsx
import {defineQuery, useDataQuery, QueryContent, FilterBar, text, choice} from '@command-center/sdk/queries';

const detailQuery = defineQuery({operation: [contract, 'get'], label: 'Record'});
const listQuery = defineQuery({
  operation: [contract, 'list'], label: 'Records', pageSize: 40,
  filters: {
    search: text({label: 'Search', maxLength: 500, initialFocus: true}),
    status: choice({label: 'Status', default: 'open', options: [
      {value: 'open', label: 'Open'}, {value: 'all', label: 'All'},
    ]}),
  },
  toInput: (filters, page) => ({...filters, offset: page.offset}),
});

function Detail({id}: {id: string}) {
  const query = useDataQuery(detailQuery, {id});
  return <QueryContent query={query}>{record => <Record record={record} />}</QueryContent>;
}

function List({search}: {search: string}) {
  const query = useDataQuery(listQuery, {initialFilters: {search}});
  return <>
    <FilterBar query={query} />
    <QueryContent query={query}>
      {data => <Rows data={data} page={query.resultPage} onPage={query.setPage} />}
    </QueryContent>
  </>;
}
```

Regular reads take the operation input directly and never show results from another key. Filtered reads use `toInput(filters, {page, offset, pageSize})`; the page index starts at zero and `pageSize` defaults to 100. Render bounded page controls from the owner response. `FilterBar` renders labeled text, choice, toggle and date-range controls. Text edits appear immediately and apply after 200 ms or on Enter, never during incomplete composition. Discrete changes apply the full draft at once. Filter changes reset the page; Reset restores declared defaults, not invocation overrides. Covered views suspend pending text work and resume it on reveal. Retained Back preserves filters and paging; a fresh invocation starts from defaults or explicit `initialFilters`.

Use `toggle({label, default})` for a checkbox and `dateRange({label, defaultDays: 7, days: [1, 7, 30]})` for relative presets and a custom date. Relative defaults are evaluated at initialization and Reset; invalid custom dates do not send a read. Choice options can come from owner results through `FilterBar`'s `options` prop. An optional pure `reduce(filters, change)` reconciles related fields before application. Workers still own filtering, facets, ordering and aggregation. Views own the successful-result layout.

`QueryContent` shows loading, updating, failures and Retry. It can show an empty message when the declaration supplies an `empty` predicate. Failures with retained data show the last successful check time, which is not the owner's observation time. While a filtered selection is changing or its read fails, any results from the earlier selection are labeled previous and made inert. Keep their rows, summaries and actions together inside `QueryContent`, and use `resultFilters` and `resultPage` for labels that describe those results. `filters` is the draft; `appliedFilters` is the requested selection. If the mapped input fails validation, the view shows an error without sending a read or offering Retry. Edit or reset the filters to recover. Use `QueryStatus` for an independent section that renders its own results; it renders status only and does not make custom content inert.

## Datadog reads

On a dedicated private host, a trusted pack's worker can use `ctx.datadog` when the operator has [approved Pup connections](README.md#optional-local-functions). Check for an absent client and pass an approved alias explicitly. Metrics use `connection(alias).metrics.query({ query, from, to })`. DDSQL uses `connection(alias).ddsql?.query({ query, from, to, rowLimit })`; `ddsql` is absent unless the operator enables it for that connection. Both take increasing absolute times in Unix seconds.

DDSQL is Datadog's SQL dialect for querying Datadog data. The client uses only its read-only tabular API. Pass an integer `rowLimit` from 1 to 10,000. A response that reaches that limit is an error, not a capped success. The client also rejects warnings, provider-reported partial or truncated results, unsupported cells and oversized results. It cannot guarantee detection of partial data that Datadog does not report.

Listing, metrics and DDSQL share one 20-second budget from worker invocation admission, including queueing, authentication, requests and polling. The host submits the query once and follows Datadog's opaque continuation tokens; it does not retry failures. Timeouts and invocation cancellation stop local work, but do not guarantee that Datadog stops a submitted query.

## Navigation and source links

The native control row already shows the mnemonic and catalog title. Use `<FunctionHeader context="Queue" />` from `@command-center/sdk` for short screen context. Existing function actions can be children of `FunctionHeader`; they stay in the document. Context does not affect input or readiness.

Declare child screens with `defineScreen({params: schema, View})`, group them with `defineScreens`, and pass that registry in the function definition. `useNavigation(screens)` provides typed push, replace and pushSequence. The framework owns Back, a maximum depth of four, retained covered screens, primary scroll/focus restoration, and sibling Previous/Next replacement. Use `data-nav-item` for stable row identity. There is no app-specific back handler or per-sibling draft restoration.

Use `<Link href="https://...">Label</Link>` (or `useOpenBrowser()` / `useOpenExternal()`) from `@command-center/sdk` to open validated sources directly from a fresh human click. `<Link>` opens in CommandCenter's isolated side-panel browser by default, while ⌘-click (or `<Link href="..." external>`) opens externally in the system browser. The side-panel browser runs in a separate non-persistent `WKWebView` with no native bridge and copies available macOS Chrome cookies for HTTPS sites without writing to Chrome's files or exposing cookies to functions. Frontends cannot fetch remote scripts/data or replace their document with an external page. Exact loopback HTTP source origins must be declared in `localSourceOrigins`; HTTPS sources are supported. Backend credentials and persistence handles never enter the WebView.

With a host and SDK runtime that support native source menus, right-click an SDK `<Link>` in the focused function for **Open in browser** (the system browser) or **Copy link**. Older host/runtime pairs keep the default context menu. No pack changes are needed. The SDK ignores synthetic context-menu events; the native bridge still trusts the installed function frontend and rechecks the current screen, input owner, and URL when an action is selected.

## Install, check and update

In Functions management, choose Add Pack, wait for Ready to enable, then Enable Functions. Each card shows its functions and status. Source changes prepare updates automatically; activation is manual through Apply Update (or Apply & Relaunch for an open function). More contains Check for Changes, Pack Details and Remove Pack; removed packs expose Delete Saved Data there. Apply names an exact prepared revision, finishes admitted work, briefly restarts the shared worker runtime and publishes the installation. A host lifecycle effect observes that committed state and relaunches an affected open function with its bare mnemonic, without arguments. This behavior is shared by UI and CLI activation. Failed activation and unrelated updates preserve the open view and draft. A drain deadline postpones the update. Candidate startup failure retains the old installation; code fallback does not undo application writes.

```sh
command-center pack check /path/to/pack
command-center pack test /path/to/pack
```

The second command also type-checks the pack's tests and runs its `tests/*.test.ts` through the installed SDK toolchain. `command-center pack check-installed` checks all non-removed registered source folders against the current SDK without applying their changes; it works with the service stopped and returns nonzero if any source is unavailable or incompatible.

Agent pack management uses the same authenticated loopback API as the native UI. The CLI discovers the local service credential; callers should not copy credentials into function code or logs. Commands return JSON, and failures use JSON on stderr with a non-success exit code. There is no automatic retry of a management write after a lost response; inspect pack status before deciding what to do next.

```sh
command-center pack list
command-center pack show example.notes
command-center pack add /path/to/notes-pack
command-center pack test /path/to/notes-pack
command-center pack build example.notes
command-center pack apply example.notes --revision <candidate-revision>
command-center pack remove example.notes
```

Add prepares the folder without activating it. Build returns a pack registration with a `candidate` revision; test returns an artifact with a `revision`. With finished source edits and the same installed host toolchain, those revisions match. Compare them before Apply; if they differ, re-test and build the current source. Apply requires the exact 64-character candidate revision and refuses a changed candidate before maintenance. Reapplying the active prepared revision is a no-op. Remove unregisters code while retaining its KV records; saved-data purge has no agent CLI command.

Apply success confirms the backend installation. A running native host observes external updates through its existing approximately two-second catalog refresh; the CLI does not claim that every window has acknowledged the change. Open views keep their launch-time operation contracts and revisions until retired, so stale requests are refused during that interval. Removing or reassigning the open function cancels it. The service and CLI work with the window closed.

No native build or private npm install is needed for platform-provided dependencies. CommandCenter owns React 19.3.1, React DOM 19.3.1, TanStack Query 5.105.0, Zod 4.6.7 and the compiler. Omit those dependencies from a pack's package.json; CC supplies their runtime and types. Additional dependencies require exact registry versions and a SHA-512 integrity lockfile. Lifecycle/build scripts, native add-ons, computed runtime imports, symlinks and imports escaping the source snapshot are unsupported. Explicitly copy worker assets using the manifest `assets` list; browser asset imports are bundled. External owner services remain legitimate dependencies.

## Runtime updates and compatibility

`apiEpoch` is the only compatibility declaration. CC supports one epoch across the SDK, native bridge and workers. SDK implementation changes within that epoch reach the next function launch and worker start automatically, without a pack rebuild or Apply. Open documents retain their selected immutable runtime and drafts. Cached runtime generations are reclaimed in the background after their last shell/document lease ends; process exit releases leases automatically. Ordinary source edits still require manual Apply. A build fingerprint records which SDK checked an artifact; a different fingerprint does not block it.

The shared data-query exports are additive in epoch 1. Installed packs that use `useWorkerQuery` still work without rebuilding. To adopt `defineQuery`, `useDataQuery` or the new controls, update the CommandCenter host before checking, building or activating the changed pack. Older epoch-1 hosts do not supply these exports; the epoch and build fingerprint do not enforce a minimum host version.

`<Link>` and `useOpenBrowser()` are also additive in epoch 1. Installed packs that use `useOpenExternal()` continue to work unchanged. Update the CommandCenter app and local service before activating a pack that imports `<Link>` or `useOpenBrowser()`: older epoch-1 hosts do not export them from `@command-center/sdk` (so the function module fails to load), and an older native shell does not handle the `openBrowser` bridge message. Packs that must remain compatible with older epoch-1 hosts should keep using `useOpenExternal()` until those hosts are updated.

For a breaking API change, bump the epoch and update your functions together. Run pack check/test against the new SDK. A missing or mismatched epoch gives Update required; that pack's workers are not imported, while its registration, installed code and saved data remain. Other compatible packs continue to work. A breaking host upgrade restarts the app and drains worker requests through normal service replacement; it does not preserve old UI instances or migrate stored data automatically.

Legacy packs using sdkVersion need a one-time manifest change to apiEpoch: 1, followed by Rebuild and Apply. Compatible installed artifacts continue working if their source folder is moved or unavailable. The CC installation supplies SDK updates; there is no separate network SDK updater.

On a dedicated private host, a trusted pack can name approved Phoenix reads in each function's manifest with `mcpReads: { "local-alias": { "server": "server-alias", "tool": "tool-name" } }`. A declaration does not grant access. The host verifies the active build's `artifact.json` and `worker.mjs` against the recorded digest, not copied assets or browser output. It also checks the approved source and tool revisions. The normal host refuses these declarations. Use `await context.phoenix?.read(alias, args, { signal })` in a worker, check that `phoenix` is available, and validate the `unknown` result with the pack's own schema. The host does not repin or retry a call. An error with `details.dispatch: "not_sent"` confirms no invocation; `"unknown"` does not.

System STRAG receives one explicitly host-wired read-only diagnostics reader. Private pack visibility is separate from system provenance; folders cannot grant themselves platform dependencies.
