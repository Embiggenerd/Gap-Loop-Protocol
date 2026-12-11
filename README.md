# Gap Loop Protocol (GLP)

> **An open, MCP-native protocol that lets any running application expose unhandled gaps and reproducible fix kits on a single `/glp` endpoint so coding agents and operator hubs can ship verified data patches or code releases straight back into production.**

*Status: Draft Specification v0.3 · Written as both a wire spec and an implementation guide for engineers and coding agents*

---

## Why GLP?

Every production app—especially AI-powered apps—hits **gaps**: an AI gives a mediocre answer to a recurring question, a parser hits an unsupported file feature, a workflow misses an edge case.

Today, every app builds its own fragile admin inbox, Slack/email alerts, bug-export scripts, and release glue. Connecting $N$ production apps to $M$ operator tools creates an **$N \times M$ integration problem**.

The **[Model Context Protocol (MCP)](https://modelcontextprotocol.io)** solved how *agents pull tools and context* (`Agent → Tools`).  
**GLP builds directly on MCP** to solve the closed-loop counterpart: how *running applications surface unhandled gaps to an operator (human + coding agents) and ingest verified fixes back into production* (`App ↔ Operator`).

```text
  MCP:   Coding Agent  ──────────▶  Tools & Data Sources
  GLP:   Production App ◀── /glp ─▶ Operator / Coding Agent / Hub ──▶ Verified Fix
```

---

## Architecture

Every GLP App exposes **one endpoint: `/glp`**, speaking standard **MCP Streamable HTTP (JSON-RPC 2.0)**.

- **Day 1 (zero infrastructure):** Point any MCP-capable coding agent (Antigravity, Claude Code, Cursor, Codex) straight at `https://<app>/glp` with a Bearer token. No hub, no bridge, no translation layer.
- **At scale ($N$ apps):** Put a thin **GLP Hub** in front of $N$ `/glp` endpoints to aggregate gaps, run multi-agent review, send alerts, and render human approval forms straight from each app's `tools/list` JSON Schemas.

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
|  • Direct: any MCP coding agent calls tools on /glp immediately               |
|  • Hub: unified demand-ranked inbox across N apps + dynamic schema forms      |
|  • Compression Pyramid (Agent Room → Technical Brief → Human Brief)           |
|  • Human approval gate + swappable executors (Live Data, CI/CD, Direct VPS)   |
+-------------------------------------------------------------------------------+
```

### Why `/glp` instead of `/mcp`?

- **No collision with user-facing MCP:** An app can expose a customer-facing MCP server at `/mcp` while keeping operator gap-loop tools cleanly isolated at `/glp`.
- **Uniform across every app:** Every app uses the exact same path (`/glp`), making reverse-proxy rules trivial (for example, returning `404` on `/glp` at your public ingress and allowing `/glp` only over Tailscale / private network).

---

## Core Principles

1. **The app owns the inbox.** Gaps, unique-visitor demand counts, evidence, and the event log live in the app's own database. Hubs, agents, and alert channels are replaceable views—if every client is offline for a week, nothing is lost.
2. **One protocol (MCP native).** Do not invent a custom REST API plus a separate MCP bridge. `/glp` speaks standard MCP Streamable HTTP (`initialize`, `tools/list`, `tools/call`) directly.
3. **Schema-driven actions (`data` vs. `code`).** Every app declares its tools with standard JSON Schema `inputSchema` and `_meta.kind` (`"data"` for instant zero-deploy fixes, `"code"` for verified code releases). One Hub operates completely different apps with zero app-specific UI code.
4. **Unique-visitor demand deduplication.** Apps group recurring gaps by `signature` and count **unique visitors/users** in `demandCount`, so one noisy user cannot inflate priority.
5. **Explicit privacy boundaries.** Every Evidence Kit declares `pii` (`"none"`, `"redacted"`, or `"present"`) and must never include credentials, tokens, or API keys.
6. **Start with the simplest delivery tier.** Implement `POST /glp` first with scheduled pull. Only add SSE push or outbound webhooks when latency actually justifies them.

---

## Wire Specification (v0.3)

### Endpoint & Auth

- **Path:** `/glp` (HTTPS in production, or localhost / Tailnet for private-only access).
- **Auth:** `Authorization: Bearer <GLP_SECRET>`, verified with constant-time comparison (`timingSafeEqual`). Reject missing/wrong tokens with HTTP `401`.
- **Stateless `POST /glp`:** Accepts JSON-RPC 2.0 requests (`Content-Type: application/json`) and returns JSON-RPC 2.0 responses (or HTTP `202` with empty body for client notifications such as `notifications/initialized`).
- **Optional `GET /glp`:** If Tier 2 SSE push is not enabled, return HTTP `405 Method Not Allowed`. If enabled, accept `Accept: text/event-stream` and stream JSON-RPC notifications with `Last-Event-ID` replay (see Delivery & Push Tiers below).

---

### Standard MCP Methods on `POST /glp`

#### 1. `initialize`

Returns app identity and capabilities:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": "2025-03-26",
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

#### 2. `tools/list`

Replaces a separate manifest endpoint. Every GLP App **MUST** expose the 4 standard tools below and **MAY** declare any number of app-specific tools:

| Tool | `_meta.kind` | Purpose |
|---|---|---|
| `list_gaps` | `"read"` | List deduplicated gaps ranked by `demandCount` or `recent`, with optional `since` cursor |
| `get_kit` | `"read"` | Return the self-contained Evidence Kit (`pii`, `promptMd`, `artifacts`, `verifyHint`) for one gap |
| `claim` | `"data"` | Update gap status (`open`, `in_progress`, `dismissed`) with optional `reason` |
| `register_release` | `"code"` | Record a verified commit/version and resolve linked `gapIds` |
| *App-specific tools* | `"data"` or `"code"` | e.g. `canonical_answer`, `wont_do`, `ask_customer`, `publish_route` |

Example `tools/list` entry for an app-specific `data` tool:

```json
{
  "name": "canonical_answer",
  "description": "Write a canonical explanation directly to the cache (0-token future hits) and resolve linked gaps.",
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
  },
  "_meta": { "kind": "data", "label": "Publish cached answer" }
}
```

*(MCP clients automatically namespace tools by server name, so keeping tool names short—`list_gaps`, `get_kit`, `canonical_answer`—avoids redundant prefixes like `myapp-glp__glp_list_gaps`.)*

#### 3. `tools/call`

Executes a tool, validates `arguments` against `inputSchema`, and returns standard MCP tool output (`content` text JSON + optional `structuredContent`, with `isError: true` on validation or not-found errors):

**`list_gaps` arguments:** `{ status?: "open" | "in_progress" | "resolved" | "dismissed" | "all", sort?: "demand" | "recent", limit?: number, since?: string }`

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

**`get_kit` arguments:** `{ gapId: string }`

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

**Data & code mutation responses** (`claim`, `register_release`, `canonical_answer`, etc.):

```json
{ "ok": true, "updatedGapIds": ["gap_01J9X..."], "ref": "concept-x" }
```

---

## Delivery & Push Tiers (Start Simplest First)

GLP intentionally separates **core protocol (`POST /glp`)** from **how often or urgently you wake up**. Start at Tier 1 and only move up when real traffic warrants it.

### Tier 1: Scheduled Pull *(Recommended Default — Start Here)*

- **How it works:** No push code in the app at all. A cron job, CI timer, or scheduled coding agent calls `POST /glp` → `list_gaps({ status: "open", since: lastCursor })` hourly or daily.
- **Why start here:** Zero persistent connections, zero proxy timeout issues, works behind home NAT / sleeping laptops, survives app restarts cleanly, and takes 5 minutes to wire up.
- **Best for:** Solo builders, early-stage apps, and any gap that does not need a 2-second alert.

### Tier 2: Resumable SSE Push (`GET /glp` + `Last-Event-ID`) *(Recommended for Real-Time & Multi-App Hubs)*

Borrows directly from MCP Streamable HTTP's server-to-client notification stream:

- **How it works:**
  1. Whenever a gap opens, crosses a demand threshold (`3`, `10`, `25` unique visitors), receives a user reply, or resolves, the app appends one row to a local `glp_events` table with an auto-incrementing integer `id`.
  2. Any connected Hub or daemon holds `GET /glp` (`Accept: text/event-stream`, `Authorization: Bearer <GLP_SECRET>`) open and receives standard MCP notifications:
     ```text
     id: 42
     data: {"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":"glp://gaps","reason":"threshold","gapId":"gap_01J9X...","demandCount":3}}
     ```
  3. Send an SSE comment heartbeat (`: keepalive\n\n`) every 25–30 s so reverse proxies do not close idle sockets.
  4. On reconnect, the client sends **`Last-Event-ID: 42`**. The app replays `SELECT * FROM glp_events WHERE id > 42 ORDER BY id ASC` and stays open for live events.
  5. When notified, the client pulls fresh state via `POST /glp` (`list_gaps` / `get_kit`).
- **Why it beats webhooks on a VPS / Tailnet:**
  - The client connects **outbound**—no public inbound webhook URL needed on your laptop or private Hub.
  - No retry loops, backoff timers, or dead-letter queues inside every app—durability is a single `WHERE id > ?` SQL query.
  - On a multi-app VPS, one tiny always-on `glp-hub` systemd service can watch every local app at `http://127.0.0.1:<port>/glp` over localhost (bypassing CDN timeouts completely) and forward alerts to Slack, email, Telegram, or ntfy.
