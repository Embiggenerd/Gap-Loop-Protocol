# Gap Loop Protocol (GLP)

> **An open, application-layer protocol built on MCP that lets any running application expose unhandled gaps and reproducible fix kits on one `/glp` endpoint—so coding agents and operator hubs can inspect, approve, and ship verified data fixes or code releases straight back into production.**

*Status: Draft Specification v0.3 · Written as both a wire/schema spec and an implementation guide for engineers and coding agents*

---

## Why GLP?

Every production app—especially AI-powered apps—hits **gaps**: an AI gives a mediocre answer to a recurring question, a parser hits an unsupported file feature, a workflow misses an edge case.

Today, every app builds its own fragile admin inbox, alert scripts, bug-export glue, and release hooks. Connecting $N$ production apps to $M$ operator tools creates an **$N \times M$ integration problem**.

The **[Model Context Protocol (MCP)](https://modelcontextprotocol.io)** already solves the transport and tool-calling layer (JSON-RPC 2.0 over Streamable HTTP, `initialize`, `tools/list`, `tools/call`, and SSE). **GLP layers an application-level feedback-loop protocol on top of MCP**—the same way OIDC builds on OAuth 2.0, or MCP itself builds on JSON-RPC 2.0. MCP provides the wire framing; GLP standardizes the interoperable contract between independent apps and hubs/agents: 3 core tool schemas (`list_gaps`, `get_kit`, `update_gaps`), a shared gap state machine, PII-bounded Evidence Kits, and gap-update notifications:

```text
             ┌──────────── gap + fix kit (via /glp) ────────────┐
             │                                                  ▼
     +----------------+                                +------------------+
     | Production App |                                | Operator + Agent |
     | (owns inbox,   |                                | (direct via MCP  |
     |  serves /glp)  |                                |  or via a Hub)   |
     +-------▲--------+                                +--------+---------+
             │                                                  │
             └─── verified fix (live data via /glp, or code) ───┘
```

---

## Architecture

Every GLP-enabled app mounts standard **MCP Streamable HTTP** at **`/glp`** (or, if the app already has a private operator-only `/mcp` server, simply registers the GLP tools on it).

- **Day 1 (zero infrastructure):** Add `https://<app>/glp` as an MCP server in Claude Code, Antigravity, Cursor, or Codex with a Bearer token. Per-tool client approval gives you human-in-the-loop safety immediately—no Hub, no bridge, no custom REST client.
- **At scale ($N$ apps):** Put a thin **GLP Hub** in front of $N$ `/glp` endpoints to aggregate demand-ranked gaps across apps, run multi-agent review, forward alerts, and auto-render approval forms from each app's `tools/list` JSON Schemas.

```text
+-----------------------+   +-----------------------+   +-----------------------+
|   GLP App (Producer)  |   |   GLP App (Producer)  |   |   GLP App (Producer)  |
|   e.g. AI Chat App    |   |   e.g. Design Parser  |   |   e.g. Any SaaS App   |
|   POST/GET /glp (MCP) |   |   POST/GET /glp (MCP) |   |   POST/GET /glp (MCP) |
+-----------+-----------+   +-----------+-----------+   +-----------+-----------+
            |                           |                           |
            +---------------------------+---------------------------+
                                        |  Standard MCP Streamable HTTP (Bearer Auth)
                                        |  POST /glp (pull & actions)
                                        |  GET  /glp (optional resumable SSE push)
                                        v
+-------------------------------------------------------------------------------+
|               Coding Agent (Direct)  OR  GLP Hub (Multi-App)                  |
|                                                                               |
|  • Direct: any MCP coding agent calls tools on /glp with per-tool approval    |
|  • Hub: unified demand-ranked inbox across N apps + dynamic schema forms      |
|  • Compression Pyramid (Agent Room → Technical Brief → Human Brief)           |
|  • Human approval gate + swappable executors (Live Data, CI/CD, Direct VPS)   |
+-------------------------------------------------------------------------------+
```

### Why `/glp` as the default path?

- **Clean isolation from public `/mcp`:** An app can expose a customer-facing MCP server at `/mcp` while keeping operator gap tools isolated at `/glp` with a separate `GLP_SECRET` (or blocked at public ingress and reachable only over Tailscale / private network).
- **Drop-in on private `/mcp`:** If an app already runs a private operator-only `/mcp` server, you do not need a separate path—just add the 3 core tools and your app's fix tools to it.

---

## Core Principles

1. **The app owns the inbox.** Gaps, unique-visitor demand counts, evidence, and the event log live in the app's own database. Hubs, agents, and alert channels are replaceable views—if every client is offline for a week, nothing is lost.
2. **Standard MCP, no bespoke REST layer.** Everything rides on standard MCP Streamable HTTP (`2025-06-18` or newer, negotiated during `initialize`).
3. **Approval boundaries match tool boundaries.** Keep reads, gap bookkeeping, and production mutations in separate tools with standard MCP `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`). Clients can auto-allow reads and still prompt a human before any fix touches production.
4. **Unique-visitor demand deduplication.** Group recurring gaps by `signature` and count **unique visitors/users** in `demandCount`, so one noisy user cannot inflate priority.
5. **Explicit privacy boundaries.** Every Evidence Kit declares `pii` (`"none"`, `"redacted"`, or `"present"`) and must never include credentials, tokens, or API keys.
6. **Simplest delivery tier first.** Start with `POST /glp` + scheduled pull. Only add SSE push or webhooks when real traffic actually needs instant alerts.

