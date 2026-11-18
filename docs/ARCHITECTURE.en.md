# Ruanruan architecture and message flow

[简体中文](ARCHITECTURE.md) | **English**

Ruanruan receives messages from the official Linux WeChat client's local database in read-only mode. Reviewed replies are sent through the visible client UI and confirmed against new outgoing database records. Identity, conversations, relationships, memory, life state and delivery evidence remain local. See [deployment](DEPLOYMENT.en.md) and the [project overview](../README.en.md).

## Conversation flow

**Purple nodes are remote model requests; blue nodes run locally.** Requests use a configured API provider or Codex. The local app-server orchestrates character tools; it does not make the model local. An ordinary `@`, email address or emoticon is not a native WeChat mention.

```mermaid
flowchart TD
    IN["Official WeChat receives message"] --> READ["Read-only incremental intake: identities, source IDs and durable cursors"]
    READ --> GATE{"Private/group participation conditions"}
    GATE -->|Participating| BATCH["Ambient group batches: 15 seconds; direct interaction: two-second quiet window"]
    GATE -->|Not participating| ROOM["Save public group context; periodically check new records"]
    ROOM -.-> GATE
    BATCH --> DIRECT{"Host-confirmed private chat, native mention or quote?"}
    DIRECT -->|Yes| CONTEXT["Current identity, context, memory, life and media"]
    DIRECT -->|No| M0["Remote M0: API participation decision"]
    M0 -->|Reply| CONTEXT
    M0 -->|Quiet| QUIET
    M0 -->|Failed| RETAIN
    CONTEXT --> M1["Remote M1: character generation"]
    M1 --> SPEAK{"Text or an action to deliver?"}
    SPEAK -->|No: local quiet validation| QUIET
    SPEAK -->|Yes| FRESH{"New unincorporated input from the same person?"}
    FRESH -->|Yes| BATCH
    FRESH -->|No| SIMPLE{"Simple social exchange without updates or actions?"}
    SIMPLE -->|Yes| DECIDE
    SIMPLE -->|No| M2["Remote M2: dedicated API fact review"]
    M2 --> REVIEW{"Review outcome"}
    REVIEW -->|Needs revision| M3["Remote M3: revision"]
    M3 --> M2B["Remote M2: re-review"]
    M2B --> CHECK{"Approved?"}
    CHECK -->|No| RETAIN["Retain failed task without delivering candidate"]
    CHECK -->|Yes| DECIDE
    REVIEW -->|Approved| DECIDE{"Still current and chooses to speak?"}
    REVIEW -->|Request failed| RETAIN
    DECIDE -->|No| QUIET["Remain quiet or continue new input"]
    DECIDE -->|Yes| OUT["Durable outgoing queue and send lease"]
    OUT --> UI["UI lock, safety/target checks, native mention, paste and local OCR"]
    UI --> SEND["Send once through the client"]
    SEND --> RECEIPT{"New outgoing record matches target, text/media, mentions and server ID?"}
    RECEIPT -->|Yes| DONE["Persist sent receipt and actual delivery"]
    RECEIPT -->|Verified image, no exact receipt| PEND["Keep this image pending, continue the queue"]
    RECEIPT -->|Other uncertain delivery| HOLD["Hold for inspection"]
    classDef remote fill:#f3e8ff,stroke:#7e22ce,color:#3b0764,stroke-width:2px;
    classDef local fill:#eff6ff,stroke:#2563eb,color:#172554;
    classDef held fill:#fff7ed,stroke:#c2410c,color:#7c2d12;
    class M0,M1,M2,M3,M2B remote;
    class IN,READ,GATE,BATCH,DIRECT,ROOM,CONTEXT,SPEAK,FRESH,SIMPLE,REVIEW,CHECK,DECIDE,QUIET,OUT,UI,SEND,RECEIPT,DONE local;
    class RETAIN,HOLD held;
```

