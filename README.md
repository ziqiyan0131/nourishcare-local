# NourishCare Local Research Prototype

NourishCare is a local, synthetic-data research prototype for cirrhosis nutrition
preference exploration and dietitian-gated recipe review. It is not a medical
device and does not provide clinical advice.

## Workflow

1. A synthetic, deidentified intake is submitted through the local patient portal.
2. n8n creates safety-filtered Flavor Cards.
3. The patient marks cards Like, Neutral, or Dislike.
4. GPT drafts recipes and ingredient gram amounts.
5. Local USDA code calculates nutrition and runs deterministic checks.
6. A reviewer accepts, requests changes, or rejects a draft.
7. A separate reviewer attestation is required before a patient preview is published.

GPT output is never the authority for nutrient totals. Nutrition arithmetic is
performed by local USDA code.

## Main components

- `patient-portal/` — patient intake, review queue, and patient recipe pages
- `scripts/patient-portal-server.mjs` — local Portal API and review lifecycle
- `n8n/cirrhosis-ai-nutrition-local-gpt-recipe-shadow-v2.json` — current workflow export
- `lib/portal/` — workflow-state and publication safety contracts
- `lib/usda/` — deterministic nutrition, matching, discovery, and recipe evaluation
- `scripts/usda-nutrition-server.mjs` — local USDA HTTP service
- `validation/` — synthetic Phase 0 cases and validation instructions

## Local addresses

- Patient portal: `http://localhost:3000`
- Dietitian review: `http://localhost:3000/review`
- Patient recipe status: `http://localhost:3000/recipes`
- n8n: `http://localhost:5678`
- USDA health check: `http://localhost:3010/healthz`

All services are intended to bind to loopback only. Do not expose this prototype
to the public internet.

## Tests

```bash
npm run test:p0-workflow
npm run test:recipe-workflow
npm run test:usda
```

Tests use synthetic fixtures. Do not use real patient data.

## Secrets and research records

Local secrets belong in `.env.local` or encrypted n8n credentials and must never
be committed. Collaborators must configure their own credentials.

Append-only evaluation, decision, preference, publication, authentication, USDA
snapshot, discovery, and matching records are intentionally excluded from Git.
Do not delete or rewrite local copies of those records.

## Safety limitations

- Use only synthetic, deidentified research IDs.
- Do not enter names, MRNs, dates of birth, contact information, addresses, or PHI.
- Flavor Cards are preference directions, not recipes or nutrition prescriptions.
- Clinical nutrition targets must come from an authorized clinical source.
- FDC mappings must be approved or precision-verified; GPT must not invent FDC IDs.
- Missing nutrient values must not be treated as zero.
- Patient publication must retain the explicit human review gate.
