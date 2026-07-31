# NourishCare Phase 0 validation

This folder contains synthetic research/demo validation inputs for the local NourishCare prototype. It must never contain real patient data or direct identifiers.

## What the validation checks

- Twenty fictional patient-portal intake patterns.
- The complete local path from the portal endpoint on port 3000 to n8n, Epicure MCP, the safety filter, and patient-facing Flavor Cards.
- At least three and no more than five patient-facing cards per successful case.
- No patient-specific avoided term, allergy term, global high-sodium term, or alcohol term in returned card ingredients.
- Response identifiers, required card fields, unique candidate IDs, and the statement that cards are not final recipes.
- Deterministic safety-filter behavior using the current `n8n/safety-filter-flavor-candidates.js` source.
- Per-case latency, rejection count, errors, and warnings.

This is software and workflow validation only. Passing the suite does not establish clinical safety, efficacy, or readiness for PHI.

## Run the suite

Keep the local n8n service and the patient portal on port 3000 running, then run:

```bash
node scripts/run-phase0-validation.mjs
```

Useful smaller runs:

```bash
# Check the deterministic safety filter without calling n8n or Epicure
node scripts/run-phase0-validation.mjs --unit-only

# Run the first three end-to-end cases
node scripts/run-phase0-validation.mjs --e2e-only --limit 3

# Run selected cases
node scripts/run-phase0-validation.mjs --case SYN-P0-009 --case SYN-P0-013

# List all synthetic cases
node scripts/run-phase0-validation.mjs --list
```

Each run creates new timestamped JSON, Markdown, and (for end-to-end runs) CSV reports under `outputs/phase0-validation/`. Existing reports are never overwritten.

## Passing gates

A case fails when any of the following occurs:

- The portal, n8n, or upstream tool returns an error.
- The response contains fewer than three or more than five Flavor Cards.
- A blocked ingredient appears in patient-facing card ingredients.
- The returned research ID does not match the synthetic case ID.
- Candidate IDs are duplicated or required ingredient arrays are missing.
- The response does not state that the cards are not final recipes.

Latency above 30 seconds is a warning rather than a failure. The threshold is configurable with `--latency-warning-ms`.
