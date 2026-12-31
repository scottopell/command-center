# Worker query and mutation integration

## User story

As a function author, I need shared query lifecycle, filter controls and result states so views stay coherent across Back without app-specific cache, transport or filter timing code.

## Requirements

### REQ-QL-001: Use typed worker data operations

THE SYSTEM SHALL provide query and mutation APIs derived from registered worker operation schemas. Only registry-declared reads SHALL be admitted as queries and only registry-declared writes as mutations. Query identity SHALL include worker identifier, operation identifier and validated inputs. Views SHALL consume application results through this integration; UI drafts and choices MAY use ordinary React state.

**Rationale:** Authors reuse typed application operations without duplicating data fetching or business models.

---

### REQ-QL-002: Retain invocation query data

THE SYSTEM SHALL share a query cache within one invocation and retain successful cached results while that invocation lives, including when screens have no active observers. Cancellation and function switching SHALL dispose that query client and its framework references. Shared query definitions SHALL retain operation descriptors and plain validated data rather than screen objects or callbacks.

**Rationale:** Back can reveal cached content after a long stay in a child.

---

### REQ-QL-003: Invalidate uniformly after committed writes

WHEN a registry-declared mutation resolves successfully under REQ-BW-006, THE SYSTEM SHALL invalidate all queries in the originating invocation automatically, refresh applicable active queries and leave inactive queries stale for reveal. A universal committed field or author-provided acknowledgement predicate SHALL NOT be required. This invalidation SHALL remain effective if the originating screen has been popped while the invocation survives. THE SYSTEM SHALL NOT require author invalidation callbacks, app-specific record patching or optimistic cache updates.

**Rationale:** Lists and details refresh through one generic policy without reproducing owner rules.

---

### REQ-QL-004: Revalidate without resetting context

THE SYSTEM SHALL display retained query content while stale queries revalidate on entry reveal or explicit refresh. A failed refresh SHALL retain available results with a visible warning and last successful check time; an uncached failure SHALL expose a read error. Source observation times SHALL remain distinct from query-check times. Query refresh SHALL NOT reinitialize component state or turn a confirmed write into a failed mutation. Continuous polling and unsolicited application-wide refresh events SHALL NOT be required.

Native screen Refresh SHALL reread each unique declared data query (`useDataQuery`) mounted in the current entry of an opted-in function with its current inputs. It SHALL exclude direct `useWorkerQuery` reads, covered screens, unmounted sections and inactive cached inputs. A partial failure SHALL preserve successful updates and available cached results. Screen Refresh SHALL NOT write data or start a source sync or import.

**Rationale:** Freshness remains visible without replacing useful content with a loading screen.

---

### REQ-QL-005: Ignore superseded read deliveries

THE SYSTEM SHALL consume query cancellation signals at its client boundary, reject cancelled read promises, remove their delivery waiters and ignore late replies. Reads superseded by newer input or mutation invalidation SHALL NOT overwrite the corresponding current query result. Shared-key observer lifecycle SHALL remain query-library owned; covering one screen SHALL NOT independently cancel another screen's shared read. A result for a different key MAY remain cached but SHALL NOT replace current-key UI. Underlying owner reads MAY finish; THE SYSTEM SHALL NOT imply that ignoring a reply cancelled owner work.

**Rationale:** Out-of-order responses cannot regress displayed data.

---

### REQ-QL-006: Represent mutation uncertainty honestly

THE SYSTEM SHALL admit a new UI mutation only from the active interactive entry and reject repeated submit on the same pending handle. A handle SHALL belong to its entry and remain stable across rerenders, Effect suspension/reveal and refresh; these events SHALL NOT create a new intent or reset pending/unknown state. THE SYSTEM SHALL NOT automatically retry a write. An unknown outcome SHALL remain distinct from rejection and SHALL block ordinary resubmission of that attempt; a refresh alone SHALL NOT clear it or prove non-commit. A new invocation, new entry or explicit application action creating a new handle SHALL constitute a new intent without a deduplication guarantee. Verification reads SHALL remain available; cross-entry semantic deduplication SHALL NOT be claimed.

**Rationale:** Unknown outcomes must not silently become retryable failures or false success.

---

### REQ-QL-007: Leave concurrency semantics with the owner

