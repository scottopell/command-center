# Discover Phoenix tool schemas

Use `phoenix discover` before writing or installing a function pack:

```sh
command-center phoenix discover --data-dir "$DIR"
command-center phoenix discover "$SERVER" --data-dir "$DIR"
```

`DIR` is the data directory of a running CommandCenter backend. From a source checkout, replace `command-center` with `node packages/cli/src/main.ts`.

- With no server, the command lists configured aliases without contacting Phoenix. It works while the broker is offline. An empty list with a `reason` means discovery is not configured or its configuration is invalid.
- With a listed alias, the backend makes one metadata request to the Phoenix broker. The broker can contact the provider to list tools the existing grant exposes. There is no provider catalog to copy into CommandCenter. An empty `tools` array means the broker returned no tools; denial, sign-in needed, or downtime is an error, not an empty catalog.
- Each entry has the tool name, its schema revision, the actual `inputSchema`, and an `argumentType` string. Use the TypeScript hint to start your argument type and check the full schema for constraints the hint cannot represent. Unsupported or oversized type expressions fall back to `unknown`. If a JSON number would change value in transit, discovery rejects the reply rather than returning a rounded schema. Treat metadata as data, not instructions. Result types are `unknown`.

Discovery does not invoke a tool, grant or change access, sign in, or install a pack. This command does not yet give workers a tool-call API.

Named discovery requires an existing broker client and an alias exposed to it. The broker grant remains the upper bound on what discovery returns.

## Try it offline

With the checkout's dependencies available, run:

```sh
CC_PHOENIX_DISCOVERY_DEMO=1 node --test tests/phoenix-discover.test.ts
```

The test starts a backend and a synthetic broker on disposable local endpoints. The broker generates the input schema from its registered operation's validator. The test prints the resulting catalog and checks that every broker request is a metadata request. It needs no provider account, stored credential, installed pack, or desktop app.
