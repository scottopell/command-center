# Function navigation and retained screens

## User story

As the operator, I need one predictable Back action that returns to the previous screen with my UI context intact while application data may refresh.

A journey is the root invocation and the screens opened from it. It can contain multiple retained function documents, each with its own local stack. Cross-function navigation pushes one target at a time; collections and sibling replacement remain local to one document (REQ-NV-010 through REQ-NV-012).

## Requirements

### REQ-NV-001: Declare typed destinations

THE SYSTEM SHALL let a function declare a root view and named child screens with validated navigation parameters. THE SYSTEM SHALL reject unknown screen names and incompatible parameters through typed author APIs and runtime checks. Direct invocation of a detail destination SHALL establish that destination as the root without fabricating earlier history.

**Rationale:** Authors declare destinations without implementing a navigation engine.

---

### REQ-NV-002: Bound navigation history

THE SYSTEM SHALL provide invocation-local push and replace requests, with the function choosing the navigation intent. Push SHALL retain the parent and add a unique entry; replace SHALL retire the current entry and install its replacement. THE SYSTEM SHALL permit at most four entries including the root, counting all local entries in every document in the journey. A push exceeding the limit SHALL preserve the current stack and expose a development contract diagnostic or a visible production explanation with a diagnostic record.

**Rationale:** Back has a bounded, observable history without silently evicting useful state.

---

### REQ-NV-003: Provide one Back behavior

