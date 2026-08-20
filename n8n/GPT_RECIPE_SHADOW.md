# GPT recipe generator shadow mode

This is an internal, deidentified research workflow. It does not provide medical
advice, does not expose recipes to patients, and does not grant clinical approval.

## Flow

1. A caller posts selected Flavor Cards plus optional explicit per-serving target
   ranges to the preference-selection webhook.
2. The workflow loads current USDA reference profiles for those card ingredients.
3. OpenAI Responses API returns exactly three strict-schema recipe drafts. GPT may
   choose only supplied canonical names, preparation states, FDC IDs, and grams.
4. `POST /v1/recipe/evaluate` recalculates all totals from USDA per-100-g data and
   applies deterministic identity, quantity, hard-avoid, and target checks.
5. A failing but parseable draft may receive one automatic revision. API failures,
   absent model output, or a second QC failure route directly to manual review.
6. The webhook returns only status and a validation summary. Recipe drafts and
   nutrition detail remain in the internal dietitian review packet.

## OpenAI configuration

- API: `POST https://api.openai.com/v1/responses`
- Model: `gpt-5.6-sol`
- Structured output: strict JSON Schema
- Storage: `store: false`
- Credential: encrypted n8n credential `NourishCare OpenAI Local`

The API key also exists in the ignored local `.env.local` file as
`OPENAI_API_KEY`. Never place its plaintext value in workflow JSON, source code,
logs, or documentation.

## Request contract

Use only synthetic or approved deidentified data. Required fields are
`research_id` and `selected_cards`. Optional fields include `servings`, `language`,
`max_prep_minutes`, explicit `nutrition_targets`, and
`hard_avoid_ingredients`. Free-text patient notes and direct identifiers are not
accepted.

The optional `malnutrition_screening_inputs` object is strictly validated and is
forwarded only to the local deterministic recipe evaluation endpoint, together
with separate ascites/edema reliability context. Neither object is included in
the OpenAI request or revision input. Screening results remain internal to the
dietitian review packet and never alter nutrition targets.

The full local preference endpoint is:

```text
http://localhost:5678/webhook/cirrhosis-ai-nutrition-local/patient%2520preference%2520webhook/cirrhosis-nutrition-preference-selection
```

## Failure behavior

The workflow is fail-closed. It returns `requires_manual_review`,
`patient_visible: false`, and `affects_patient_response: false` when model output
is missing or deterministic validation does not pass. An API failure does not
trigger the second GPT call.

The live synthetic test on 2026-07-22 completed successfully with
`gpt-5.6-sol`: three recipes were received, deterministically evaluated, and all
three passed on the first generation attempt. No automatic revision was needed.
The public webhook response remained status-only with `patient_visible: false`.

## Verification

```bash
npm run test:usda
npm run test:recipe-workflow
```

Evaluation records under `usda/recipe-evaluation-logs/` are append-only and ignored
by Git. Preserve them for audit; never clean or rewrite them as part of testing.
