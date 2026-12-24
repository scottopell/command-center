# Datadog connections

## User story

As a function author, I need to query metrics and, where separately approved, tabular data on a named Datadog connection using an existing local Pup session so that I can show results without implementing login or handling credentials.

## Requirements

### REQ-DD-001: Select an explicit connection

WHEN a worker queries Datadog through Pup, THE SYSTEM SHALL require an approved connection alias and resolve exactly one matching named Pup session at its approved Datadog site.

IF the alias is absent, unapproved, unknown, ambiguous or at a different site, THE SYSTEM SHALL reject the query without using another connection or sending a Datadog query request.

THE SYSTEM SHALL list metadata only for unique, approved alias and site matches, without exposing credentials.

**Rationale:** Measurements from the wrong organization can look plausible and lead to incorrect decisions.

### REQ-DD-002: Reuse owner-managed authentication

THE SYSTEM SHALL obtain access tokens through Pup's credential commands and leave login, secure storage and token refresh to Pup.

WHEN obtaining a token, THE SYSTEM SHALL use the requested session and its recorded site, not ambient credentials or organization and site overrides.

IF credentials are unavailable, THE SYSTEM SHALL return an authentication error for the requested connection with instructions to check or authenticate the session, without starting an interactive login.

**Rationale:** Existing logins should work without a second credential store or surprise browser interactions.

### REQ-DD-003: Query measurements directly

THE SYSTEM SHALL provide a read-only worker query accepting a Datadog metrics expression and an increasing absolute time range in Unix seconds. THE SYSTEM SHALL NOT expose other Datadog query products through this client except DDSQL under REQ-DD-007.

WHEN authentication succeeds, THE SYSTEM SHALL send the full, unchanged expression in one request to the selected connection's Datadog metrics API. THE SYSTEM SHALL return the complete result as serializable series, tags and points, preserving missing values as null. IF the expression cannot be sent in full or the response is incomplete, invalid or too large, THE SYSTEM SHALL return an error rather than truncate the expression or return partial data.

THE SYSTEM SHALL distinguish an empty successful result from authentication, authorization, query, rate limit, transport and upstream-response failures.

**Rationale:** Functions need the results of the requested expression. Neither missing data nor a failed query means zero measurements.

### REQ-DD-004: Contain credentials

THE SYSTEM SHALL keep access tokens out of worker context data, function UI data, persistent CC storage and diagnostic errors.

THE SYSTEM SHALL send credentials only to the selected session's validated HTTPS Datadog API destination and SHALL refuse redirects.

**Rationale:** Functions should not handle secrets, and credentials must not follow an unexpected destination.

### REQ-DD-005: Bound remote work

THE SYSTEM SHALL apply one 20-second Pup read budget starting at worker invocation admission, including time in the handler before a read, queue wait, Pup commands, Datadog API requests and time waiting between requests. Later reads in the same invocation SHALL use only the remaining time. IF the budget runs out, THE SYSTEM SHALL fail the read with a timeout.

THE SYSTEM SHALL cap Pup command output at 512 KiB and the upstream metrics response and serialized metrics result at 2 MiB each.

THE SYSTEM SHALL allow at most one outstanding Pup read per worker invocation. Across invocations, THE SYSTEM SHALL use one host-wide lane for connection listing, metrics and DDSQL, with at most one active read and 16 waiting. THE SYSTEM SHALL reject excess reads as busy without starting them.

THE SYSTEM SHALL NOT coalesce concurrent reads, automatically retry failed reads, or retain resolved access tokens as a separate credential store.

WHEN the caller disconnects, THE SYSTEM SHALL cancel the invocation's Pup work without cancelling the admitted handler, undoing writes, or cancelling other work. WHEN the invocation ends or its Pup work is cancelled, THE SYSTEM SHALL remove its queued read or stop its in-flight Pup command, Datadog request or poll wait.

WHEN the host drains admitted invocations during bounded shutdown, THE SYSTEM SHALL allow those invocations to continue their reads within the existing budget. WHEN shutdown forces cancellation, THE SYSTEM SHALL cancel their local Pup work. Local cancellation does not guarantee that Datadog stops a submitted query.

**Rationale:** Several functions can read Datadog data without overlapping Pup work, waiting indefinitely or changing the lifetime of admitted application work.

### REQ-DD-006: Supply the integration through the host

THE SYSTEM SHALL make the Datadog client available through optional `ctx.datadog` only to worker handlers from the active pack whose ID and source match the dedicated private host's trusted pack. THE SYSTEM SHALL require an explicit host-owned list of approved Pup aliases and sites before providing the client. An absent or empty list SHALL leave the client off.

THE SYSTEM SHALL NOT expose this client to built-ins, the normal host or function views. The client SHALL NOT require a function-specific runtime dependency or an API epoch bump.

THE SYSTEM SHALL keep owner-specific aliases, application query expressions and live data outside the public host's authored configuration and fixtures.

**Rationale:** Functions share one host client, while private application details stay with their packs and existing packs remain compatible.

### REQ-DD-007: Execute server-side tabular queries

THE SYSTEM SHALL expose optional `connection(alias).ddsql` only when the dedicated private host sets `ddsql: true` on that alias and site entry in `privateConsumer.pupConnections`. An entry without this grant SHALL NOT expose DDSQL. DDSQL uses the same connection, authentication, credential containment, invocation deadline and shared lane as metrics.

THE SYSTEM SHALL provide `ddsql.query({ query, from, to, rowLimit })` for read-only DDSQL, Datadog's SQL dialect for querying Datadog data. It SHALL require an increasing absolute time range in Unix seconds and an integer `rowLimit` from 1 to 10,000. THE SYSTEM SHALL use only Datadog's documented tabular execute and fetch operations on the selected site. Neither worker input nor provider responses SHALL be allowed to select arbitrary authenticated URLs.

THE SYSTEM SHALL submit the statement at most once. WHILE the query is running, THE SYSTEM SHALL fetch using the latest opaque continuation token Datadog returns, which may change between responses. It SHALL NOT retry failed requests or start or continue polling once the invocation's 20-second budget is exhausted.

THE SYSTEM SHALL return columns and scalar rows only from a successful completion. It SHALL return an error on any warning in a running or completed response, provider-reported partial or truncated results, a reached row limit, unsupported cells, oversized responses or results, or other malformed or failed responses. It does not guarantee detection of partial data not reported by Datadog.

**Rationale:** Functions can query tabular data where it lives without downloading the source datasets or mistaking limited data for a complete result.
