# Development backlog

[简体中文](ROADMAP.md) · **English**

## Integrated Windows desktop app

Planned. One Windows app would host WeChat, memory, the life heartbeat, and the live chat API on the same PC.

- Embed the existing WeChat desktop with WebView2. The first prototype will run the WeChat, database reader, and OCR containers in WSL 2. Opening the WeChat tab grants manual control. Leaving it releases control so automatic replies can resume.
- Keep SQLite, FTS5, and sqlite-vec. Migrate conversations, facts, events, relationships, life accounts, media references, and delivery checkpoints. Enable one sender during cutover and reconcile outstanding deliveries.
- Configure models per role. Start with Chat Completions and Responses, and validate conversation continuity, tools, cancellation, and media support. Configure the embedding model separately.
- Give the live client one API address for chat, idle turns, and playback feedback. Keep the existing message collector, speech, character renderer, and OBS integration.

For one developer familiar with the project and one x64 Windows 11 PC with WSL 2, the cumulative estimates are 2–3 working days for the on-device prototype, 7–12 for a usable single-PC build, and 20–30 for installation, migration, and restart and sleep recovery checks. First verify login in the embedded window, text and image acknowledgements, and an automatic reply after manual control ends.
