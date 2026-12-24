# Worker query and mutation integration — Executive summary

## Requirements summary

As a function author, I need shared query lifecycle, filter controls and result states so views stay coherent across Back without writing cache, transport or filter timing code.

## Technical summary

Regular and filtered `useDataQuery` reads share the invocation cache, cancellation, Back revalidation and mutation invalidation used by `useWorkerQuery`. The SDK renders filters and query states; views keep their own result layouts and workers own filtering and summaries. These are additive epoch-1 exports: existing packs keep working, but packs that import the new APIs need an updated host before build or activation. See [ADR-011](../adrs/011_retained-navigation-and-queries.md) and [ADR-031](../adrs/031_framework-owned-data-query-views.md).

## Status summary

| Requirement | Status | Notes |
| --- | --- | --- |
| **REQ-QL-001:** Use typed worker data operations | ✅ Complete | Schema-derived read/write types and key validation verified. |
| **REQ-QL-002:** Retain invocation query data | ✅ Complete | Real query client retains inactive data beyond five minutes and clears on disposal. |
| **REQ-QL-003:** Invalidate uniformly after committed writes | ✅ Complete | Cache-owned invalidation survives origin pop; no author cache patching. |
| **REQ-QL-004:** Revalidate without resetting context | ✅ Complete | Cached Back/revalidation and failed-refresh retention verified. |
| **REQ-QL-005:** Ignore superseded read deliveries | ✅ Complete | AbortSignal delivery cleanup and late-result rejection verified. |
| **REQ-QL-006:** Represent mutation uncertainty honestly | ✅ Complete | Stable pending/unknown handles reject duplicates across refresh and suspension. |
| **REQ-QL-007:** Leave concurrency semantics with the owner | ✅ Complete | Narrow command semantics retained; no generic CAS or idempotency claim. |
| **REQ-QL-008:** Accept fresh-read snapshot races | ✅ Complete | Explicit cancel/relaunch snapshot race covered by fixture test. |
| **REQ-QL-009:** Bound requests and verify cache lifetime | ✅ Complete | Real query-client and bounded authenticated HTTP tests; no UI transport retries. |
| **REQ-QL-010:** Declare regular and controlled reads uniformly | ✅ Complete | Typed SDK declarations share the existing worker query lifecycle. |
| **REQ-QL-011:** Own filter application and retention | ✅ Complete | Shared draft timing, atomic application and page reset; retained Back keeps filter and page state. |
| **REQ-QL-012:** Present query outcomes consistently | ✅ Complete | Each section can show its own status; previous filtered results stay visible but inert. |
| **REQ-QL-013:** Render consistent filter controls | ✅ Complete | Standard text, choice, toggle and date-range controls; owners supply domain rules and facets. |

**Progress:** 13 of 13 complete.

The query UI port adds no native Refresh command. Renderer tests use headless Chromium, not native WebKit; attended testing is not claimed.

## Open questions & future directions

- More complex browsing, record editors, polling and ownership migrations require separate concrete journeys.
