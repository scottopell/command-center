# Framework-owned data query views

Status: Accepted
Date: 2026-11-06
Affects: REQ-QL-010, REQ-QL-011, REQ-QL-012, REQ-QL-013

## Context

The invocation query layer already owns validated worker reads, caching, cancellation and Back revalidation. Function views still implement their own filter timing and loading, error and result states. STRAG's filters are one example; a regular record read needs many of the same result states.

## Options considered

1. Share styled controls only. This reduces styling work but leaves filter timing and query outcomes to each view.
2. Share typed query declarations, filter behavior and result states over the existing invocation query layer. Functions keep their own result layouts and business rules.
3. Have the host render complete collections, including tables and summaries. This is consistent but requires an extensible layout API for views that do not fit the default.

## Decision

Use option 2. A `defineQuery` declaration identifies a registered read operation. Regular `useDataQuery` reads take input directly; filtered reads declare typed fields, a pure mapping to worker input and, when needed, a reducer for related fields. The SDK owns text debounce and submission, atomic application of discrete changes, Reset, page reset and filter retention on Back. `FilterBar` renders the standard controls.

`QueryContent` and `QueryStatus` share loading, updating, error and Retry states. `QueryContent` also labels and disables interaction with results from a previous filtered selection. Regular reads never show another key's results. Functions choose their result layouts and can present separate query states in independent sections. Workers still own filtering, facets, ordering and aggregation.

Both forms use the existing invocation query lifecycle, as does the still-supported `useWorkerQuery`. This adds no native Refresh command, transport retry policy, generic filtering language or cross-launch filter persistence.

## Consequences

- Functions can adopt the common behavior without reimplementing timers or presentation. Previous results preserve context without offering actions for the wrong selection.
- The SDK owns behavior that needs renderer coverage, including composition, retained navigation and inert result content. The local Chromium fixture is not native WebKit or attended qualification.
- The new exports are additive in epoch 1. Existing packs need no rebuild; authors must update the host before building or activating a pack that imports the new exports. The epoch does not encode this minimum host version.

## References

- [Query requirements](../query-layer/requirements.md)
- [ADR-011: Retained navigation and queries](011_retained-navigation-and-queries.md)
- [ADR-020: Host runtime and API epoch](020_host-runtime-and-api-epoch.md)
