# NourishCare USDA FoodData Central service

This is a local research/prototype component. It does not provide clinical advice and must not receive PHI.

## Current scope

- Search USDA FoodData Central by ingredient name.
- Fetch and cache an exact FDC food record by `fdcId`.
- Resolve only researcher/dietitian-approved ingredient mappings.
- Calculate recipe and per-serving nutrients deterministically from grams.
- Preserve missing nutrient fields as missing rather than treating them as zero.
- Read all current USDA energy fields with an auditable priority: Atwater Specific
  Factors (`2048`), then Atwater General Factors (`2047`), then legacy Energy
  (`1008`). The selected field and any alternatives are returned in nutrient metadata.

GPT may propose ingredient grams, but this service performs the arithmetic. An output remains a draft until deterministic QC and dietitian review are complete.

FDC cache snapshots are append-only. A refresh writes a new timestamped snapshot and preserves earlier responses for auditability.

## Configuration

Set the API key in the process environment or the local `.env.local` file. Never place it in workflow JSON or source control, and never paste it into chat.

```bash
USDA_FDC_API_KEY=your-data.gov-key
USDA_SERVICE_PORT=3010
npm run usda:serve
```

`npm run usda:serve` loads `.env.local` automatically when that file exists.

The service binds to `127.0.0.1` by default.

Optional settings:

- `USDA_FDC_API_BASE_URL`
- `USDA_FDC_CACHE_DIR`
- `USDA_INGREDIENT_LIBRARY_PATH`
- `USDA_SERVICE_HOST`
- `USDA_SERVICE_PORT`

## Endpoints

- `GET /healthz`
- `POST /v1/fdc/search`
- `GET /v1/fdc/foods/:fdcId`
- `POST /v1/library/resolve`
- `POST /v1/nutrition/calculate`
- `POST /v1/shadow/evaluate`
- `POST /v1/recipe/evaluate`
- `GET /v1/precise-match/latest`
- `GET /v1/precision-library/latest`
- `POST /v1/precision-library/resolve`

The shadow endpoint accepts only a deidentified `research_id`, a source label, and
post-safety-filter Flavor Card ingredient names. It uses only the approved mapping
library, never searches USDA for an unresolved ingredient, never invents gram
quantities, and writes a new append-only observation under `shadow-logs/`.
When a precise proposal exists, shadow output exposes it only if both canonical name
and preparation state match. A bare name such as `egg` returns
`requires_preparation_state` and no proposed FDC ID.

For the Flavor Card stage, a bare ingredient may still receive every available
precision-verified `reference_profile`. Each profile is explicitly labeled by
preparation state and contains USDA nutrients per 100 g. No profile is selected,
no quantity is assumed, and no recipe total is calculated. GPT may use these
profiles to choose a state and gram amount; the USDA service must then recalculate
the final recipe deterministically.

## Recipe evaluation

`POST /v1/recipe/evaluate` is the authority for recipe nutrition totals and
automatic quality checks. GPT may select only an offered USDA reference profile
and propose grams. The evaluator rejects an FDC ID, canonical ingredient name, or
preparation state that does not exactly match the current profile set, then
calculates recipe and per-serving nutrients from USDA per-100-g values.

Nutrition targets are optional and must be supplied explicitly as per-serving
ranges; the service does not invent clinical targets. Hard-avoid matches and
invalid ingredient identities are hard failures. Every evaluation is written as a
new append-only record under `recipe-evaluation-logs/`. Passing output is only
`validated_for_dietitian_review`: `patient_visible` and `clinical_approval` remain
false until an authorized reviewer completes the separate approval step.

When the exact reference profile carries USDA portion gram weights, evaluation
may add an approximate household measure to an ingredient. Count measures are
preferred; volume measures are rounded to eighths and shown only when the implied
gram error is at most 10%. Grams remain the sole input to every nutrient total,
target check, and revision decision. Historical profiles and evaluations without
portion data remain grams-only.

## Automatic reference-profile discovery

Missing Flavor Card ingredients are appended to `discovery/queue/` during the
shadow request. The patient response never waits for USDA search. A separate
`usda-discovery` container polls the queue, searches Foundation and SR Legacy,
fetches exact details, rejects branded, salted, processed, or nutritionally
incomplete candidates, and writes append-only results under `discovery/results/`.
Passing records are added to a new timestamped library version as
`auto_reference_profile`. These records are options for GPT context only and cannot
serve as a final preparation-state mapping.

Discovery results carry a rule version. When identity rules are strengthened, older
results remain on disk for audit but are not considered processed by the new worker,
and older auto-reference items are excluded from the next library version.

## Container

```bash
docker compose -f docker-compose.usda.yml up -d --build
```

The container runs as a non-root user with a read-only root filesystem. It exposes
the service only on `127.0.0.1:3010`, mounts the existing cache and shadow log
directories, and mounts the approved ingredient library read-only.

Calculation request:

```json
{
  "recipe_id": "SYNTHETIC-R01",
  "servings": 2,
  "ingredients": [
    {
      "ingredient_id": "ING_TOFU_FIRM",
      "fdc_id": 123456,
      "display_name": "firm tofu",
      "grams": 240
    }
  ]
}
```

The example `fdc_id` is illustrative and must not be copied into the approved library.

## Mapping workflow

1. Take a term from `data/ingredient-review-queue.json`.
2. Search Foundation Foods and SR Legacy first.
3. Confirm description, preparation state, data type, portions, and core nutrients.
4. Add the exact record to `data/approved-ingredient-library.json` with `review_status: "approved"`.
5. Use Branded Foods only when the actual brand/product is known.

Unmatched or ambiguous ingredients must remain `requires_review`.

Searches require all query words by default to reduce broad, clinically misleading matches. Candidate ranking is still not approval.

## Tests

```bash
npm run test:usda
```

All test nutrient data are synthetic arithmetic fixtures, not USDA or clinical values.

## Build a candidate review batch

This searches the non-approved queue and writes new timestamped JSON and Markdown files. It never updates the approved library.

```bash
npm run usda:build-review -- --limit 10 --page-size 5
```

Enrich the latest candidate batch with exact FDC details, core nutrient completeness, portions, and deterministic review recommendations:

```bash
npm run usda:enrich-review
```

The enriched batch is still review-only and never updates the approved library.

Generate deterministic precise-match proposals from the latest enriched batch:

```bash
npm run usda:precise-proposals
```

A proposal requires a score of at least 80, complete core nutrients, no blocking
flags, Foundation or SR Legacy data, and at least a five-point margin over another
eligible candidate. Foundation is the explicit source preference. Proposals retain
the runner-up and every rejection reason and never update the approved library.

Promote passing proposals into a new timestamped precision-verified library:

```bash
npm run usda:precision-library
```

This is automatic and append-only, but its scope is `shadow_research_only` and
`clinical_approval` remains false. Exact canonical name and preparation state are
required. The original approved library and its human-approved semantics are not
changed.
