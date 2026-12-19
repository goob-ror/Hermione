# Hermione v2

A local AI agent that runs on your own machine: chat with any model endpoint, code with a verified
agent, read and write documents, talk by voice, and see a Live2D avatar react while she works.

This repository is a rewrite of Hermione-withAvatar (v1). v1 stays in daily use until the phase 3
gate in [docs/ROADMAP.md](docs/ROADMAP.md) passes.

## Status

Phase 1 (core and chat), in progress. What works today:

- Chat with any OpenAI-compatible, Anthropic or Ollama endpoint: streaming, saved chats, Stop,
  thinking shown apart, a fallback model when one is out of quota.
- Tools: read, search, edit and write files in the chat's folder, and run commands. Edits and
  commands wait for approval; file changes can be reviewed and undone.
- Documents: read DOCX, PDF, XLSX and PPTX; write DOCX, PDF, XLSX and PPTX; design PDF and PNG
  pages (needs Chrome or Edge).
- Web (off until switched on): search, read pages and PDFs, capture pages as pictures the model
  can look at. Searches go to Exa's public service. Captures need Chrome or Edge.
- Questions with options to pick from, and pictures shown in the chat.
- Permission modes per chat: Ask first, Auto (rules, then a check by the model, then you) and
  Don't ask. Dangerous steps ask in every mode.
- Connectors (MCP): local programs and web services, added from an address, a command or the JSON in
  a server's instructions. Their tools are loaded only when needed. No browser sign-in (OAuth) yet.
- Skills: folders with a `SKILL.md`. Hermione's own live in `skills/` in the data folder; those in
  `~/.claude/skills` and `~/.agents/skills` are found too, and stay off until switched on.
- Memory: short notes about you, known in every chat and sent to your provider with each request.
  Read and delete them in Settings. She can also search your earlier chats by words, on your computer;
  only the lines found go to the provider. Long chats are summed up in the background for the model; you
  still see everything.
- Own checks: changed JSON, YAML, JavaScript and documents are opened again, and she is reminded
  once to run the project's tests when code changed.
- API keys are encrypted in the database, with a master key kept in Windows Credential Manager or
  the Linux keyring (Secret Service).
- `apps/web`: chat, approvals, document and changes panel, attachments, providers, themes.
- `native/supervisor`: skeleton only; nothing uses it yet.

Not there yet: signing in to connectors,
reading scanned documents, coding features beyond the basic tools, voice, the Live2D avatar.

## Layout

| Path | Language | What it is |
| --- | --- | --- |
| `apps/core` | TypeScript | The agent service: API, events, providers, later agent and tools |
| `apps/web` | TypeScript | Browser UI |
| `apps/desktop` | TypeScript | Electron shell (placeholder until phase 3) |
| `packages/protocol` | TypeScript → JSON Schema | Commands, events and config shapes |
| `native/supervisor` | Rust | Starts, restarts and sandboxes every process |
| `bench/` | | Coding tasks used to compare v1 and v2 |
| `docs/` | | Architecture, requirements, workflows, decisions, roadmap |

## Run

Requires Node 24+ and, for the supervisor, Rust 1.85+.

```sh
npm install
npm run check          # generate schemas, typecheck, test
npm run dev:core       # core on http://127.0.0.1:7420
npm run dev:web        # web UI on http://127.0.0.1:5173
npm run test:native    # Rust supervisor tests
```

The core prints where its token file is. The web UI's dev server reads it for you.
For local development, copy `apps/core/.env.example` to `apps/core/.env` so the data folder
is `.hermione/` in this repo (ignored by git).

On Windows the default Rust toolchain needs the Visual Studio C++ Build Tools for its linker.
Without them, use the GNU toolchain: `cargo +stable-x86_64-pc-windows-gnu test --manifest-path native/Cargo.toml`.

## Documents

- [Architecture](docs/ARCHITECTURE.md)
- [Requirements](docs/REQUIREMENTS.md)
- [Workflows and pipelines](docs/WORKFLOWS.md)
- [Decisions](docs/DECISIONS.md)
- [Roadmap and gates](docs/ROADMAP.md)
