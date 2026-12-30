# ADR-023: Retained cross-function journeys

Status: Accepted

Affects: REQ-NV-002, REQ-NV-003, REQ-NV-007, REQ-NV-013, REQ-NV-014, REQ-SH-002, REQ-PK-008

## Context

Functions need to open one another and return without losing drafts or the operator's place. Existing command entry points already parse function-specific syntax.

## Decision

Add an epoch-1 `pushFunction` API that takes one public mnemonic and an optional command tail. The host resolves the installed provider and retains the source document instead of duplicating its screen definitions. Count every local screen across the journey against the existing four-entry limit. Do not add cross-function collections or sibling replacement; the existing local sequence API stays local. No exported route registry, global type union or durable history is needed.

Back unwinds local entries before leaving a document. The host owns input handoff: keyboard Back leaves command focus alone, pointer Back resumes the function, and only an unchanged, unfocused command display follows the active document. Covered documents keep their own query caches and state, suspend Effects and cannot act. Revealed queries can refresh without reinitializing the screen or stealing focus.

The epoch stays at 1. A runtime that supports retained navigation declares it in its immutable runtime manifest. The native shell advertises support to that document at launch. Existing packs keep local screens and Back on either runtime. A pack importing the new hook needs the newer runtime; on an older shell, the new runtime refuses cross-function push without covering the current screen.

A committed change to any retained provider clears the entire journey; restart the unchanged identity of the original provider at its bare mnemonic if still available. Do not restore documents across installation changes or overwrite edited command input. Fresh commands and cancel also retire all documents. Already admitted writes outlive UI navigation.

## References

- [Navigation requirements](../navigation/requirements.md)
- [Acceptance journeys](../../verification/specs/acceptance.md#retained-cross-function-journeys)
