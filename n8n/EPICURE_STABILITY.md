# Epicure MCP stability behavior

The local Epicure Code Node uses bounded retries and safe degradation for the NourishCare research/demo prototype.

## Epicure service endpoint

- The workflow connects to `http://host.docker.internal:8080/mcp`.
- That endpoint is served by the official `KAIKAKU-AI/epicure-mcp` repository at commit `15e2f31793603624976841502eb4b1a714d2fa30`, built as `nourishcare-epicure-mcp:15e2f317`.
- The container is named `nourishcare-epicure`, binds only to `127.0.0.1:8080`, and uses `--restart unless-stopped`.
- `MCP_ALLOWED_HOSTS` keeps the upstream DNS-rebinding protection enabled and adds only the Docker Desktop bridge host `host.docker.internal:*` needed by n8n.
- No bearer token is configured for the local read-only service.
- On 2026-08-19 the documented public endpoint returned `HTTP 401 authentication_required`, despite the upstream README describing it as anonymous. The local pinned service keeps Epicure available without storing a third-party token in the workflow.

## Current controls

- Per-request timeout: 12 seconds.
- Fresh-session attempts per seed strategy: 4.
- Global session-attempt budget per intake: 10.
- Global elapsed-time budget per intake: 45 seconds.
- Exponential retry delay with jitter: 250 ms base, capped at 2 seconds.
- Retryable categories: invalid/missing session, timeout, transient network failure, unreadable response, HTTP 408/425/429, and HTTP 5xx.
- Non-retryable HTTP 4xx errors stop immediately.
- A failed seed strategy can move to the next safe seed strategy while budget remains.
- Persistent upstream failure returns zero Flavor Cards and marks the result for review; it does not invent fallback cards or bypass the safety filter.

## Audit fields

The Code Node adds `epicure_mcp_status`, `epicure_mcp_attempts`, and `epicure_mcp_stability` to the internal workflow item. These fields include retry categories, delays, attempt counts, elapsed time, and whether the workflow degraded safely. The existing patient response continues to expose only patient-facing Flavor Cards and does not include internal MCP diagnostics.

## Local checks

```bash
node scripts/test-epicure-mcp-stability.mjs
npm run test:epicure-local
node scripts/run-phase0-validation.mjs
```

The first command uses mocked upstream failures. `test:epicure-local` sends a fixed synthetic ingredient set to the local read-only Epicure service. The final command uses only synthetic intake cases against the local portal and n8n workflow.

This behavior improves technical reliability but does not establish clinical safety or authorize real PHI.