- **Intake and identity:** Source IDs distinguish actual message occurrences; deduplication does not rely on text or nicknames. Private chats are isolated by contact, public context by real group ID, and relationships by person. Route synchronization enables multiple contacts; administrator binding is not an intake allowlist.
- **Participation and batching:** Native mentions and quotes of Ruanruan can trigger immediately. A server-confirmed group reply opens a five-minute room-wide activity window, allowing new speakers to be considered. Continuing participants and further confirmed replies renew the window; other nearby chat is considered without extending it. Without follow-up the room returns to standby, checking new records every 30 minutes. The character can still choose `quiet`. Confirmed self messages are recorded directly from delivery receipts, independently of context-only database intake; replayed receipts do not reopen expired conversations. Ambient active-group messages use a fixed 15-second batch while retaining speaker identities. Direct interactions use a two-second quiet window per speaker.
- **M0 bypass:** Fresh, journal-bound private messages and host-confirmed native mentions/quotes go straight to M1, including first contact. Plain-text `@` is not evidence. Social pauses, repeated farewells and upstream sleep rules still apply; ambient group batches retain M0. M1 can still choose silence.
- **Review:** M1 owns emotions, relationship attitudes, voice and participation. M2 checks explicit factual contradictions, internal record attribution and proposed actions. Rejection requires candidate text and a traceable conflicting fact; missing records and ordinary memory slips pass. Invalid bookkeeping corrections are discarded without suppressing approved speech. Destination and actual execution checks remain. Short greetings and acknowledgments on both sides can pass local checks without M2 only when no memory, state, relationship, media or action changes are involved. A short affirmation of a factual question still requires M2. API-backed M2 and re-review call the configured Responses endpoint directly, preserving evidence, images, usage and Fast (`priority`) without a Codex thread. Subscription-backed setups retain their runner. M3 keeps the existing ephemeral runner; a supported factual correction or local format repair adds M3 and re-review. New same-person input still prevents stale delivery.
- **Recall evidence:** Both prefetched and on-demand memories retain their sources. The same private recall excerpts are handed to review, revision and re-review. Budgeting removes complete sources rather than cutting JSON: tool results allow 9,000 characters per call and 18,000 per turn, with repeated results reused. Forgetting clears evidence already collected during the turn. Recall adds review context only when used, without another independent model call.
- **Specific conflicts:** Residual feelings are stored and decayed separately by person, conversation scope and incident. Legacy records remain readable and are not automatically merged into new incidents. Repeated-pressure decisions cite a previously delivered refusal; local checks bind its source, chronology and explicit mention target, while M2 checks whether it concerns the same issue. Unsupported severe labels and their cooldowns do not apply. Repair targets the linked incident; other conversations receive only background tension without private details.
- **Delivery:** Only reviewed content enters the sender. Native mentions bind actual member IDs; special-character or truncated nicknames require the real member list and composer verification. Media is confirmed before captions or mentions. Receipts establish server confirmation, not recipient reading.

## Conditional branches and background work

These branches run only when their conditions hold, rather than imposing a fixed cost on every turn.

```mermaid
flowchart LR
    INPUT["Turn materials"] -.-> VOICE["Voice: existing transcript first; otherwise local audio decoding"]
    VOICE -.-> ASR["Remote: optional ASR"]
    INPUT -.-> MEMORY["Local facts, recent records and lexical retrieval"]
    MEMORY -.-> EMB["Remote: optional query embedding"]
    INPUT -.-> IMAGE["Local image decoding and catalog matching"]
    IMAGE -.-> VISION["Remote: images included with M1 / M2"]
    PLAN["Selected and reviewed image plan; foreground reply delivered"] -.-> GEN["Remote: asynchronous image API"]
    GEN --> ASSET["Local validation/storage, then normal delivery and receipts"]
    HISTORY["New conversation records and idle time"] -.-> CONSOL["Remote: memory consolidation"]
    CONSOL --> FACT["Local evidence-linked memory"]
    FACT -.-> INDEX["Remote: background embedding index"]
    TICK["Local heartbeat, weekly roster and settlement"] -.-> LIFE["Remote: life decisions within timing/quota"]
    WEATHER["Weather API: character city, every 15 min, no model"] --> TICK
    FAULT["Eligible GUI fault"] -.-> REC["Remote: optional visual recovery"]
    REC --> HOST["Host validates actions, identity, lease and receipt"]
    FAULT -.-> REPAIR["Remote: optional isolated code repair"]
    REPAIR --> VALIDATE["Offline validation and controlled idle deployment"]
    ALERT["Security/runtime fault"] --> NOTICE["Durable local record and optional external notifier"]
    classDef remote fill:#f3e8ff,stroke:#7e22ce,color:#3b0764,stroke-width:2px;
    classDef local fill:#eff6ff,stroke:#2563eb,color:#172554;
    classDef service fill:#ecfdf5,stroke:#059669,color:#064e3b;
    class ASR,EMB,VISION,GEN,CONSOL,INDEX,LIFE,REC,REPAIR remote;
    class INPUT,VOICE,MEMORY,IMAGE,PLAN,ASSET,HISTORY,FACT,TICK,FAULT,HOST,VALIDATE,ALERT,NOTICE local;
    class WEATHER service;
```

