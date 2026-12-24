# Datadog connections — Executive summary

The dedicated private host can let its trusted pack list approved Pup sessions and query metrics by alias. The client is off by default. Each approved connection needs its own opt-in for read-only tabular DDSQL. The host handles credentials and applies one 20-second budget per invocation. DDSQL fails on warnings, reported partial or truncated results, or a reached row limit; it cannot guarantee detection of unreported partial data.

| Requirement | Status | Notes |
| --- | --- | --- |
| **REQ-DD-001:** Select an explicit connection | Pending | Synthetic checks only; no live Pup or Datadog calls. |
| **REQ-DD-002:** Reuse owner-managed authentication | Pending | Synthetic checks only; no live Pup or Datadog calls. |
| **REQ-DD-003:** Query measurements directly | Pending | Synthetic checks only; no live Pup or Datadog calls. |
| **REQ-DD-004:** Contain credentials | Pending | Synthetic checks only; no live Pup or Datadog calls. |
| **REQ-DD-005:** Bound remote work | Pending | Synthetic checks only; no live Pup or Datadog calls. |
| **REQ-DD-006:** Supply the integration through the host | Pending | Synthetic checks only; no live Pup or Datadog calls. |
| **REQ-DD-007:** Execute server-side tabular queries | Pending | Synthetic checks only; no live Pup or Datadog calls. |

**Progress:** 0 of 7 complete.
