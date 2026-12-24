# Datadog connections

## User story

As a function author, I need to query metrics on a named Datadog connection using an existing local Pup session so that I can show measurements without implementing login or handling credentials.

## Requirements

### REQ-DD-001: Select an explicit connection

WHEN a worker queries Datadog metrics, THE SYSTEM SHALL require an approved connection alias and resolve exactly one matching named Pup session at its approved Datadog site.

IF the alias is absent, unapproved, unknown, ambiguous or at a different site, THE SYSTEM SHALL reject the query without using another connection or sending a metrics request.

THE SYSTEM SHALL list metadata only for unique, approved alias and site matches, without exposing credentials.

**Rationale:** Measurements from the wrong organization can look plausible and lead to incorrect decisions.

### REQ-DD-002: Reuse owner-managed authentication

THE SYSTEM SHALL obtain access tokens through Pup's credential commands and leave login, secure storage and token refresh to Pup.

WHEN obtaining a token, THE SYSTEM SHALL use the requested session and its recorded site, not ambient credentials or organization and site overrides.

IF credentials are unavailable, THE SYSTEM SHALL return an authentication error for the requested connection with instructions to check or authenticate the session, without starting an interactive login.

**Rationale:** Existing logins should work without a second credential store or surprise browser interactions.

### REQ-DD-003: Query measurements directly

THE SYSTEM SHALL provide a read-only worker query accepting a Datadog metrics expression and an increasing absolute time range in Unix seconds. THE SYSTEM SHALL NOT expose DDSQL or other Datadog query products through this client.

WHEN authentication succeeds, THE SYSTEM SHALL send the full, unchanged expression in one request to the selected connection's Datadog metrics API. THE SYSTEM SHALL return the complete result as serializable series, tags and points, preserving missing values as null. IF the expression cannot be sent in full or the response is incomplete, invalid or too large, THE SYSTEM SHALL return an error rather than truncate the expression or return partial data.

THE SYSTEM SHALL distinguish an empty successful result from authentication, authorization, query, rate limit, transport and upstream-response failures.

**Rationale:** Functions need the results of the requested expression. Neither missing data nor a failed query means zero measurements.

### REQ-DD-004: Contain credentials

THE SYSTEM SHALL keep access tokens out of worker context data, function UI data, persistent CC storage and diagnostic errors.

THE SYSTEM SHALL send credentials only to the selected session's validated HTTPS Datadog API destination and SHALL refuse redirects.

**Rationale:** Functions should not handle secrets, and credentials must not follow an unexpected destination.

### REQ-DD-005: Bound remote work

THE SYSTEM SHALL apply one 20-second Pup read budget starting at worker invocation admission, including time in the handler before a read, queue wait, Pup commands and the Datadog API request. Later reads in the same invocation SHALL use only the remaining time. IF the budget runs out, THE SYSTEM SHALL fail the read with a timeout.

THE SYSTEM SHALL cap Pup command output at 512 KiB and the upstream metrics response and serialized metrics result at 2 MiB each.

THE SYSTEM SHALL allow at most one outstanding Pup read per worker invocation. Across invocations, THE SYSTEM SHALL use one host-wide lane for both connection listing and metrics queries, with at most one active read and 16 waiting. THE SYSTEM SHALL reject excess reads as busy without starting them.

THE SYSTEM SHALL NOT coalesce concurrent reads, automatically retry failed reads, or retain resolved access tokens as a separate credential store.

WHEN the caller disconnects, THE SYSTEM SHALL cancel the invocation's Pup work without cancelling the admitted handler, undoing writes, or cancelling other work. WHEN the invocation ends or its Pup work is cancelled, THE SYSTEM SHALL remove its queued read or abort its in-flight Pup command or Datadog request.

**Rationale:** Several functions can read metrics without overlapping Pup work, waiting indefinitely or changing the lifetime of admitted application work.

### REQ-DD-006: Supply the integration through the host

THE SYSTEM SHALL make the metrics client available through optional `ctx.datadog` only to worker handlers from the active pack whose ID and source match the dedicated private host's trusted pack. THE SYSTEM SHALL require an explicit host-owned list of approved Pup aliases and sites before providing the client. An absent or empty list SHALL leave the client off.

THE SYSTEM SHALL NOT expose this client to built-ins, the normal host or function views. The client SHALL NOT require a function-specific runtime dependency or an API epoch bump.

THE SYSTEM SHALL keep owner-specific aliases, application query expressions and live data outside the public host's authored configuration and fixtures.

**Rationale:** Functions share one host client, while private application details stay with their packs and existing packs remain compatible.