THE SYSTEM SHALL provide a consistent Back control and Command-[ shortcut, pop exactly one non-root entry, retire that child and reveal the parent. At the root, Back SHALL be disabled and SHALL NOT cancel the function. Back SHALL remain available while a child loads or fails. It SHALL pop local entries before crossing the document boundary. If a WebKit process is gone and its local entries cannot be revealed, Back SHALL fall through to the preceding document if there is one, without fabricating lost state. Function authors SHALL NOT implement or override the Back sequence.

**Rationale:** The same action has the same meaning in every function.

---

### REQ-NV-004: Retain ordinary React state

WHILE an entry is covered, THE SYSTEM SHALL retain its React and DOM state and suspend its Effect lifecycles through the shared retention mechanism. On reveal, THE SYSTEM SHALL restore that retained screen rather than reconstruct author state. THE SYSTEM SHALL permit ordinary React state and controls without a mandatory restoration store or save hook. Popping SHALL retire the popped entry; cancelling or executing another command SHALL discard the whole invocation and stack.

**Rationale:** Filters and drafts survive in-function navigation without a second state model.

---

### REQ-NV-005: Restore the operator's place

THE SYSTEM SHALL own one primary scroll viewport per entry. Functions MAY mark stable list items with the shared data-nav-item convention; the framework SHALL capture the originating focus control and item ordering from that viewport. Before covering an entry, THE SYSTEM SHALL record its primary scroll position, available stable item anchor and viewport offset, and focused return target. On reveal, THE SYSTEM SHALL restore the visual position and choose the focus target or the next surviving item in recorded ordering, then the previous surviving item, then the entry's initial focus destination. While command focus owns input, function focus restoration SHALL be deferred under REQ-NV-007 while the visible position is restored. Anchor fallback SHALL produce a brief inline explanation. THE SYSTEM SHALL correct position on reveal and query-result commits until the first subsequent user scroll, key or pointer interaction in that entry, after which correction SHALL stop. The Back-initiating event and programmatic restoration SHALL NOT count as subsequent user intent. Nested or virtualized scroll surfaces, media resizing and arbitrary layout animation SHALL NOT require continuous position correction; without a stable item the primary offset and initial focus provide the fallback.

**Rationale:** Refreshing or removing a row must not unexpectedly move the operator away from their work.

---

### REQ-NV-006: Keep entry authority local

THE SYSTEM SHALL give each entry unique UI authority and refuse late focus, navigation, source-opening and new mutation effects from covered, loading, initialization-failed or retired entries. Revealing a retained document SHALL NOT restore authority to callbacks from before that document was covered. Only the active interactive entry SHALL admit application navigation, source opening and new mutations; framework Back, Escape and permitted resolver/query reads SHALL remain available through loading/failure. Shared query work and already-admitted mutations MAY complete independently of the originating entry; their results SHALL NOT restore that entry or claim its input. Application queries SHALL NOT gate mounting or readiness of the initial interaction surface. A background query refresh failure with retained content SHALL NOT change entry readiness.

**Rationale:** An old screen cannot take over the active screen after an asynchronous result.

---

### REQ-NV-007: Preserve native focus and handoff

The framework SHALL serialize native entry admission before mounting the child or covering the parent, establish entry identity, and gate parent events during the handover. It SHALL distinguish prepared from interactive: prepared requires synchronous screen preparation, a committed View and exactly one usable initial interaction destination in that entry; interactive additionally requires native input handoff completion. Internal pushes SHALL use the native limited text/Tab capture and submission-refusal rules after native admission while loading. Back SHALL discard the departing entry's pending input. WHEN command focus owns input, keyboard Back SHALL preserve command text and focus, revealing the retained screen without giving it input until the operator resumes it. A pointer Back action SHALL explicitly resume function input; it SHALL preserve command text when initiated from command focus. Revealing a retained entry SHALL use the native handoff to restore its saved focus, not start a fresh screen. Escape SHALL keep its normal focus-dependent behavior (REQ-SH-004, REQ-SH-014) at every depth. Background revalidation SHALL NOT reset readiness or reapply initial focus.

**Rationale:** Back must compose with the established native keyboard and Escape behavior.

---

### REQ-NV-008: Expose bounded retention diagnostics

THE SYSTEM SHALL expose bounded diagnostic metadata for entry identity, screen name, depth, visibility, lifetime and transition timing, with retained entry/query and response-size indicators. Diagnostics SHALL NOT retain application payloads, DOM nodes or screen callbacks. THE SYSTEM SHALL distinguish these indicators from exact per-screen heap ownership or immediate process-memory reclamation.

**Rationale:** Retention can be measured without creating another retention source.

---

### REQ-NV-009: Exercise navigation under failure and repetition

THE SYSTEM SHALL provide isolated conformance coverage for child loading/failure, mixed-document ceiling refusal, retained local state, anchor fallback, command-focus Back, late replies, effect cleanup and repeated push/pop/cancel cycles. Verification of native keyboard handoff, pointer Back, restored focus and scroll SHALL use AppKit and actual WebKit; a browser with a simulated host SHALL NOT count as that evidence. Verification SHALL distinguish object ownership checks from heap/process measurements.

**Rationale:** Lifecycle errors should be reproducible without private application records.

---

### REQ-NV-010: Browse a stable collection sequence

WHEN a function opens a registered detail screen from an ordered collection, THE SYSTEM SHALL support a validated snapshot of unique item keys and destination parameters with one selected key. THE SYSTEM SHALL preserve that order and membership for the resulting sequence while obtaining current record data through normal application queries. THE SYSTEM SHALL bound the sequence to 200 displayed items and 64 KiB of plain serialized descriptor data. Record mutations, query invalidation and owner insertions SHALL NOT rewrite that sequence. Opening from the list again SHALL create a new sequence. Direct detail launches SHALL NOT invent a collection context.

**Rationale:** An operator can inspect the results they chose without moving neighbors or another application-data store.

---

### REQ-NV-011: Replace detail when moving between siblings

WHEN the operator moves to an adjacent sequence item, THE SYSTEM SHALL replace the current detail entry at the same stack depth, retire its UI state and resolve a fresh detail screen at its initial scroll position and focus destination. THE SYSTEM SHALL retain only the sequence descriptors and current index, without per-item scroll, drafts or component-state restoration. Framework Back SHALL return to the retained parent list and its original return position. THE SYSTEM SHALL disable movement beyond either end without wrapping, fetching further pages or automatically skipping an unavailable item. A failed sibling load SHALL preserve framework Back availability.

**Rationale:** Adjacent record browsing reuses replacement rather than creating a second history or reconstruction system.

---

### REQ-NV-012: Provide consistent sibling controls and shortcuts

WHEN the current entry belongs to a sibling sequence, THE SYSTEM SHALL show Previous/Next controls and the loaded position in the native control row alongside the distinct Back control. Command-Option-Up and Command-Option-Down SHALL request the previous and next item while function input is interactive and focus is outside editable controls. These shortcuts SHALL preserve ordinary command-field and editable-control behavior. Previous and Next SHALL NOT move the sequence during loading, failure or command focus. Repeated key events and additional movement while a transition is pending SHALL NOT queue more transitions. Covered or retired entries SHALL NOT change the active sequence. Ordinary push or replace outside sequence movement SHALL NOT inherit a sequence implicitly.

**Rationale:** Keyboard browsing is predictable without stealing editing keys or introducing an input queue.

---

### REQ-NV-013: Navigate between registered functions

THE SYSTEM SHALL let the active interactive screen push one target using `useFunctionNavigation().pushFunction(name, { tail })`. The target SHALL be an installed public mnemonic (one uppercase letter followed by up to 31 uppercase letters or digits) and an optional exact command tail of at most 4,096 UTF-16 code units. The host SHALL resolve an available compatible provider without caller-supplied pack identity, route registry or generated type union. This additive API SHALL use epoch 1; existing pack contracts and identities SHALL remain valid. Cross-function collections, sibling replacement and sequence inheritance into the new document SHALL NOT be supported.

THE SYSTEM SHALL refuse a malformed or unavailable target or a push at the four-entry ceiling without changing the retained screens or command. Native admission SHALL precede covering the source and mounting the target. Once admitted, the target SHALL open its normal command entry point as a new document, with its own local root and query cache. The source SHALL retain its local entries and query cache, suspend covered Effects and lose UI authority. A destination initialization failure SHALL leave a Back-capable error entry. When Back leaves the child document, THE SYSTEM SHALL retire it, reveal the source's actual retained screen and revalidate visible stale queries without resetting drafts, readiness or input ownership.

**Rationale:** Functions can open each other without copying screens or exposing pack details.

---

### REQ-NV-014: Retire complete function journeys

WHEN a valid fresh command or cancellation is accepted, THE SYSTEM SHALL retire every document in the journey and discard its pending input. An invalid command SHALL preserve the journey while showing normal command feedback.

WHEN a committed installation change updates, removes, reassigns or makes incompatible any retained provider, THE SYSTEM SHALL retire the whole journey. It SHALL restart the original root provider at its bare mnemonic if that same provider is still available and compatible; otherwise it SHALL return to the command field. The host SHALL explain that navigation history was cleared. It SHALL preserve command editing across that retained-journey reset: keep command focus if it owns input, and do not overwrite an edited command draft. Failed activation and unrelated installation changes SHALL preserve the journey. Already admitted owner operations SHALL remain independent of UI retirement; important durable drafts remain the owning application's responsibility.

**Rationale:** A journey cannot mix old and new code from a changed installation, and clearing it must not silently discard command work.