- **Best for:** Real-time alerts, multi-app VPS deployments, and Tailscale setups.

### Tier 3: Signed Outbound Webhook (`gap.updated`) *(Only for Serverless Consumers)*

- **When to use:** Only when the consumer is **serverless** (e.g., Cloudflare Worker, AWS Lambda, or a raw Slack Incoming Webhook) and cannot hold a `GET /glp` SSE connection open or run a scheduler.
- **How it works:** The app drains its `glp_events` / `outbox` table asynchronously (e.g., retrying up to 5 times with backoff without blocking user requests) via `POST <GLP_WEBHOOK_URL>` with `X-GLP-Signature: sha256=<hex_hmac>` computed over the raw request body using `<GLP_SECRET>`:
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
- **Noise control (Tiers 2 & 3):** Emit alerts on `"threshold"` (`demandCount` crosses `3`, `10`, `25`), `"replied"`, or gaps tagged `"critical"`; let single-occurrence gaps sit quietly in `list_gaps` for batch review.

---

## Implementing GLP in a New App (Engineer / Agent Checklist)

Hand this spec to an engineer or coding agent to add GLP to any app in ~100 lines:

1. **Create 3 small tables** in the app's existing database:
   - `gaps` (`id`, `signature`, `title`, `summary`, `status`, `suggested_action`, `demand_count`, `tags_json`, `samples_json`, `first_seen_at`, `last_seen_at`, `resolved_at`, `resolved_by_json`)
   - `gap_visitors` (`gap_id`, `visitor_id`, `first_seen_at`, `PRIMARY KEY (gap_id, visitor_id)`) so `demand_count` counts unique users
   - *(Tier 2 / 3 only)* `glp_events` (`id INTEGER PRIMARY KEY AUTOINCREMENT`, `event_id`, `payload_json`, `created_at`)
