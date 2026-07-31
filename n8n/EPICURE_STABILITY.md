# Epicure MCP stability behavior

The local Epicure Code Node uses bounded retries and safe degradation for the NourishCare research/demo prototype.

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
node scripts/run-phase0-validation.mjs
```

The first command uses mocked upstream failures. The second command uses only synthetic intake cases against the local portal and n8n workflow.

This behavior improves technical reliability but does not establish clinical safety or authorize real PHI.
