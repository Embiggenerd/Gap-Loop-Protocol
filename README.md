# Gap Loop Protocol (GLP)

> **An open protocol that lets any running application send unhandled gaps and reproducible fix kits to one operator hub so humans and coding agents can push verified data patches or code releases straight back into production.**

*Status: Draft Specification v0.2 · Open for discussion and reference implementations*

---

## Why GLP?

Every production app—especially AI-powered apps—hits **gaps**: an AI gives a mediocre answer to a recurring question, a parser hits an unsupported file feature, a workflow misses an edge case.

Today, every app builds its own fragile admin inbox, Slack/email alerts, bug-export scripts, and release glue. Connecting $N$ production apps to $M$ operator tools creates an **$N \times M$ integration problem**.

The **[Model Context Protocol (MCP)](https://modelcontextprotocol.io)** solved how *agents pull tools and context* (`Agent → Tools`).  
**GLP solves the closed-loop counterpart:** how *running applications escalate unhandled gaps to an operator (human + coding agents) and ingest verified fixes back into production* (`App ↔ Operator`).

```text
  MCP:   Coding Agent  ──────────▶  Tools & Data Sources
  GLP:   Production App ─────────▶  Operator Hub (Human + Agents) ──▶ Verified Fix
```

---

## Architecture

```text
+-----------------------+   +-----------------------+   +-----------------------+
|   GLP App (Producer)  |   |   GLP App (Producer)  |   |   GLP App (Producer)  |
|   e.g. AI Chat App    |   |   e.g. Design Parser  |   |   e.g. Any SaaS App   |
|   exposes /_loop/*    |   |   exposes /_loop/*    |   |   exposes /_loop/*    |
+-----------+-----------+   +-----------+-----------+   +-----------+-----------+
            |                           |                           |
            +---------------------------+---------------------------+
                                        |  HTTPS + JSON (Bearer Auth)
                                        |  + optional signed outbox webhook
                                        v
+-------------------------------------------------------------------------------+
|                           GLP Hub (Operator Host)                             |
|                                                                               |
|  • Unified multi-app inbox (ranked by real user demand)                       |
|  • Dynamic action forms (auto-rendered from each app's JSON Schema)           |
|  • One-click Evidence Kit export / local worktree handoff                     |
|  • Optional MCP Server export (4 tools for coding agents)                     |
|  • Pluggable alerts (OS tray, Slack, email, custom — Hub's choice)            |
+-------------------------------------------------------------------------------+
```

### Participants

1. **GLP App (Producer):** Any running application that detects unhandled gaps, owns its own gap inbox in its database, and exposes the 4 `/_loop/*` HTTP+JSON endpoints.
2. **GLP Hub (Operator Host):** A desktop, web, or CLI console that connects to any number of GLP Apps, ranks open gaps by demand, renders action forms from each app's manifest, alerts the operator via whichever channel they prefer, and bridges fix kits to coding agents.
3. **Coding Agents (Consumers):** Any AI coding agent (Antigravity, Claude Code, Codex, Cursor, etc.) pulling fix kits from the Hub natively or via MCP.

---

## Core Principles

1. **The app owns the inbox.** Gaps, evidence, and state live in the app's own database. Hubs and alert channels (Slack, email, desktop) are replaceable views and bells—if a Hub is offline for a week, nothing is lost.
2. **Manifest-driven actions (like MCP tools).** Every app declares its actions—both instant **data** updates (zero deploy) and versioned **code** releases—using **JSON Schema** in `GET /_loop/manifest`. One Hub operates completely different apps with zero app-specific UI code.
3. **Demand-ranked deduplication.** Apps group recurring gaps by `signature` and increment `demandCount`, so operators always fix what affects the most users first.
4. **Explicit privacy boundaries.** Every Evidence Kit declares `pii` (`none`, `redacted`, `present`) and must never include credentials or API keys.

---

## Wire Specification (v0.2)

GLP has **4 HTTP+JSON endpoints** and **1 optional outbound webhook event**.

### Authentication & Errors

- **Hub → App:** `Authorization: Bearer <LOOP_SECRET>` over HTTPS (or `127.0.0.1` in local dev), verified with constant-time comparison.
- **App → Hub webhook:** `X-Loop-Signature: sha256=<hex_hmac>` computed over the raw request body using the same secret.
- **Errors:** Standard HTTP status codes (`400`, `401`, `404`, `409`, `422`) with `{ "error": "<machine_code>", "message": "<human_message>" }`.

---

### 1. `GET /_loop/manifest`

Declares the app and every action the operator (or agent) can run on its gaps.

```json
{
  "protocolVersion": "0.2",
  "app": {
    "id": "knowledge-chat",
    "name": "Knowledge Chat",
    "repo": "org/knowledge-chat"
  },
  "actions": [
    {
      "name": "canonical_answer",
      "kind": "data",
      "label": "Publish cached answer",
      "description": "Write a canonical explanation directly to the cache (0-token future hits).",
      "inputSchema": {
        "type": "object",
        "required": ["topicSlug", "triggers", "answer"],
        "properties": {
          "topicSlug": { "type": "string" },
          "triggers": { "type": "array", "items": { "type": "string" } },
          "answer": { "type": "string" },
          "deepAnswer": { "type": "string" }
        }
      }
    },
    {
      "name": "register_release",
      "kind": "code",
      "label": "Register code release",
      "description": "Register a verified commit/release and close the gaps it resolves.",
      "inputSchema": {
        "type": "object",
        "required": ["commitSha"],
        "properties": {
          "commitSha": { "type": "string" },
          "version": { "type": "string" },
          "notes": { "type": "string" }
        }
      }
    },
    {
      "name": "claim",
      "kind": "data",
      "label": "Claim gap",
      "description": "Mark a gap in_progress (or back to open) so operators do not collide.",
      "inputSchema": {
        "type": "object",
        "required": ["status"],
        "properties": {
          "status": { "type": "string", "enum": ["open", "in_progress", "dismissed"] },
          "reason": { "type": "string" }
        }
      }
    }
  ]
}
```

- `kind`: `"data"` (applied live, zero code deploy—covers cached answers, notices, asking a user a question, claiming/dismissing) or `"code"` (registers a verified code/prompt release).

### 2. `GET /_loop/gaps`

Lists gaps. Query parameters: `status` (`open` default, `in_progress`, `resolved`, `dismissed`), `sort` (`demand` default, or `recent`), `limit` (default `50`).

```json
{
  "gaps": [
    {
      "id": "gap_01J9X...",
      "signature": "cluster:recurring-concept-gap",
      "title": "Users asking for plain-English explanation of core concept X",
      "summary": "11 users hit a cache miss on concept X; live replies were overly technical.",
      "status": "open",
      "suggestedAction": "canonical_answer",
      "demandCount": 11,
      "firstSeenAt": "2026-11-28T10:12:00Z",
      "lastSeenAt": "2026-11-28T16:40:00Z",
      "tags": ["cache-miss"]
    }
  ]
}
```

When an identical `signature` occurs again while `open` or `in_progress`, the app increments `demandCount` and updates `lastSeenAt` instead of creating a duplicate.

### 3. `GET /_loop/gaps/:id/kit`

Returns a self-contained **Evidence Kit** for human review or direct handoff to a coding agent.

```json
{
  "gapId": "gap_01J9X...",
  "pii": "redacted",
  "promptMd": "# Fix Kit: gap_01J9X...\n\n## Observed Gap\n...\n## Acceptance Criteria\n...",
  "artifacts": [
    {
      "name": "evidence.json",
      "contentType": "application/json",
      "content": "{\"sampleInputs\":[\"...\"],\"sampleOutputs\":[\"...\"]}"
    },
    {
      "name": "source.fig",
      "contentType": "application/octet-stream",
      "url": "https://storage.example/signed-short-lived-url"
    }
  ],
  "verifyHint": "npm test"
}
```

Small text/JSON artifacts use `"content"`; large or binary files use a short-lived signed `"url"`.

### 4. `POST /_loop/actions/:name`

Executes any action declared in the manifest against one or more gaps (`gapIds`), validating `input` against that action's `inputSchema`.

```json
{
  "gapIds": ["gap_01J9X..."],
  "input": {
    "topicSlug": "concept-x",
    "triggers": ["explain concept X", "how does X work"],
    "answer": "Concise, canonical explanation..."
  }
}
```

- **Data actions** apply immediately and return `{ "ok": true, "updatedGapIds": ["gap_01J9X..."], "ref": "concept-x" }`.
- **Code actions** (e.g., `register_release`) can resolve multiple `gapIds` in one call after running any app-specific verification or re-import.

---

## Optional Outbound Webhook (`gap.updated`)

For real-time updates without polling, apps queue a single event shape in their own `outbox` table and retry delivery asynchronously (e.g., every 30 s, up to 5 attempts) without blocking user requests:

```json
{
  "eventId": "evt_01J9Y...",
  "type": "gap.updated",
  "reason": "threshold",
  "appId": "knowledge-chat",
  "occurredAt": "2026-11-28T16:40:00Z",
  "gap": {
    "id": "gap_01J9X...",
    "title": "Users asking for plain-English explanation of core concept X",
    "status": "open",
    "demandCount": 3,
    "suggestedAction": "canonical_answer",
    "tags": ["cache-miss"]
  }
}
```

Standard `reason` values: `"opened"`, `"threshold"`, `"replied"`, `"resolved"`.

**Recommended noise control:** Emit instant webhooks on `"threshold"` (e.g., `demandCount` crosses `3`, `10`, `25`), `"replied"`, or gaps tagged `"critical"`; let single-occurrence gaps sit quietly in `GET /_loop/gaps` for batch review.

---

## MCP Interoperability

A GLP Hub can run as a standard **MCP Server**, exposing every connected app to coding agents via **4 tools** that map 1-to-1 to the 4 endpoints:

| MCP Tool | Maps To |
|---|---|
| `loop_list_apps()` | `GET /_loop/manifest` for all registered apps |
| `loop_list_gaps({ appId?, status?, minDemand? })` | `GET /_loop/gaps` |
| `loop_get_kit({ appId, gapId })` | `GET /_loop/gaps/:id/kit` |
| `loop_run_action({ appId, action, gapIds, input })` | `POST /_loop/actions/:name` |

---

## Reference Use Cases

### 1. AI Chat & Knowledge App
- **Gaps:** Semantic cache misses on recurring conceptual questions, user confusion signals, or eval regressions.
- **Actions:** `canonical_answer` (`data`: writes directly to SQLite cache for 0-token future hits), `register_release` (`code`: prompt/router/backend fix verified by evals).
- **Artifacts:** `evidence.json` (redacted transcripts + nearest cache entries) + `promptMd`.

### 2. Design-to-Code Compiler App
- **Gaps:** Unsupported or unclassified design nodes grouped by structural signature.
- **Actions:** `wont_do` (`data`: closes with customer notice and unlocks waiting pages), `ask_customer` (`data`: posts clarifying question to a customer), `register_release` (`code`: activates release folder, re-imports locked pages, notifies customers).
- **Artifacts:** Signed URLs for source design file + parser report + `promptMd`.

---

## Roadmap

- [ ] **v0.2 Validation:** Implement the 4 endpoints on two real apps (an AI chat/knowledge app and a design-to-code compiler) and freeze JSON Schemas.
- [ ] **Reference Hub:** Minimal local Node + web Hub with schema-driven action forms, pluggable alerts (OS/Slack/email), and 4-tool MCP server mode.
- [ ] **SDKs:** Zero-dependency `glp-server` helpers (Node/TypeScript and Python) to add `/_loop/*` + `outbox` to any app in under 100 lines.

---

## Contributing & License

Feedback, protocol critiques, and reference implementations are welcome via Issues and Pull Requests.

Released under the **MIT License**.