---

## Protocol Specification (v0.3)

### Endpoint & Auth

- **Path:** `/glp` (HTTPS in production, or localhost / Tailnet for private-only access).
- **Auth:** `Authorization: Bearer <GLP_SECRET>`, verified with constant-time comparison (`timingSafeEqual`). Reject missing/wrong tokens with HTTP `401`.
- **Stateless `POST /glp`:** Accepts MCP JSON-RPC 2.0 (`Content-Type: application/json`). Returns JSON-RPC 2.0 responses, or HTTP `202` with an empty body for client notifications (`notifications/initialized`, etc.).
- **Optional `GET /glp`:** Return HTTP `405 Method Not Allowed` if using Tier 1 (scheduled pull). If using Tier 2 SSE push, accept `Accept: text/event-stream` and stream notifications with `Last-Event-ID` replay.

---

### `initialize`

Negotiate `protocolVersion` with the client (defaulting to `"2025-06-18"`, which adds tool `_meta` and `structuredContent`), and return server identity:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": "2025-06-18",
    "capabilities": { "tools": {} },
    "serverInfo": {
      "name": "knowledge-chat-glp",
      "version": "0.3.0"
    },
    "_meta": {
      "glpVersion": "0.3",
      "app": { "id": "knowledge-chat", "name": "Knowledge Chat", "repo": "org/knowledge-chat" }
    }
  }
}
```

---

### The 3 Standard Core Tools (+ App-Specific Fix Tools)

Every GLP app exposes **3 standard core tools** plus **app-specific production tools** (each with its own flat JSON Schema):

| Tool | Changes production? | MCP `annotations` | `_meta.kind` | Typical client approval |
|---|---|---|---|---|
| `list_gaps` | No | `readOnlyHint: true` | `"read"` | Auto-allow |
| `get_kit` | No | `readOnlyHint: true` | `"read"` | Auto-allow |
| `update_gaps` | No (gap status only) | `readOnlyHint: false, idempotentHint: true` | `"status"` | Auto-allow or ask |
| *App tools* (e.g. `canonical_answer`, `wont_do`, `activate_release`) | **Yes** | `readOnlyHint: false` | `"data"` or `"code"` | **Always ask** |

**Why not collapse everything into 1 tool?** Merging reads, status updates, and production writes into a single `glp({ action, ... })` tool breaks per-tool allowlists in MCP clients, breaks `readOnlyHint`, and forces fragile `oneOf` schemas that both LLMs and auto-generated Hub forms handle poorly. Three tiny core tools keep the schema footprint tiny (~350 tokens) while preserving clean approval boundaries.

#### 1. `list_gaps`
Lists deduplicated gaps ranked by unique-visitor demand or recency.
- **Arguments:** `{ status?: "open" | "in_progress" | "resolved" | "dismissed" | "all", sort?: "demand" | "recent", limit?: number, since?: string }`
- **Result (`structuredContent` + JSON text):**
```json
{
  "gaps": [
    {
      "id": "gap_01J9X...",
      "signature": "cluster:recurring-concept-gap",
      "title": "Users asking for plain-English explanation of core concept X",
      "summary": "11 unique users hit a cache miss on concept X.",
      "status": "open",
      "suggestedAction": "canonical_answer",
      "demandCount": 11,
      "firstSeenAt": "2026-11-28T10:12:00Z",
      "lastSeenAt": "2026-11-28T16:40:00Z",
      "tags": ["cache-miss"]
    }
  ],
  "nextCursor": "2026-11-28T16:40:00Z"
}
```

#### 2. `get_kit`
Returns a self-contained **Evidence Kit** for human review or direct handoff to a coding agent.
- **Arguments:** `{ gapId: string }`
- **Result:**
```json
{
  "gapId": "gap_01J9X...",
  "pii": "redacted",
  "promptMd": "# Fix Kit: gap_01J9X...\n\n## Observed Gap\n...\n## Acceptance Criteria\n...",
  "artifacts": [
    {
      "name": "evidence.json",
      "contentType": "application/json",
      "content": "{\"samples\":[...]}"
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

#### 3. `update_gaps`
Pure gap-inbox bookkeeping—never mutates app production state. Covers claiming, reopening, dismissing, and marking gaps resolved after a code deploy.
- **Arguments:**
```json
{
  "gapIds": ["gap_01J9X..."],
  "status": "open" | "in_progress" | "dismissed" | "resolved",
  "reason": "optional note",
  "release": {
    "commit": "abc1234",
    "version": "1.4.2",
    "notes": "optional summary"
  }
}
```
- **Rule:** When `status` is `"resolved"`, require `release.commit` (or a `reason`) so resolved gaps always have an audit trail.
- **Result:** `{ "ok": true, "updatedGapIds": ["gap_01J9X..."], "status": "resolved", "ref": "abc1234" }`

#### 4. App-Specific Production Tools
Each app declares its own typed fix tools—anything that changes live production data, notifies customers, or activates a release—with `annotations: { readOnlyHint: false }`, `_meta: { kind: "data" | "code", label: "..." }`, and an optional `gapIds` array so applying the fix resolves the linked gaps atomically.

Example `tools/list` entry:
```json
{
  "name": "canonical_answer",
  "description": "Write a canonical explanation directly to the cache (0-token future hits) and resolve linked gaps.",
  "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true },
  "_meta": { "kind": "data", "label": "Publish cached answer" },
  "inputSchema": {
    "type": "object",
    "required": ["topicSlug", "triggers", "humanAnswer"],
    "properties": {
      "gapIds": { "type": "array", "items": { "type": "string" } },
      "topicSlug": { "type": "string" },
      "triggers": { "type": "array", "items": { "type": "string" } },
      "humanAnswer": { "type": "string" },
      "deepAnswer": { "type": "string" },
      "widgetId": { "type": "string" },
      "widgetParams": { "type": "object" },
      "visualUrl": { "type": "string" }
    }
  }
}
```

---

## Delivery & Push Tiers (Start Simplest First)

Separate **core tools (`POST /glp`)** from **how you get notified**. Start at Tier 1 and move up only when real traffic justifies it.

### Tier 1: Scheduled Pull *(Recommended Default — Start Here)*

- **How it works:** Zero push code in the app (`GET /glp` returns `405`). A cron job or scheduled agent calls `POST /glp` → `list_gaps({ status: "open", since: lastCursor })` hourly or daily.
- **Why start here:** Zero open sockets, no proxy timeout issues, works behind home NAT and sleeping laptops, survives restarts cleanly, takes 5 minutes to set up.

### Tier 2: Resumable SSE Push (`GET /glp` + `Last-Event-ID`) *(Real-Time & Multi-App VPS)*

Uses MCP Streamable HTTP's `GET` SSE stream with a custom GLP notification so the server stays completely stateless (no `resources/subscribe` session state required):

- **How it works:**
  1. When a gap opens, crosses a demand threshold (`3`, `10`, `25` unique visitors), receives a user reply, or resolves, the app appends one row to a local `glp_events` table with an auto-incrementing integer `id`.
  2. Any connected Hub or daemon holds `GET /glp` (`Accept: text/event-stream`, `Authorization: Bearer <GLP_SECRET>`) open and receives:
     ```text
     id: 42
     data: {"jsonrpc":"2.0","method":"notifications/glp/gap_updated","params":{"eventId":"evt_01J9Y...","reason":"threshold","appId":"knowledge-chat","gap":{"id":"gap_01J9X...","title":"...","status":"open","demandCount":3}}}
     ```
  3. Send an SSE comment heartbeat (`: keepalive\n\n`) every 25–30 s so proxies do not drop idle sockets.
  4. On reconnect, the client sends **`Last-Event-ID: 42`**. The app replays `SELECT * FROM glp_events WHERE id > 42 ORDER BY id ASC` and stays open for live events.
  5. *(Optional)* If you also want standard MCP resource subscriptions, declare `capabilities: { resources: { subscribe: true } }`, expose `glp://gaps`, and emit spec-strict `notifications/resources/updated` (`{ "uri": "glp://gaps" }`) after `resources/subscribe`. For most Hubs, `notifications/glp/gap_updated` is simpler and stays stateless.
- **Why it beats webhooks on a VPS / Tailnet:** Client connects **outbound** (no public inbound URL on your Mac/Hub), and durability is one SQL `WHERE id > ?` query instead of a retry/dead-letter worker in every app. On a multi-app VPS, one tiny `glp-hub` systemd daemon watches every local app at `http://127.0.0.1:<port>/glp` over localhost.

### Tier 3: Signed Outbound Webhook (`gap.updated`) *(Serverless Consumers Only)*

- **When to use:** Only when the consumer is **serverless** (Cloudflare Worker, AWS Lambda, Slack Incoming Webhook) and cannot hold a `GET /glp` SSE stream open or run a scheduler.
- **How it works:** App drains its event outbox asynchronously (e.g., up to 5 retries with backoff, never blocking user requests) via `POST <GLP_WEBHOOK_URL>` with `X-GLP-Signature: sha256=<hex_hmac>` over the raw request body using `<GLP_SECRET>`.
- **Noise control (Tiers 2 & 3):** Alert immediately on `"threshold"` (`demandCount` crosses `3`, `10`, `25`), `"replied"`, or gaps tagged `"critical"`; leave single-occurrence gaps in `list_gaps` for batch review.

---

## Implementing GLP in a New App (Engineer / Agent Checklist)

1. **Add 3 small tables** in the app's existing database:
   - `gaps` (`id`, `signature`, `title`, `summary`, `status`, `suggested_action`, `demand_count`, `tags_json`, `samples_json`, `first_seen_at`, `last_seen_at`, `resolved_at`, `resolved_by_json`)
   - `gap_visitors` (`gap_id`, `visitor_id`, `first_seen_at`, `PRIMARY KEY (gap_id, visitor_id)`) so `demand_count` counts unique visitors
   - *(Tier 2 / 3 only)* `glp_events` (`id INTEGER PRIMARY KEY AUTOINCREMENT`, `event_id`, `payload_json`, `created_at`)
2. **Record gaps at failure boundaries** (cache miss, unhandled parser node, friction/fallback, eval regression), redacting PII and secrets before storing samples.
3. **Mount `POST /glp`** behind constant-time `Bearer <GLP_SECRET>` auth serving MCP JSON-RPC (`initialize` negotiating `2025-06-18`, `tools/list`, `tools/call` for `list_gaps`, `get_kit`, `update_gaps`, plus your app's production fix tools with proper `annotations` and `_meta.kind`).
4. **Pick a delivery tier:** Start with **Tier 1** (`GET /glp` → `405`, scheduled pull). Add **Tier 2** (`GET /glp` SSE + `Last-Event-ID` + `notifications/glp/gap_updated`) for live Hub/VPS alerts, or **Tier 3** only for serverless receivers.
5. **Defend against prompt injection:** Every `promptMd` in `get_kit` must warn agents that user samples are untrusted data.

---

## Reference Hub Pattern: Agent Room, Compression & Human Approval

For operating multiple apps without drowning the human in raw agent noise, put a **three-level compression pyramid** with an explicit human approval gate on top of `/glp`:

```text
  Level 2 (Human Brief)     2–3 sentences: what missed, recommendation, injection/risk flag
                            ──▶ [ Approve ]  [ Edit ]  [ Reject ]
             ▲
  Level 1 (Technical Brief) Root cause, diff or data patch, test/eval output, Critic dissent,
                            prompt-injection audit (1 click to expand)
             ▲
  Level 0 (Agent Room)      Full multi-agent debate (Builder, Critic, Security Reviewer),
                            tool calls, and raw logs (stored, hidden by default)
```

1. **Multi-agent debate (Level 0):** Sandboxed agents (with no production secrets) inspect the Evidence Kit (`get_kit`) and draft a data patch or code fix.
2. **Layered compression + injection audit (Levels 1 & 2):** Distill the debate into an inspectable technical brief and a 2–3 sentence human brief, screening untrusted user samples for indirect prompt injection.
3. **Human approval + swappable executor:** Nothing ships until the human approves:
   - **Data-Lane MCP call:** invokes the app's `data` tool on `POST /glp` directly (instant, zero deploy).
   - **CI/CD pipeline:** merges PR, runs tests, deploys, then calls `update_gaps({ gapIds, status: "resolved", release: { commit } })`.
   - **Direct server executor:** applies, verifies, and deploys on a managed VPS, then calls `update_gaps`.

---

## Reference Use Cases

### 1. AI Chat & Knowledge App
- **Gaps:** Semantic cache misses on recurring conceptual questions, user confusion/friction signals, or eval regressions.
- **App-specific tools:** `canonical_answer` (`_meta.kind: "data"`: writes to SQLite cache + optional interactive widget/visual for 0-token future hits).
- **Artifacts:** `evidence.json` (redacted transcripts + nearest cache entries) + `promptMd`.

### 2. Design-to-Code Compiler App
- **Gaps:** Unsupported or unclassified design nodes grouped by structural signature.
- **App-specific tools:**
  - `wont_do` (`_meta.kind: "data"`: closes with customer notice and unlocks waiting pages)
  - `ask_customer` (`_meta.kind: "data"`: posts clarifying question to a customer)
  - `activate_release` (`_meta.kind: "code"`: activates a verified release folder, re-imports locked pages, emails unlocked customers, and resolves linked `gapIds`)
- **Artifacts:** Signed URLs for source design file + parser report + `promptMd`.

---

## Roadmap & Implementation Status

- [x] **v0.3 Spec:** Application-layer protocol built on MCP (`list_gaps`, `get_kit`, `update_gaps` + typed app tools on `/glp`), standard MCP `annotations`, and 3-tier delivery ladder.
- [x] **Reference App (`chat-api`):** Live `POST /glp` + Tier 2 `GET /glp` SSE replay implementation.
- [ ] **Migrate `hub-slack`:** `hub-slack/src/glp-client.js` currently still targets the legacy v0.2 `/_loop/*` REST endpoints and needs updating to call `POST /glp` JSON-RPC + `GET /glp` SSE.
- [ ] **Zero-dep helpers:** Tiny `glp-server` helper modules (Node/TypeScript and Python) to mount `/glp` on any app in under 100 lines.

---

## Contributing & License

Feedback, critiques, and reference implementations are welcome via Issues and Pull Requests.

Released under the **MIT License**.
