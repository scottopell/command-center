# Function navigation and retained screens — Executive summary

## Requirements summary

As the operator, I need one predictable Back action that returns to the previous screen with my UI context intact while application data may refresh.

## Technical summary

One four-entry history spans all retained function documents. AppKit owns input handoff; React Activity retains React/DOM state and TanStack Query keeps a cache per document. Cross-function navigation adds one epoch-1 target at a time; collections and sibling replacement remain local. See [ADR-011](../adrs/011_retained-navigation-and-queries.md) and [ADR-023](../adrs/023_cross-function-journeys.md).

## Status summary

| Requirement | Status | Notes |
| --- | --- | --- |
| **REQ-NV-001:** Declare typed destinations | ✅ Complete | Typed screen schemas and direct-root navigation verified. |
| **REQ-NV-002:** Bound navigation history | Native check open | Local limit has historical WebKit coverage; mixed-document native admission needs a run. |
| **REQ-NV-003:** Provide one Back behavior | Native check open | Check actual keyboard and pointer Back across documents, including loading/error. |
| **REQ-NV-004:** Retain ordinary React state | Native check open | The browser fixture checks retained node, draft and Effect identity with a simulated host. |
| **REQ-NV-005:** Restore the operator's place | Native check open | Local anchor fallback has historical WebKit coverage; cross-document focus and scroll need a run. |
| **REQ-NV-006:** Keep entry authority local | Native check open | The browser fixture checks stale navigation callbacks; check native message admission separately. |
| **REQ-NV-007:** Preserve native focus and handoff | Native check open | Check AppKit responder, pointer Back and buffered Title/Tab/Body across documents. |
| **REQ-NV-008:** Expose bounded retention diagnostics | ✅ Complete | Bounded scalar entry timing/query/size diagnostics; no exact heap claim. |
| **REQ-NV-009:** Exercise navigation under failure and repetition | Native check open | The historical 224-push soak covered local ownership, not mixed documents. |
| **REQ-NV-010:** Browse a stable collection sequence | ✅ Complete | Validated descriptor snapshots and stable order with fresh owner reads verified. |
| **REQ-NV-011:** Replace detail when moving between siblings | ✅ Complete | Replacement depth, fresh detail scroll, failure and retained Back verified in WebKit. |
| **REQ-NV-012:** Provide consistent sibling controls and shortcuts | ✅ Complete | Native controls, actual key events, editing/repeat/pending guards verified. |
| **REQ-NV-013:** Navigate between registered functions | Native check open | Target validation and simulated document cover/reveal do not verify AppKit or WebKit. |
| **REQ-NV-014:** Retire complete function journeys | Native check open | Check fresh command, cancel and installation reset with retained documents. |

**Progress:** 5 of 14 complete.

## Open questions & future directions

- [Acceptance and verification](../../verification/specs/acceptance.md#retained-cross-function-journeys) distinguish the SDK fixture from native checks that need a macOS desktop.
- More complex browsing, record editors, polling and ownership migrations require separate concrete journeys.
