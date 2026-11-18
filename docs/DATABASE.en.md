# Database architecture and empty-state deployment

[简体中文](DATABASE.md) | **English**

V1.2.0 ships schema, migration and initialization code, not SQLite/SQLCipher binaries, including pre-created empty files. Modules create their own local tables when first used. This keeps the schema aligned with the application without importing another installation's history.

## Ownership

The official WeChat client creates its own account databases after login. This project reads the verified account directory without modifying it. Account databases and decryption keys are not distributed.

Application databases belong to the current deployment. The default app directory is $HOME/.wechat-codex-desktop/app; bridge.json selects the delivery queue directory. RUANRUAN_LIVE_DATA selects the separate live API directory.

| Database | Purpose | Schema source |
| --- | --- | --- |
| channel.sqlite3 | Incoming/outgoing queue, leases, holds and delivery state | [desktop/store.ts](../src/desktop/store.ts) |
| rooms.sqlite3 | Public room context and participation | [desktop/room-context.ts](../src/desktop/room-context.ts) |
| identities.sqlite3 | Platform identities and names | [identity.ts](../src/identity.ts) |
| conversations/*.sqlite3 | Actual messages, sources and thread progress | [conversation.ts](../src/conversation.ts) |
| memory-facts.sqlite3 per memory scope | Facts, sources, validity, corrections and tombstones | [memory-fact-store.ts](../src/memory-fact-store.ts) |
| memory-events.sqlite3 | Versioned events, source links and cross-event summaries | [memory-events.ts](../src/memory-events.ts) |
| consolidation-retries.sqlite3 | Limited retries for individual extraction failures | [consolidation-retry.ts](../src/consolidation-retry.ts) |
| continuity.sqlite3 / consolidation.sqlite3 | Short-term state and consolidation progress | [continuity.ts](../src/continuity.ts), [consolidation.ts](../src/consolidation.ts) |
| semantic-*.sqlite3 | Documents, FTS5, embedding profiles, vectors and query cache | [semantic-memory.ts](../src/semantic-memory.ts) |
| character-life/life.sqlite3 | Activities, events, plans and dreams | [character-life.ts](../src/character-life.ts) |
| character-life/metrics.sqlite3 | Mood, energy, finances and per-person relationships | [character-metrics.ts](../src/character-metrics.ts) |
| proactive.sqlite3 | Preferences, quotas and proactive delivery attempts | [proactive.ts](../src/proactive.ts) |
| live.sqlite3 | Viewer conversations, deduplication and playback feedback | [live/store.ts](../src/live/store.ts) |

Actual paths are derived from configured scope and verified identities. Do not prepopulate production account/room IDs. Vector tables are bound to an encoding profile, not merely a dimension count.

## Fresh installation

Follow [deployment](DEPLOYMENT.en.md), use a private data directory, copy configuration examples, keep automatic transport disabled and leave contacts empty. Modules initialize schemas as needed; an unused feature may not have a database file yet.

Log into the official client yourself, verify the identities, prepare a new intake cursor and only then enable transport. Conversations, relationships, facts and vectors accumulate from this installation's inputs. Private media and Embedding configuration are optional for an initial text-only setup.

Empty state means no imported runtime records. Schema metadata and fictional life defaults may be created by code; these are not copied account details or a deployed character's ledger. Vectors are built from this installation's own permitted sources.

## Existing installations

Back up private state before updating source and build artifacts. Preserve identities, conversations, intake cursors, uncertain sends and forgetting tombstones. Do not replace existing data with an empty database or repeat first-time activation as a restart procedure.

The additive migration stores importance and strength in a fact lifecycle table. Strength decays with time and independent evidence can reinforce it. Rescheduling and cancellation advance an existing event version. Summaries cite source revisions. A changed or forgotten source invalidates the old summary. New events accumulate during background consolidation, and the upgrade does not replay the entire chat archive.

## Publication boundary

Keep schema/migration code, configuration examples and synthetic tests in Git. Keep database files, WAL/SHM, credentials, raw chat/log exports, backups and private media outside the source tree. Previously selected demonstration screenshots are documentation assets, not seed data.