2. **Emit gaps at failure boundaries** (cache miss, unhandled parser node, friction/fallback, eval regression), redacting PII and credentials before storing samples.
3. **Mount `POST /glp`** behind constant-time `Bearer <GLP_SECRET>` auth implementing stateless MCP JSON-RPC (`initialize`, `tools/list`, `tools/call` for `list_gaps`, `get_kit`, `claim`, `register_release`, plus your app's `data` actions).
4. **Pick a delivery tier:** Start with **Tier 1** (return `405` on `GET /glp` and poll `list_gaps` on a schedule). Add **Tier 2** (`GET /glp` SSE + `Last-Event-ID`) when you want live Hub/VPS alerts, or **Tier 3** only for serverless receivers.
5. **Guard untrusted input:** Every `promptMd` in `get_kit` must warn agents that user samples are untrusted data (defending against indirect prompt injection).

---

## Reference Hub Pattern: Agent Room, Compression & Human Approval

The wire protocol stays minimal (one `/glp` endpoint) so any Hub or agent workflow can sit on top of it. For operating multiple apps without drowning the human in raw agent noise, use a **three-level compression pyramid** with an explicit human approval gate:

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

1. **Multi-agent debate (Level 0):** Specialized agents inspect the Evidence Kit (`get_kit`), debate the fix, and draft a data patch or code diff.
2. **Layered compression + prompt-injection screening (Levels 1 & 2):** Dedicated reviewers distill the debate into a technical brief and a 2–3 sentence human brief, auditing untrusted user inputs for indirect prompt injection. *(Treat this as defense-in-depth alongside sandboxed workers with no production secrets during the debate.)*
3. **Human approval + swappable executor:** Nothing ships until the human approves. Once approved, the Hub executes via whichever backend fits the app:
   - **Data-Lane MCP call:** calls the app's `data` tool on `POST /glp` directly (instant, zero deploy).
   - **CI/CD pipeline:** opens/merges a PR (`Fixes-Gap: <id>`), runs tests, deploys, then calls `register_release`.
   - **Direct server executor:** applies, verifies, and deploys directly on a managed VPS, then calls `register_release`.

---

## Reference Use Cases

### 1. AI Chat & Knowledge App
- **Gaps:** Semantic cache misses on recurring conceptual questions, user confusion/friction signals, or eval regressions.
- **App-specific tools:** `canonical_answer` (`data`: writes directly to SQLite cache + optional interactive widget/visual for 0-token future hits).
- **Artifacts:** `evidence.json` (redacted transcripts + nearest cache entries) + `promptMd`.

### 2. Design-to-Code Compiler App
- **Gaps:** Unsupported or unclassified design nodes grouped by structural signature.
- **App-specific tools:** `wont_do` (`data`: closes with customer notice and unlocks waiting pages), `ask_customer` (`data`: posts clarifying question to a customer).
- **Artifacts:** Signed URLs for source design file + parser report + `promptMd`.

---

## Roadmap

- [ ] **v0.3 Reference Implementation:** Implement single-endpoint `POST /glp` (+ Tier 2 `GET /glp` SSE replay) on two real apps (AI chat app + design-to-code compiler).
- [ ] **Reference Hub:** Thin Node systemd Hub connecting to $N$ local/Tailnet `/glp` endpoints via `Last-Event-ID` SSE, with schema-driven approval UI and pluggable alerts (OS/Slack/email/ntfy).
- [ ] **Zero-dep helpers:** Tiny `glp-server` helper modules (Node/TypeScript and Python) to mount `/glp` on any app in under 100 lines.

---

## Contributing & License

Feedback, protocol critiques, and reference implementations are welcome via Issues and Pull Requests.

Released under the **MIT License**.
