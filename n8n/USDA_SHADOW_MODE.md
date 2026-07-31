# USDA nutrition shadow mode

This local research/prototype integration is observation-only. It does not provide
clinical advice, change Flavor Cards, or authorize real PHI.

## Runtime path

1. `Safety Filter Flavor Candidates` produces patient-safe candidate ingredients.
2. `USDA Nutrition Shadow Mode` sends only the deidentified `research_id`, candidate
   IDs, and ingredient names to `http://host.docker.internal:3010/v1/shadow/evaluate`.
3. The USDA service checks only the dietitian/researcher-approved mapping library.
4. For a bare Flavor Card ingredient, the service returns every available
   precision-verified USDA per-100-g reference profile, labeled by preparation
   state. It does not choose a profile or quantity.
5. A new observation is written under `usda/shadow-logs/`.
6. The original workflow item continues to `Build Patient Flavor Cards`, which
   reconstructs the existing patient response without any USDA shadow fields.

The USDA request has a 1.5 second timeout and is wrapped in `try/catch`. Transport
failure becomes `unavailable_non_blocking` inside the n8n execution and does not
block the patient response.

## Current interpretation

The approved ingredient library is intentionally empty. A separate append-only
precision-verified library supplies research-only per-100-g profiles. Profiles are
options for the later GPT recipe stage and are not totals or prescriptions. The
endpoint does not perform automatic FDC searches and does not invent quantities.
After GPT selects a preparation state and grams, the USDA service must recompute the
final recipe deterministically.

Unknown ingredients are appended to an asynchronous discovery queue. The separate
`nourishcare-usda-discovery` container searches USDA outside the patient request,
applies versioned identity and nutrient-completeness rules, preserves every result
for audit, and writes a new timestamped reference-library version. Auto-discovered
profiles remain `flavor_card_reference_only`; they are never treated as the final
state selected by GPT.

## Start and verify

```bash
docker compose -f docker-compose.usda.yml up -d --build
curl http://127.0.0.1:3010/healthz
npm run test:usda
node scripts/test-epicure-mcp-stability.mjs
node scripts/run-phase0-validation.mjs
```

The n8n webhook path is unchanged. Continue using the full currently registered URL
containing `patient%2520intake%2520webhook`; the short webhook path is not valid in
this local deployment.

## GPT recipe shadow branch

A separate preference-selection webhook now accepts only deidentified structured
Flavor Card selections. It loads the available USDA per-100-g reference profiles,
asks GPT for exactly three recipe drafts with matching preparation states, FDC IDs,
and gram quantities, then sends the drafts to the local deterministic evaluator.
Only code-calculated totals and QC results enter the internal dietitian review
packet. The packet is not patient-visible and does not change the Flavor Card
response.

The full locally registered preference endpoint is:

```text
http://localhost:5678/webhook/cirrhosis-ai-nutrition-local/patient%2520preference%2520webhook/cirrhosis-nutrition-preference-selection
```

When an OpenAI request is unavailable, the branch fails closed as
`requires_manual_review`, makes no automatic revision request, and exposes no
recipe draft in the webhook response. See `GPT_RECIPE_SHADOW.md` for the request
contract and verification notes.

## Preserved workflow artifacts

- Pre-change export: `backups/2026-07-17T01-39-25Z-pre-usda-shadow-workflow.json`
- First parallel-branch version: `backups/2026-07-17T01-46-00Z-usda-shadow-v1-workflow.json`
- Importable current version: `cirrhosis-ai-nutrition-local-usda-shadow-v2.json`

Do not delete prior workflow exports or shadow observations. A failed validation run
is evidence about its runtime conditions and should remain alongside successful runs.
