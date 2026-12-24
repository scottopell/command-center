# Datadog connections — Executive summary

The dedicated private host can let its trusted pack list approved Pup sessions and query metrics by alias. The client is off by default. The host owns credentials, enforces one read budget per invocation, and returns complete results or explicit errors. DDSQL is out of scope.

| Requirement | Status | Notes |
| --- | --- | --- |
| **REQ-DD-001:** Select an explicit connection | Pending | Synthetic checks only; no live Pup or Datadog calls. |
| **REQ-DD-002:** Reuse owner-managed authentication | Pending | Synthetic checks only; no live Pup or Datadog calls. |
| **REQ-DD-003:** Query measurements directly | Pending | Synthetic checks only; no live Pup or Datadog calls. |
| **REQ-DD-004:** Contain credentials | Pending | Synthetic checks only; no live Pup or Datadog calls. |
| **REQ-DD-005:** Bound remote work | Pending | Synthetic checks only; no live Pup or Datadog calls. |
| **REQ-DD-006:** Supply the integration through the host | Pending | Synthetic checks only; no live Pup or Datadog calls. |

**Progress:** 0 of 6 complete.
