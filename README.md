# Gap Loop Protocol (GLP)

> **An open protocol for connecting running applications to humans and coding agents so production gaps turn into verified fixes.**

*Status: Draft Specification v0.1 · Open for discussion and reference implementations*

---

## Why GLP?

Modern software—and especially AI-powered software—never handles 100% of reality on day one. Every production app hits **gaps**: an AI assistant gives a mediocre answer to a recurring question, a parser encounters an unsupported file structure, a workflow drops an edge case.

Today, every team solves this with fragile, one-off glue code: a bespoke `/admin` inbox per app, custom Slack or email alerts, ad-hoc bug exports, and manual copy-pasting into coding agents. Connecting $N$ production apps to $M$ operator tools (desktop inbox, Slack, email, coding agents) creates an **$N \times M$ integration problem**.

The **[Model Context Protocol (MCP)](https://modelcontextprotocol.io)** solved one half of the AI integration problem: how *agents pull tools and data* (`Agent → Tools`).

**GLP solves the closed-loop counterpart:** how *running applications escalate unresolved gaps to an operator (human + coding agents), package reproducible evidence, and ingest verified fixes back into production* (`App ↔ Operator`).

```text
  MCP:   Coding Agent  ──────────▶  Tools & Data Sources
  GLP:   Production App ─────────▶  Operator Hub (Human + Agents) ──▶ Verified Fix
```

---

## Architecture

GLP follows a decoupled three-part architecture inspired by MCP's host/client/server model:

```text
+-----------------------+   +-----------------------+   +-----------------------+
|   GLP App (Producer)  |   |   GLP App (Producer)  |   |   GLP App (Producer)  |
|   e.g. AI Chat App    |   |   e.g. Design Parser  |   |   e.g. Any SaaS App   |
|   exposes /_loop/*    |   |   exposes /_loop/*    |   |   exposes /_loop/*    |
+-----------+-----------+   +-----------+-----------+   +-----------+-----------+
            |                           |                           |
            +---------------------------+---------------------------+
                                        |  HTTPS + JSON (Bearer Auth)
                                        |  + optional signed outbox webhooks
                                        v
+-------------------------------------------------------------------------------+
|                           GLP Hub (Operator Host)                             |
|                                                                               |
|  • Unified multi-app inbox (ranked by real user demand)                       |
|  • Dynamic Data-Lane forms (auto-rendered from each app's JSON Schema)        |
|  • One-click Evidence Kit download / worktree handoff                         |
|  • Optional MCP Server export (lets any coding agent pull gaps directly)      |
+------------------------+-----------------------------+------------------------+
                         |                             |
          Pluggable Notifier Interface            MCP Tools (5)
        +----------------+----------------+            |
        v                v                v            v
  Desktop / OS         Slack           Email /    Coding Agents
   (built-in)        (webhook)         Custom   (Antigravity, Claude,
                                                 Codex, Cursor, etc.)
```

### Participants

1. **GLP App (Producer):** Any running application that detects unhandled gaps, stores them in its own database, and exposes the `/_loop/*` HTTP+JSON contract.
2. **GLP Hub (Operator Host):** A single desktop, web, or CLI console that connects to any number of GLP Apps, ranks open gaps by demand, renders Data-Lane resolution forms from each app's manifest, and bridges Code-Lane fix kits to coding agents.
3. **Notifiers & Coding Agents (Consumers):** Swappable notification transports (OS tray, Slack, email, custom CLI) and AI coding agents that connect to the Hub (natively or via MCP).

---

## Core Design Principles

1. **The app owns the inbox.** Gaps, evidence, and resolution state live in the app's own database. Hubs and notification channels are replaceable views and bells—if a Hub or Slack workspace is offline for a week, zero data is lost.
2. **Two explicit resolution lanes.**
   - **Data lane:** Instant, schema-validated patches applied live with zero code deploy (e.g., publishing a canonical cached answer, closing an edge case with a user-facing notice, adding a routing rule).
   - **Code lane:** A reproducible Evidence Kit handed to a human or coding agent, closed only when a verified commit or release is registered.
3. **Manifest-driven UI.** Like MCP tool schemas, each app declares its resolution lanes using **JSON Schema**. One Hub can operate completely different applications with zero app-specific UI code.
4. **Transport-agnostic notifications.** Outbound alerts flow through a minimal `Notifier` interface fed by an `outbox` table with retries. Swap Slack, email, desktop notifications, or custom channels without touching application logic.
5. **Explicit privacy boundaries.** Every Evidence Kit declares a `pii` classification (`none`, `redacted`, `present`) and must never include credentials or API keys.

---

## Core Primitives

GLP standardizes four primitives:

| Primitive | Endpoint | Role |
|---|---|---|
| **Manifest** | `GET /_loop/manifest` | Declares app identity, capabilities, and JSON-Schema resolution lanes. |
| **Gaps** | `GET /_loop/gaps` | Deduplicated unhandled realities ranked by real user demand (`demandCount`). |
| **Evidence Kits** | `GET /_loop/gaps/:id/kit` | Self-contained, reproducible fix bundles (`promptMd`, evidence, artifacts, `verifyHint`). |
| **Resolutions** | `POST /_loop/gaps/:id/resolve`<br>`POST /_loop/releases` | Applies a live Data-Lane patch or registers a verified Code-Lane release. |

---

## Wire Specification (v0.1)

### Authentication

- **Hub → App:** `Authorization: Bearer <LOOP_SECRET>` over HTTPS (or `127.0.0.1` in local development), verified with constant-time comparison.
- **App → Hub webhooks:** `X-Loop-Signature: sha256=<hex_hmac>` computed over the raw request body using the same shared secret.
- **Errors:** Standard HTTP status codes (`400`, `401`, `404`, `409`, `422`) with JSON body `{ "error": "<machine_code>", "message": "<human_message>" }`.

### 1. `GET /_loop/manifest`

Returns the app's metadata, optional capabilities, and resolution lanes.

```json
{
  "protocolVersion": "0.1",
  "app": {
    "id": "knowledge-chat",
    "name": "Knowledge Chat",
    "repo": "org/knowledge-chat"
  },
  "capabilities": {
    "askUser": false,
    "releases": true,
    "webhooks": true
  },
  "lanes": [
    {
      "id": "canonical_answer",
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
      "id": "code_fix",
      "kind": "code",
      "label": "Code or prompt release",
      "description": "Register a verified commit that resolves one or more gaps.",
      "inputSchema": {
        "type": "object",
        "required": ["commitSha"],
        "properties": {
          "commitSha": { "type": "string" },
          "notes": { "type": "string" }
        }
      }
    }
  ]
}
```

### 2. `GET /_loop/gaps`

Query parameters: `status` (`open`, `in_progress`, `resolved`, `dismissed`), `sort` (`demand` default, or `recent`), `limit` (default `50`).

```json
{
  "gaps": [
    {
      "id": "gap_01J9X...",
      "signature": "cluster:recurring-concept-gap",
      "title": "Users asking for plain-English explanation of core concept X",
      "summary": "11 users hit a cache miss on concept X; live replies were overly technical.",
      "status": "open",
      "suggestedLane": "canonical_answer",
      "demandCount": 11,
      "urgency": "normal",
      "firstSeenAt": "2026-11-28T10:12:00Z",
      "lastSeenAt": "2026-11-28T16:40:00Z",
      "resolvedAt": null,
      "resolvedBy": null,
      "tags": ["cache-miss"]
    }
  ]
}
```

Apps deduplicate recurring gaps using `signature` (a structural hash, error fingerprint, or semantic cluster ID): when an identical gap occurs while `open` or `in_progress`, the app increments `demandCount` and updates `lastSeenAt` rather than creating duplicates.

### 3. `PATCH /_loop/gaps/:id`

Claims or updates a gap's status (`open` ↔ `in_progress`) so multiple operators or agents do not collide, or dismisses it (`{ "status": "dismissed", "reason": "..." }`).

### 4. `GET /_loop/gaps/:id/kit`

Returns a self-contained **Evidence Kit** ready for human review or direct handoff to a coding agent.

```json
{
  "gapId": "gap_01J9X...",
  "generatedAt": "2026-11-28T16:45:00Z",
  "pii": "redacted",
  "promptMd": "# Fix Kit: gap_01J9X...\n\n## Observed Gap\n...\n## Acceptance Criteria\n...",
  "evidence": {
    "sampleInputs": ["..."],
    "sampleOutputs": ["..."]
  },
  "artifacts": [
    {
      "name": "fixture.json",
      "contentType": "application/json",
      "content": "{...}"
    }
  ],
  "verifyHint": "npm test"
}
```

Large or binary artifacts (e.g., design files, recordings, dumps) use `"url"` (a short-lived signed download URL) instead of inline `"content"`.

### 5. `POST /_loop/gaps/:id/resolve` (Data Lane)

Applies a Data-Lane resolution validated against the lane's `inputSchema`.

```json
{
  "lane": "canonical_answer",
  "input": {
    "topicSlug": "concept-x",
    "triggers": ["explain concept X", "how does X work"],
    "answer": "Concise, canonical explanation..."
  }
}
```

On success (`200 OK`), the app atomically applies the data update and marks the gap `resolved` with `resolvedBy: { "lane": "canonical_answer", "ref": "concept-x" }`.

### 6. `POST /_loop/gaps/:id/ask` *(Optional)*

Available when `capabilities.askUser` is `true`. Sends a clarifying question to an affected user (`{ "targetId": "...", "question": "..." }`). When the user responds inside the app, the app emits a `gap.user_replied` webhook event.

### 7. `POST /_loop/releases` *(Optional — Code Lane)*

Available when `capabilities.releases` is `true`. Registers or activates a verified code release and closes the gaps it fixes:

```json
{
  "lane": "code_fix",
  "version": "2026-11-28-a1b2c3d",
  "commitSha": "a1b2c3d4e5f6",
  "resolvesGapIds": ["gap_01J9X..."],
  "input": {
    "notes": "Updated router and added regression test."
  }
}
```

---

## Outbox Webhooks & Pluggable Notifiers

Apps queue outbound events in their own `outbox` table and retry failed deliveries asynchronously (e.g., every 30 s, up to 5 tries) without blocking user traffic.

### Event Payload

```json
{
  "eventId": "evt_01J9Y...",
  "type": "gap.threshold_crossed",
  "appId": "knowledge-chat",
  "occurredAt": "2026-11-28T16:40:00Z",
  "gap": {
    "id": "gap_01J9X...",
    "title": "Users asking for plain-English explanation of core concept X",
    "demandCount": 3,
    "suggestedLane": "canonical_answer",
    "urgency": "normal"
  },
  "consoleUrl": "http://localhost:4321/apps/knowledge-chat/gaps/gap_01J9X..."
}
```

Standard event types: `gap.opened`, `gap.threshold_crossed`, `gap.user_replied`, `release.activated`.

### Two-Speed Noise Control (Recommended)

To protect operator focus as traffic grows:
- **Instant notification:** Only when `urgency === "high"` or `gap.threshold_crossed` (e.g., `demandCount` hits `3`, `10`, `25`).
- **Quiet inbox + daily digest:** Single-occurrence (`demandCount === 1`) gaps wait quietly in the Hub sorted by demand.

### Minimal Notifier Adapter Interface

```ts
export interface Notifier {
  name: string;
  send(event: LoopWebhookEvent): Promise<void>;
}
```

Any transport—built-in OS notifications, Slack webhook, email digest, or custom desktop chat—is a ~20–40 line adapter.

---

## MCP Interoperability

GLP complements MCP directly. A GLP Hub can run as an **MCP Server** (stdio or streamable HTTP), exposing all connected production apps to any MCP-compatible coding agent via five standard tools:

| MCP Tool | Maps To |
|---|---|
| `loop_list_apps()` | Lists registered GLP Apps and their manifests |
| `loop_list_gaps({ appId?, status?, minDemand? })` | `GET /_loop/gaps` across one or all apps |
| `loop_get_kit({ appId, gapId })` | `GET /_loop/gaps/:id/kit` |
| `loop_resolve_data({ appId, gapId, lane, input })` | `POST /_loop/gaps/:id/resolve` |
| `loop_register_release({ appId, version, commitSha, resolvesGapIds })` | `POST /_loop/releases` |

This lets a human handle 30-second **Data Lane** updates in the Hub UI while coding agents pull **Code Lane** fix kits directly into local worktrees, run `verifyHint`, and register verified releases.

---

## Reference Use Cases

### 1. AI Chat & Knowledge App
- **Gaps:** Semantic cache misses on recurring conceptual questions, user confusion/friction signals, or eval regressions.
- **Data Lane:** Author a concise canonical explanation once → stored in SQLite cache → served to future users at near-zero token cost and consistent quality.
- **Code Lane:** Download an anonymized transcript + `promptMd` kit to tighten routing, prompts, or backend logic; verify with automated evals.

### 2. Design-to-Code Compiler App
- **Gaps:** Unsupported or unclassified design nodes grouped by structural signature.
- **Data Lane:** Close an unsupported feature with a user-facing notice, or send a clarifying question to a specific customer.
- **Code Lane:** Download the source file + parser report + `promptMd` kit into a worktree, fix the parser, ship a versioned release folder, and automatically re-import waiting pages.

---

## Roadmap

- [ ] **v0.1 Specification:** Freeze core JSON Schemas (TypeScript → JSON Schema) after validating against two distinct real-world apps (an AI chat/knowledge app and a design-to-code compiler).
- [ ] **Reference Hub:** Minimal local Node + web Operator Hub with dynamic schema forms, Slack/OS notifiers, and MCP server mode.
- [ ] **SDKs:** Lightweight zero-dependency helpers (`glp-server` for Node/TypeScript and Python) to add `/_loop/*` + `outbox` to any app in under 100 lines.

---

## Contributing & License

Feedback, protocol critiques, and reference implementations are welcome via Issues and Pull Requests.

Released under the **MIT License**.