THE SYSTEM SHALL preserve worker-defined commit, rejection and conflict semantics and submit narrow commands or explicitly changed fields rather than silently replace records from retained query snapshots. Explicit DRQS field changes SHALL use last committed command wins; DRQS comments SHALL append to current stored history. THE SYSTEM SHALL NOT claim generic idempotency, version checks or draft merging. Existing-record replacement editors requiring conflict protection SHALL require an atomic owner version check before being exposed.

**Rationale:** Fresh query data cannot by itself protect stale editable drafts or deduplicate external writes.

---

### REQ-QL-008: Accept fresh-read snapshot races

Relaunch SHALL start a fresh UI and query client without waiting for already-admitted mutations. A read MAY precede an older admitted write's commit; later ordinary refresh SHALL discover the changed state. THE SYSTEM SHALL NOT imply rollback from cancellation or provide a cross-invocation completion barrier. Agent and other-app changes SHALL become visible through owner reads without an immediate-update guarantee.

**Rationale:** The platform avoids a global operation tracker while stating its consistency limits.

---

### REQ-QL-009: Bound requests and verify cache lifetime

THE SYSTEM SHALL use bounded single-page owner reads, finite transport response/time limits and deduplicated query work. Infinite scrolling SHALL NOT be part of this query contract. UI query and mutation transport retries SHALL be disabled; owner-internal safe retries remain governed by the worker contract. Conformance SHALL cover cache retention beyond five minutes of inactivity, cancelled/late reads, write completion after entry pop, unknown resubmit refusal, cancel/relaunch races and refresh failures.

**Rationale:** Query defaults and async boundaries must support retained navigation predictably.

---

### REQ-QL-010: Declare regular and controlled reads uniformly

THE SYSTEM SHALL provide typed query declarations and one hook for regular parameterized reads and reads controlled by operator filters. Both SHALL use the same invocation cache, validated worker inputs, cancellation, Back revalidation and mutation invalidation as `useWorkerQuery`, which SHALL remain supported. A declared selection with invalid input SHALL NOT dispatch a read; the view SHALL be able to correct the selection without remounting. Declarations SHALL NOT grant authors transport retry, polling, cache lifetime or cross-key delivery overrides.

**Rationale:** Both kinds of views can adopt shared behavior without changing how reads reach the worker.

---

### REQ-QL-011: Own filter application and retention

WHEN a view declares operator filters, THE SYSTEM SHALL own immediate draft updates, a common text-input debounce, explicit text submission, immediate discrete changes, atomic Reset to declared defaults and page reset when filters apply. Discrete changes SHALL apply the whole draft; incomplete text composition SHALL NOT submit. Domain-declared dependencies SHALL apply atomically before a read. Filters and page selection SHALL survive retained Back; a fresh invocation SHALL use defaults or explicit initial values without implicit cross-launch persistence. Covered or unmounted views SHALL suspend pending debounce work; retained views SHALL resume unapplied drafts on reveal.

**Rationale:** Equivalent controls behave predictably without each function implementing timers and filter state transitions.

---

### REQ-QL-012: Present query outcomes consistently

THE SYSTEM SHALL provide shared initial loading, updating, uncached error, retained-data warning, explicit Retry and optional empty-result presentation for regular and filtered queries. Retained-data failures SHALL show the last successful check time, distinct from owner observation time. Regular reads SHALL NOT display data for another key. When filters or paging identify a different selection from retained results, the shared content view SHALL label those results as previous and make their content inert until matching results arrive. Rows and summaries from one response SHALL change together. Independent sections SHALL be able to present their own query state without suppressing successful sibling content.

**Rationale:** Operators can see which selection produced the displayed data and recover from a partial failure without losing useful content.

---

### REQ-QL-013: Render consistent filter controls

THE SYSTEM SHALL render accessible, wrapping filter bars from typed text, choice, toggle and date-range declarations, including Reset and active-filter indication. Functions MAY supply owner-derived choices and pure domain reducers. Functions and their workers SHALL retain ownership of filtering, summary calculation, available facets and successful-result layouts. An invalid custom date SHALL block reads for the whole draft, including changes to other filters, until the operator corrects it or resets the filters. Relative date-range defaults SHALL be evaluated at initialization and Reset rather than on every render.

**Rationale:** CC owns how controls behave without replacing application rules or introducing a generic filtering language.