| Stage | Trigger and current limits |
| --- | --- |
| M1 generation | A mature input batch, using role configuration. The gate, retrieval, generation, review and existing retry share a 90-second budget. Expiry cancels the turn and preserves input without automatic replay or late delivery; GUI sending is separate. Character workers begin termination at 120 seconds with a further 10-second exit grace. A disconnected bounded worker also cancels its submitted model turn. Administrator work tasks retain their separate limits. |
| M2 review / M3 revision | Independent ephemeral sessions without execution tools; one revision and re-review. Each request has a 25-second budget; the review flow allows one transient-failure retry with a 15-second budget. |
| Speech ASR | Existing WeChat transcript first; otherwise configured ASR after local decoding. Cached by source, content and model; default request timeout 45 seconds. Ambiguous names, amounts and negation require confirmation. |
| Image understanding | Decoding and known-library matching are local. Images accompany generation/review when semantic understanding is needed; no mandatory extra vision request. |
| Media and image generation | Search configured assets first. A selected, approved generation plan is queued only after foreground delivery. Output uses normal sending; there is no additional M2 visual review of generated output. |
| Memory and embeddings | Facts, recent records and lexical retrieval are local. Query embeddings require useful old information and available configuration/indexes. Cache 24 hours; timeout defaults to one second, configurable 200–3000 ms; failure falls back locally. Consolidation needs new records and 45 seconds idle, with at least five minutes between attempts. |
| Life heartbeat | Local checks every 15 minutes while awake; sleep checks every two hours decide whether a dream was recalled. The current night window is 23:00–08:00, with actual delivered speech establishing temporary wakefulness. Decisions use `gpt-6-luna / low / default`; daytime model decisions retain the 45-minute minimum and 24-attempt cap. Delivered self-directed chat plans become time-bounded candidates. The model rates candidates using mood, energy and context; fixed per-turn random multipliers of 0.85–1.15 select the highest weighted score. Host time, location, energy, weather and budget checks still gate execution. Only completed actions become experiences; dreams remain explicitly separate. During sleep, group intake, participation and conversation background work pause; three distinct private messages from the same person within five minutes can trigger a combined reply. Waking skips overnight group backlog. |
| Character-city weather | The existing life daemon requests [Open-Meteo](https://open-meteo.com/en/docs) every 15 minutes while awake, or with the two-hour sleep heartbeat, using a configurable city reference point, default Hangzhou. Temperature, feels-like, precipitation, wind and six upcoming hourly points are weather-model data, not indoor measurements. Chats only read a shared disk cache; failure marks old data stale, and data over 90 minutes old become unknown. Severe precipitation, thunderstorms, strong gusts and extreme feels-like temperatures defer optional outdoor leisure without rescheduling work. Weather never directly awards or deducts mood points. |
| Visual recovery | When enabled for an eligible fault, `gpt-6.1-sol / high / default`, up to four decisions per delivery/recovery, 120 seconds each. Models propose judgments and constrained coordinates; the host checks identity, text and leases. After a send click, only receipt verification continues. |
| Isolated code repair | When enabled for a specific fault, an ephemeral Codex session edits an isolated copy. Default `gpt-6.1-sol / high / default`, with a 15-minute model-task limit. Failed, unchanged or cancelled faults do not start another model attempt until relevant code or diagnostic inputs change; the five-minute cooldown still applies. New chat pixels and elapsed time do not reopen a failure, and empty errors are not queued. Validation, unchanged-baseline and idle checks gate deployment; not every fault is automatically repairable. |
| OCR, process recovery, backups and notification delivery | Local RapidOCR/ONNX Runtime, supervision, backoff, cursor recovery, receipt checks and SQLite snapshots do not call a remote model. A short-lived hint at character generation start can overlap an already-due full GUI inspection with generation. Hints coalesce, ready deliveries take priority, inspections remain valid for 30 seconds, and manual takeover prevents scanning. Sending still checks the target and button; expired or unknown state requires a full inspection. External notification delivery is confirmed separately. |

Role examples are in [character-models.example.json](../character-models.example.json):

| Role | Model | Reasoning effort | Service tier |
| --- | --- | --- | --- |
| Participation (M0, API) | `gpt-5.6-luna` | `none` | `default` |
| Generation | `gpt-6-luna` | `none` | `fast` |
| Review | `gpt-6-luna` | `none` | `fast` |
| Text revision | `gpt-6-luna` | `none` | `fast` |

Life, consolidation, ASR, embeddings, image generation and code repair have their own configuration. Do not assume every request uses the same credentials or bill. Usage comes from provider-reported tokens, cached tokens and raw usage; missing usage remains unknown and costs are not inferred without prices.

The simulated ledger settles locally in Beijing time. The default monthly salary is CNY 6,000 on the 15th; rent, utilities and savings settle at the start of the month. The CNY 45 daily food budget is charged as 9/18/18 at 08:00/13:00/20:00. Confirmed life purchases are charged once upon completion, not when merely planned. Amounts and `salaryDay` (1–28) are configurable in `character-life/metrics-config.json`. `finance.nextSalaryDate` reflects the next actual payment. The reserve covers daily expenses, month-start rent, utilities, automatic savings and emergency funds before that payment; reserving money does not debit cash. The existing monthly salary key prevents a second payment after a payday change; recorded history is retained.

The sender batches adjacent conversation-search and native-mention actions under the existing UI lock and delivery lease. A normal mention selection uses two batches instead of eight desktop-control calls. Differential screenshots, unique member matching, exact draft checks and server receipts remain in place. Expiry or a failed step stops the batch without replay. Review output-format instructions are shorter; the full evidence and independent review are retained.

Only one heavy background job is admitted at a time. Admission now covers generation, queued replies, GUI sending and receipt confirmation; work already running continues to completion. Old job-status files are skipped by modification time. Existing memory and swap settings are retained without additional resident workers. Heartbeat export includes Markdown and an HTML table with stacked value/change/reason cells and a wider event column.

## Operating boundaries

The verified WeChat source directory is mounted read-only, and the reader container has no network. OCR runs independently without a remote OCR API. The official visible client, shared UI lock and durable lease govern sending. Browser interaction holds the same lock until the last interactive connection closes. Inspect in-flight jobs after takeover; automatic replay is not guaranteed.

Systemd and local backoff recover process faults. Cursors, queues and receipts reduce missed intake and duplicate delivery without guaranteeing unattended recovery at every interruption point. Account verification and ambiguous send state stay held for inspection. A verified image without an exact receipt can remain pending on its own. Login recovery can be enabled for the remembered account. Duplicate prevention does not guarantee freedom from platform account restrictions.

Backups use SQLite's backup API and manifest verification for individually consistent databases, not one transaction across every database. Restore drills write to new directories. Keep credentials, chats, private assets and backups out of the repository.

## Source entry points

| Area | Files |
| --- | --- |
| Intake, media, GUI and recovery | [database_operator.py](../desktop/database_operator.py), [rpc.py](../desktop/db-worker/rpc.py), [transport_recovery.py](../desktop/transport_recovery.py) |
| Durable transport and group participation | [store.ts](../src/desktop/store.ts), [channel.ts](../src/desktop/channel.ts), [room-context.ts](../src/desktop/room-context.ts) |
| Batching, generation and review | [message-queue.ts](../src/message-queue.ts), [main.ts](../src/main.ts), [character-review.ts](../src/character-review.ts), [character-models.ts](../src/character-models.ts) |
| Memory and media | [memory.ts](../src/memory.ts), [semantic-memory.ts](../src/semantic-memory.ts), [asr.ts](../src/media/asr.ts), [generated-images.ts](../src/generated-images.ts) |
| Background work and takeover | [consolidation.ts](../src/consolidation.ts), [life-scheduler.ts](../src/life-scheduler.ts), [manual_control.py](../desktop/manual_control.py), [selkies_manual_control.py](../desktop/selkies_manual_control.py) |

## Databases and release scope

V1.2.0 keeps the SQLite, FTS5 and sqlite-vec stack. The read path retrieves scoped candidates and checks current source versions. Background work updates event versions, source-linked summaries and indexes. [Database schemas](DATABASE.en.md)
