import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FdcClient } from '../lib/usda/fdc-client.mjs';
import {
  calculateRecipeNutrition,
  extractNutrientsPer100g,
} from '../lib/usda/nutrition-calculator.mjs';
import { resolveApprovedIngredient } from '../lib/usda/ingredient-library.mjs';
import { resolvePrecisionVerifiedIngredient } from '../lib/usda/ingredient-library.mjs';
import { evaluateFdcCandidate } from '../lib/usda/candidate-evaluator.mjs';
import { evaluateShadowMapping, writeShadowSnapshot } from '../lib/usda/shadow-evaluator.mjs';
import { selectPreciseFdcMatch } from '../lib/usda/precise-match-selector.mjs';
import { evaluateAutoReferenceProfile } from '../lib/usda/auto-profile-discovery.mjs';
import { enqueueDiscoveryIngredient } from '../lib/usda/discovery-queue.mjs';
import { selectMostCompletePrecisionLibrary } from '../lib/usda/precision-library.mjs';
import {
  evaluateRecipePlan,
  normalizeNutritionTargets,
  writeRecipeEvaluationSnapshot,
} from '../lib/usda/recipe-evaluator.mjs';

function syntheticFood({ fdcId, description, nutrients }) {
  const definitions = {
    energy_kcal: { id: 1008, name: 'Energy', unitName: 'kcal' },
    protein_g: { id: 1003, name: 'Protein', unitName: 'g' },
    sodium_mg: { id: 1093, name: 'Sodium, Na', unitName: 'mg' },
    potassium_mg: { id: 1092, name: 'Potassium, K', unitName: 'mg' },
    carbohydrate_g: { id: 1005, name: 'Carbohydrate, by difference', unitName: 'g' },
    fiber_g: { id: 1079, name: 'Fiber, total dietary', unitName: 'g' },
    total_fat_g: { id: 1004, name: 'Total lipid (fat)', unitName: 'g' },
    saturated_fat_g: { id: 1258, name: 'Fatty acids, total saturated', unitName: 'g' },
  };
  return {
    fdcId,
    description,
    dataType: 'Synthetic test fixture',
    foodNutrients: Object.entries(nutrients).map(([key, amount]) => ({
      nutrient: definitions[key],
      amount,
    })),
  };
}

test('precision library selection does not regress to a newer incomplete snapshot', () => {
  const complete = { generated_at: '2026-07-17T00:00:00Z', items: Array.from({ length: 34 }) };
  const incomplete = { generated_at: '2026-08-19T00:00:00Z', items: Array.from({ length: 5 }) };
  assert.equal(selectMostCompletePrecisionLibrary([complete, incomplete]), complete);
});

test('precision library selection prefers the newer snapshot when item counts tie', () => {
  const earlier = { generated_at: '2026-07-17T00:00:00Z', items: [{}] };
  const later = { generated_at: '2026-08-19T00:00:00Z', items: [{}] };
  assert.equal(selectMostCompletePrecisionLibrary([earlier, later]), later);
});

const syntheticTofu = syntheticFood({
  fdcId: 900000001,
  description: 'SYNTHETIC tofu fixture - not USDA data',
  nutrients: {
    energy_kcal: 100,
    protein_g: 10,
    sodium_mg: 20,
    potassium_mg: 200,
    carbohydrate_g: 4,
    fiber_g: 1,
    total_fat_g: 5,
    saturated_fat_g: 1,
  },
});

const syntheticMushroom = syntheticFood({
  fdcId: 900000002,
  description: 'SYNTHETIC mushroom fixture - not USDA data',
  nutrients: {
    energy_kcal: 20,
    protein_g: 2,
    sodium_mg: 5,
    potassium_mg: 300,
    carbohydrate_g: 3,
    fiber_g: 1,
    total_fat_g: 0,
    saturated_fat_g: 0,
  },
});

const syntheticRecipeContext = {
  cards: [{
    candidate_id: 'SYN-CARD-1',
    ingredient_mappings: [
      {
        ingredient: 'tofu',
        reference_profiles: [{
          preparation_state: 'firm, raw',
          fdc_id: 900000001,
          fdc_description: 'SYNTHETIC tofu profile - not USDA data',
          data_type: 'Synthetic test fixture',
          nutrients_per_100g: extractNutrientsPer100g(syntheticTofu).nutrients,
          nutrient_metadata: {},
          portions: [{ amount: 1, measure_unit: 'cup', description: 'cup', gram_weight: 150 }],
        }],
      },
      {
        ingredient: 'mushroom',
        reference_profiles: [{
          preparation_state: 'raw',
          fdc_id: 900000002,
          fdc_description: 'SYNTHETIC mushroom profile - not USDA data',
          data_type: 'Synthetic test fixture',
          nutrients_per_100g: extractNutrientsPer100g(syntheticMushroom).nutrients,
          nutrient_metadata: {},
        }],
      },
    ],
  }],
};

function syntheticRecipePlan(overrides = {}) {
  const recipes = Array.from({ length: 3 }, (_, index) => ({
    recipe_id: `SYN-R${index + 1}`,
    title: `Synthetic recipe ${index + 1}`,
    meal_type: 'dinner',
    servings: 2,
    ingredients: [
      {
        canonical_name: 'tofu',
        display_name: 'synthetic tofu',
        preparation_state: 'firm, raw',
        fdc_id: 900000001,
        grams: 150,
      },
      {
        canonical_name: 'mushroom',
        display_name: 'synthetic mushroom',
        preparation_state: 'raw',
        fdc_id: 900000002,
        grams: 100,
      },
    ],
    steps: ['Combine synthetic ingredients.'],
    rationale: 'Synthetic test only.',
    dietitian_review_notes: ['Review synthetic fixture.'],
  }));
  return { plan_version: '1.0', recipes, ...overrides };
}

test('extracts target nutrients from an FDC detail-shaped record', () => {
  const result = extractNutrientsPer100g(syntheticTofu);
  assert.equal(result.nutrients.energy_kcal, 100);
  assert.equal(result.nutrients.protein_g, 10);
  assert.equal(result.nutrients.sodium_mg, 20);
  assert.equal(result.nutrients.potassium_mg, 200);
  assert.deepEqual(result.missing, []);
});

test('uses an explicit auditable priority for Foundation Food energy values', () => {
  const result = extractNutrientsPer100g({
    fdcId: 900000004,
    dataType: 'Foundation',
    foodNutrients: [
      { nutrient: { id: 1008, name: 'Energy', unitName: 'kcal' }, amount: 99 },
      { nutrient: { id: 2047, name: 'Energy (Atwater General Factors)', unitName: 'kcal' }, amount: 106.034 },
      { nutrient: { id: 2048, name: 'Energy (Atwater Specific Factors)', unitName: 'kcal' }, amount: 112.20227 },
    ],
  });

  assert.equal(result.nutrients.energy_kcal, 112.20227);
  assert.equal(result.metadata.energy_kcal.nutrient_id, 2048);
  assert.equal(
    result.metadata.energy_kcal.selection_policy,
    'atwater_specific_then_general_then_legacy_energy',
  );
  assert.deepEqual(
    result.metadata.energy_kcal.alternatives.map((item) => item.nutrient_id),
    [1008, 2047],
  );
});

test('falls back from specific to general and legacy USDA energy fields', () => {
  const general = extractNutrientsPer100g({
    foodNutrients: [{
      nutrient: { id: 2047, name: 'Energy (Atwater General Factors)', unitName: 'kcal' },
      amount: 360.285,
    }],
  });
  const legacy = extractNutrientsPer100g({
    foodNutrients: [{ nutrient: { id: 1008, name: 'Energy', unitName: 'kcal' }, amount: 116 }],
  });

  assert.equal(general.nutrients.energy_kcal, 360.285);
  assert.equal(general.metadata.energy_kcal.nutrient_id, 2047);
  assert.equal(legacy.nutrients.energy_kcal, 116);
  assert.equal(legacy.metadata.energy_kcal.nutrient_id, 1008);
});

test('calculates totals and per-serving values deterministically from grams', () => {
  const result = calculateRecipeNutrition({
    recipeId: 'SYNTHETIC-R01',
    servings: 2,
    ingredients: [
      { ingredient_id: 'SYN-TOFU', grams: 150, food: syntheticTofu },
      { ingredient_id: 'SYN-MUSHROOM', grams: 100, food: syntheticMushroom },
    ],
  });

  assert.equal(result.status, 'calculated');
  assert.deepEqual(result.totals, {
    energy_kcal: 170,
    protein_g: 17,
    sodium_mg: 35,
    potassium_mg: 600,
    carbohydrate_g: 9,
    fiber_g: 2.5,
    total_fat_g: 7.5,
    saturated_fat_g: 1.5,
  });
  assert.equal(result.per_serving.energy_kcal, 85);
  assert.equal(result.per_serving.protein_g, 8.5);
  assert.equal(result.per_serving.sodium_mg, 17.5);
  assert.equal(result.per_serving.potassium_mg, 300);
});

test('does not treat a missing nutrient as zero', () => {
  const incomplete = syntheticFood({
    fdcId: 900000003,
    description: 'SYNTHETIC incomplete fixture - not USDA data',
    nutrients: { energy_kcal: 50, protein_g: 5, sodium_mg: 10 },
  });
  const result = calculateRecipeNutrition({
    recipeId: 'SYNTHETIC-MISSING',
    servings: 1,
    ingredients: [{ ingredient_id: 'SYN-INCOMPLETE', grams: 100, food: incomplete }],
  });

  assert.equal(result.status, 'requires_nutrient_review');
  assert.equal('potassium_mg' in result.totals, false);
  assert.ok(result.unresolved[0].missing_nutrients.includes('potassium_mg'));
});

test('rejects zero or missing grams', () => {
  assert.throws(
    () => calculateRecipeNutrition({
      servings: 1,
      ingredients: [{ ingredient_id: 'SYN-TOFU', grams: 0, food: syntheticTofu }],
    }),
    /grams must be a positive number/,
  );
});

test('resolves only approved mappings with an integer FDC ID', () => {
  const library = {
    items: [
      {
        internal_ingredient_id: 'ING_TOFU_FIRM',
        canonical_name: 'tofu',
        aliases: ['firm tofu'],
        preparation_state: 'firm',
        fdc_id: 123456,
        review_status: 'approved',
      },
      {
        internal_ingredient_id: 'ING_TOFU_PENDING',
        canonical_name: 'tofu',
        aliases: [],
        preparation_state: 'soft',
        fdc_id: null,
        review_status: 'pending',
      },
    ],
  };

  const approved = resolveApprovedIngredient(library, {
    canonicalName: 'firm tofu',
    preparationState: 'firm',
  });
  const pending = resolveApprovedIngredient(library, {
    canonicalName: 'tofu',
    preparationState: 'soft',
  });
  assert.equal(approved.status, 'approved_match');
  assert.equal(approved.item.internal_ingredient_id, 'ING_TOFU_FIRM');
  assert.equal(pending.status, 'requires_review');
});

test('precision-verified mappings require an exact preparation state and remain separate from approved', () => {
  const library = { items: [{
    internal_ingredient_id: 'PRECISION_CHICKEN_RAW',
    canonical_name: 'chicken breast',
    aliases: [],
    preparation_state: 'raw',
    fdc_id: 2646170,
    review_status: 'precision_verified',
  }] };
  assert.equal(resolveApprovedIngredient(library, {
    canonicalName: 'chicken breast', preparationState: 'raw',
  }).status, 'requires_review');
  assert.equal(resolvePrecisionVerifiedIngredient(library, {
    canonicalName: 'chicken breast', preparationState: 'raw',
  }).status, 'precision_verified_match');
  assert.equal(resolvePrecisionVerifiedIngredient(library, {
    canonicalName: 'chicken breast',
  }).status, 'requires_preparation_state');
  assert.equal(resolvePrecisionVerifiedIngredient(library, {
    canonicalName: 'chicken breast', preparationState: 'cooked',
  }).status, 'not_found');
});

test('FDC client requires an API key without exposing a fallback credential', async () => {
  const client = new FdcClient({ apiKey: '', fetchImpl: async () => assert.fail('fetch should not run') });
  assert.equal(client.configured, false);
  await assert.rejects(() => client.searchFoods({ query: 'tofu' }), /USDA_FDC_API_KEY is not configured/);
});

test('FDC client sends bounded structured search requests', async () => {
  let captured;
  const client = new FdcClient({
    apiKey: 'synthetic-test-key',
    fetchImpl: async (url, options) => {
      captured = { url, options };
      return new Response(JSON.stringify({ foods: [] }), {
        status: 200,
        headers: { 'x-ratelimit-limit': '1000', 'x-ratelimit-remaining': '999' },
      });
    },
  });
  const result = await client.searchFoods({ query: 'tofu', pageSize: 500 });
  const body = JSON.parse(captured.options.body);
  assert.match(captured.url, /\/foods\/search\?api_key=/);
  assert.equal(body.query, 'tofu');
  assert.deepEqual(body.dataType, ['Foundation', 'SR Legacy']);
  assert.equal(body.pageSize, 50);
  assert.equal(body.requireAllWords, true);
  assert.equal(result.rateLimit.remaining, '999');
});

test('FDC refreshes append snapshots instead of overwriting history', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'nourishcare-fdc-cache-'));
  let call = 0;
  const client = new FdcClient({
    apiKey: 'synthetic-test-key',
    cacheDir,
    fetchImpl: async () => {
      call += 1;
      return new Response(JSON.stringify({
        fdcId: 900000010,
        description: `SYNTHETIC snapshot ${call} - not USDA data`,
        foodNutrients: [],
      }), { status: 200 });
    },
  });

  await client.getFood(900000010, { refresh: true });
  await client.getFood(900000010, { refresh: true });
  const snapshots = (await readdir(join(cacheDir, '900000010')))
    .filter((name) => name.endsWith('.json'));
  assert.equal(snapshots.length, 2);

  const cached = await client.getFood(900000010);
  assert.equal(cached.cached, true);
  assert.equal(cached.data.description, 'SYNTHETIC snapshot 2 - not USDA data');
  assert.equal(call, 2);
});

test('candidate evaluator recommends an exact complete Foundation match for review', () => {
  const food = {
    ...syntheticTofu,
    fdcId: 900000020,
    description: 'Chicken, breast, boneless, skinless, raw',
    dataType: 'Foundation',
    foodPortions: [{ amount: 1, modifier: 'piece', gramWeight: 120 }],
  };
  const result = evaluateFdcCandidate({
    canonical_name: 'chicken breast',
    preparation_state: 'raw',
    preferred_terms: ['boneless', 'skinless', 'raw'],
    excluded_terms: ['added solution', 'meat and skin', 'ground'],
  }, food);

  assert.equal(result.review_recommendation, 'recommended_for_review');
  assert.equal(result.core_nutrient_completeness.present, 4);
  assert.equal(result.portions[0].gram_weight, 120);
  assert.ok(result.score > 50);
});

test('candidate evaluator rejects added-solution chicken deterministically', () => {
  const food = {
    ...syntheticTofu,
    description: 'Chicken, breast, skinless, boneless, with added solution, raw',
    dataType: 'SR Legacy',
  };
  const result = evaluateFdcCandidate({
    canonical_name: 'chicken breast',
    preparation_state: 'raw',
    excluded_terms: ['added solution'],
  }, food);
  assert.equal(result.review_recommendation, 'reject_by_rule');
  assert.ok(result.flags.includes('added_solution'));
});

test('candidate evaluator rejects salted lentils when policy requires without salt', () => {
  const food = {
    ...syntheticTofu,
    description: 'Lentils, mature seeds, cooked, boiled, with salt',
    dataType: 'SR Legacy',
  };
  const result = evaluateFdcCandidate({
    canonical_name: 'lentils',
    preparation_state: 'cooked',
    salt_state: 'without salt',
    excluded_terms: ['with salt'],
  }, food);
  assert.equal(result.review_recommendation, 'reject_by_rule');
  assert.ok(result.flags.includes('salt_state_conflict'));
});

test('candidate evaluator requires specificity when cooking method is unresolved', () => {
  const food = {
    ...syntheticTofu,
    description: 'Egg, whole, cooked, hard-boiled',
    dataType: 'SR Legacy',
  };
  const result = evaluateFdcCandidate({
    canonical_name: 'egg',
    preparation_state: 'whole, cooked',
    requires_preparation_detail: true,
    specificity_reason: 'Choose a cooking method.',
  }, food);
  assert.equal(result.review_recommendation, 'requires_more_specific_ingredient');
  assert.ok(result.flags.includes('requires_preparation_detail'));
});

test('candidate evaluator flags missing core nutrients instead of approving', () => {
  const food = syntheticFood({
    fdcId: 900000021,
    description: 'Lentils, dry',
    nutrients: { energy_kcal: 100, protein_g: 10, sodium_mg: 5 },
  });
  food.dataType = 'Foundation';
  const result = evaluateFdcCandidate({
    canonical_name: 'lentils',
    preparation_state: 'dry',
  }, food);
  assert.equal(result.review_recommendation, 'requires_nutrient_review');
  assert.ok(result.core_nutrient_completeness.missing.includes('potassium_mg'));
});

test('shadow mapping observes approved coverage without inventing quantities', () => {
  const result = evaluateShadowMapping({
    research_id: 'SYNTHETIC-SHADOW-001',
    source: 'unit_test',
    cards: [{ candidate_id: 'C1', ingredients: ['firm tofu', 'ginger'] }],
  }, {
    items: [{
      internal_ingredient_id: 'ING_TOFU_FIRM',
      canonical_name: 'tofu',
      aliases: ['firm tofu'],
      preparation_state: 'firm',
      fdc_id: 123456,
      review_status: 'approved',
    }],
  });

  assert.equal(result.mode, 'shadow_observation_only');
  assert.equal(result.affects_patient_response, false);
  assert.equal(result.nutrition_calculated, false);
  assert.equal(result.summary.approved_mappings, 1);
  assert.equal(result.summary.unresolved_mappings, 1);
});

test('shadow requires preparation state before exposing a precise proposal', () => {
  const catalog = { items: [{
    canonical_name: 'chicken breast',
    preparation_state: 'raw',
    status: 'precise_match_proposed',
    proposed_fdc_id: 2646170,
    proposed_description: 'Chicken, breast, boneless, skinless, raw',
    proposed_data_type: 'Foundation',
    proposed_score: 88,
  }] };
  const incomplete = evaluateShadowMapping({
    research_id: 'SYNTHETIC-SHADOW-PRECISE-001',
    cards: [{ candidate_id: 'C1', ingredients: ['chicken breast'] }],
  }, { items: [] }, catalog);
  const exact = evaluateShadowMapping({
    research_id: 'SYNTHETIC-SHADOW-PRECISE-002',
    cards: [{ candidate_id: 'C1', ingredients: [{
      canonical_name: 'chicken breast',
      preparation_state: 'raw',
    }] }],
  }, { items: [] }, catalog);
  assert.equal(incomplete.cards[0].ingredient_mappings[0].precise_match.status, 'requires_preparation_state');
  assert.equal(incomplete.cards[0].ingredient_mappings[0].precise_match.proposed_fdc_id, null);
  assert.equal(exact.cards[0].ingredient_mappings[0].precise_match.status, 'precise_match_proposed');
  assert.equal(exact.cards[0].ingredient_mappings[0].precise_match.proposed_fdc_id, 2646170);
  assert.equal(exact.cards[0].ingredient_mappings[0].fdc_id, null);
});

test('shadow automatically uses a precision-verified mapping only for an exact descriptor', () => {
  const precisionLibrary = { items: [{
    internal_ingredient_id: 'PRECISION_CHICKEN_RAW',
    canonical_name: 'chicken breast',
    aliases: [],
    preparation_state: 'raw',
    fdc_id: 2646170,
    fdc_description: 'Chicken, breast, boneless, skinless, raw',
    data_type: 'Foundation',
    review_status: 'precision_verified',
    usage_scope: 'shadow_research_only',
    reference_basis: 'USDA nutrient values per 100 g',
    nutrient_profile_per_100g: { energy_kcal: 112.20227, protein_g: 22.525 },
    nutrient_metadata: { energy_kcal: { nutrient_id: 2048, unit: 'KCAL' } },
  }] };
  const result = evaluateShadowMapping({
    research_id: 'SYNTHETIC-SHADOW-VERIFIED-001',
    cards: [{ candidate_id: 'C1', ingredients: [{
      canonical_name: 'chicken breast', preparation_state: 'raw',
    }] }],
  }, { items: [] }, { items: [] }, precisionLibrary);
  const mapping = result.cards[0].ingredient_mappings[0];
  assert.equal(mapping.mapping_status, 'precision_verified_match');
  assert.equal(mapping.fdc_id, 2646170);
  assert.equal(mapping.precise_match.clinical_approval, false);
  assert.equal(result.summary.shadow_usable_coverage, 1);
  assert.equal(result.summary.unresolved_mappings, 0);
  assert.equal(result.status, 'precision_verified_complete_no_quantities');
  assert.equal(mapping.reference_profiles[0].nutrients_per_100g.protein_g, 22.525);
});

test('bare Flavor Card ingredient returns multiple verified per-100g reference profiles without choosing one', () => {
  const precisionLibrary = { items: [
    {
      canonical_name: 'chicken breast', preparation_state: 'raw', fdc_id: 2646170,
      fdc_description: 'Chicken, breast, boneless, skinless, raw', data_type: 'Foundation',
      review_status: 'precision_verified', reference_basis: 'USDA nutrient values per 100 g',
      nutrient_profile_per_100g: { energy_kcal: 112.20227, protein_g: 22.525 },
      nutrient_metadata: {}, verification: { score: 88 },
    },
    {
      canonical_name: 'chicken breast', preparation_state: 'cooked, roasted', fdc_id: 171477,
      fdc_description: 'Chicken, breast, meat only, cooked, roasted', data_type: 'SR Legacy',
      review_status: 'precision_verified', reference_basis: 'USDA nutrient values per 100 g',
      nutrient_profile_per_100g: { energy_kcal: 165, protein_g: 31.02 },
      nutrient_metadata: {}, verification: { score: 89 },
    },
  ] };
  const result = evaluateShadowMapping({
    research_id: 'SYNTHETIC-FLAVOR-REFERENCE-001',
    cards: [{ candidate_id: 'C1', ingredients: ['chicken breast'] }],
  }, { items: [] }, { items: [] }, precisionLibrary);
  const mapping = result.cards[0].ingredient_mappings[0];
  assert.equal(mapping.fdc_id, null);
  assert.equal(mapping.reference_profiles.length, 2);
  assert.deepEqual(mapping.reference_profiles.map((item) => item.fdc_id), [2646170, 171477]);
  assert.equal(result.status, 'reference_profiles_complete_no_quantities');
  assert.equal(result.nutrition_reference_values_provided, true);
  assert.equal(result.summary.reference_profile_count, 2);
});

test('shadow endpoint rejects extra fields to avoid accidental clinical data logging', () => {
  assert.throws(() => evaluateShadowMapping({
    research_id: 'SYNTHETIC-SHADOW-002',
    cards: [],
    patient_profile: { name: 'must not be accepted' },
  }, { items: [] }), /rejects unexpected fields/);
});

test('shadow snapshots are append-only', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'nourishcare-shadow-log-'));
  const observation = evaluateShadowMapping({
    research_id: 'SYNTHETIC-SHADOW-003',
    cards: [],
  }, { items: [] });
  await writeShadowSnapshot(logDir, observation);
  await writeShadowSnapshot(logDir, observation);
  assert.equal((await readdir(logDir)).filter((name) => name.endsWith('.json')).length, 2);
});

function preciseCandidate({ fdcId, score, recommendation = 'recommended_for_review', flags = [], dataType = 'Foundation' }) {
  return {
    fdc_id: fdcId,
    description: `SYNTHETIC precise candidate ${fdcId} - not USDA data`,
    data_type: dataType,
    score,
    review_recommendation: recommendation,
    flags,
    core_nutrient_completeness: { present: 4, expected: 4, missing: [] },
  };
}

test('precise selector proposes a unique high-confidence FDC ID with audit evidence', () => {
  const result = selectPreciseFdcMatch({ candidates: [
    preciseCandidate({ fdcId: 900000101, score: 88 }),
    preciseCandidate({ fdcId: 900000102, score: 81, dataType: 'SR Legacy' }),
  ] });
  assert.equal(result.status, 'precise_match_proposed');
  assert.equal(result.proposed_fdc_id, 900000101);
  assert.equal(result.auto_approved, false);
  assert.equal(result.runner_up.score_margin, 7);
});

test('precise selector refuses candidates without enough separation', () => {
  const result = selectPreciseFdcMatch({ candidates: [
    preciseCandidate({ fdcId: 900000103, score: 88 }),
    preciseCandidate({ fdcId: 900000104, score: 85, dataType: 'SR Legacy' }),
  ] });
  assert.equal(result.status, 'ambiguous_eligible_candidates');
  assert.equal(result.proposed_fdc_id, null);
});

test('precise selector blocks preparation conflicts even at a high score', () => {
  const result = selectPreciseFdcMatch({ candidates: [
    preciseCandidate({
      fdcId: 900000105,
      score: 95,
      recommendation: 'reject_by_rule',
      flags: ['preparation_mismatch:raw'],
    }),
  ] });
  assert.equal(result.status, 'no_eligible_candidate');
  assert.equal(result.proposed_fdc_id, null);
  assert.ok(result.candidate_audit[0].rejection_reasons.includes('blocking_flag:preparation_mismatch:raw'));
});

test('auto discovery accepts a generic complete USDA reference profile', () => {
  const food = {
    ...syntheticTofu,
    fdcId: 900000201,
    description: 'Tomatoes, red, ripe, raw, year round average',
    dataType: 'Foundation',
  };
  const result = evaluateAutoReferenceProfile('tomato', food);
  assert.equal(result.accepted, true);
  assert.equal(result.profile.preparation_state, 'raw');
  assert.equal(result.profile.review_status, 'auto_reference_profile');
});

test('auto discovery rejects salted or branded product references', () => {
  const salted = evaluateAutoReferenceProfile('tomato', {
    ...syntheticTofu,
    fdcId: 900000202,
    description: 'Tomato, cooked, with salt',
    dataType: 'SR Legacy',
  });
  const branded = evaluateAutoReferenceProfile('tofu', {
    ...syntheticTofu,
    fdcId: 900000203,
    description: 'HOUSE FOODS Premium Tofu',
    dataType: 'SR Legacy',
  });
  assert.equal(salted.accepted, false);
  assert.ok(salted.rejection_reasons.includes('blocked_term:with salt'));
  assert.equal(branded.accepted, false);
  assert.ok(branded.rejection_reasons.includes('branded_or_product_specific'));
});

test('auto discovery rejects foods that merely contain the requested ingredient', () => {
  const tofuMayonnaise = evaluateAutoReferenceProfile('tofu', {
    ...syntheticTofu,
    fdcId: 900000204,
    description: 'Mayonnaise, made with tofu',
    dataType: 'SR Legacy',
  });
  const oliveMayonnaise = evaluateAutoReferenceProfile('olive oil', {
    ...syntheticTofu,
    fdcId: 900000205,
    description: 'Mayonnaise, reduced fat, with olive oil',
    dataType: 'SR Legacy',
  });
  const mixedOil = evaluateAutoReferenceProfile('olive oil', {
    ...syntheticTofu,
    fdcId: 900000206,
    description: 'Oil, corn, peanut, and olive',
    dataType: 'SR Legacy',
  });
  assert.equal(tofuMayonnaise.accepted, false);
  assert.ok(tofuMayonnaise.rejection_reasons.includes('identity_dilution:mayonnaise'));
  assert.equal(oliveMayonnaise.accepted, false);
  assert.equal(mixedOil.accepted, false);
  assert.ok(mixedOil.rejection_reasons.includes('identity_dilution:mixed_oils'));
});

test('auto discovery rejects lookalike species and derivative snack or beverage products', () => {
  const lemonGrass = evaluateAutoReferenceProfile('lemon', {
    ...syntheticTofu,
    fdcId: 900000207,
    description: 'Lemon grass (citronella), raw',
    dataType: 'SR Legacy',
  });
  const potatoChips = evaluateAutoReferenceProfile('potato', {
    ...syntheticTofu,
    fdcId: 900000208,
    description: 'Snack, potato chips, made from dried potatoes, plain',
    dataType: 'SR Legacy',
  });
  const gingerAle = evaluateAutoReferenceProfile('ginger', {
    ...syntheticTofu,
    fdcId: 900000209,
    description: 'Beverages, carbonated, ginger ale',
    dataType: 'SR Legacy',
  });
  assert.equal(lemonGrass.accepted, false);
  assert.ok(lemonGrass.rejection_reasons.includes('identity_dilution:grass'));
  assert.equal(potatoChips.accepted, false);
  assert.equal(gingerAle.accepted, false);
});

test('auto discovery requires the requested ingredient to be the primary food identity', () => {
  const potatoBread = evaluateAutoReferenceProfile('potato', {
    ...syntheticTofu,
    fdcId: 900000210,
    description: 'Bread, potato',
    dataType: 'SR Legacy',
  });
  const potatoSalad = evaluateAutoReferenceProfile('potato', {
    ...syntheticTofu,
    fdcId: 900000211,
    description: 'Potato salad with egg',
    dataType: 'SR Legacy',
  });
  const gingerCookies = evaluateAutoReferenceProfile('ginger', {
    ...syntheticTofu,
    fdcId: 900000212,
    description: 'Archway Home Style Cookies, Reduced Fat Ginger Snaps',
    dataType: 'SR Legacy',
  });
  const blackPepper = evaluateAutoReferenceProfile('black pepper', {
    ...syntheticTofu,
    fdcId: 900000213,
    description: 'Spices, pepper, black',
    dataType: 'SR Legacy',
  });
  assert.equal(potatoBread.accepted, false);
  assert.ok(potatoBread.rejection_reasons.includes('canonical_not_primary_identity'));
  assert.equal(potatoSalad.accepted, false);
  assert.equal(gingerCookies.accepted, false);
  assert.equal(blackPepper.accepted, true);
});

test('auto discovery accepts the standard generic olive oil record', () => {
  const oliveOil = evaluateAutoReferenceProfile('olive oil', {
    ...syntheticTofu,
    fdcId: 900000214,
    description: 'Oil, olive, salad or cooking',
    dataType: 'SR Legacy',
  });
  assert.equal(oliveOil.accepted, true);
  assert.equal(oliveOil.profile.preparation_state, 'oil');
});

test('discovery queue writes append-only normalized events', async () => {
  const queueDir = await mkdtemp(join(tmpdir(), 'nourishcare-discovery-queue-'));
  await enqueueDiscoveryIngredient(queueDir, '  Tomatoes  ', 'synthetic_test');
  await enqueueDiscoveryIngredient(queueDir, 'tomatoes', 'synthetic_test');
  const files = (await readdir(queueDir)).filter((name) => name.endsWith('.json'));
  assert.equal(files.length, 2);
  const event = JSON.parse(await (await import('node:fs/promises')).readFile(join(queueDir, files[0]), 'utf8'));
  assert.equal(event.ingredient, 'tomatoes');
});

test('recipe evaluator accepts only supplied USDA profiles and calculates totals in code', () => {
  const result = evaluateRecipePlan({
    modelOutput: syntheticRecipePlan(),
    shadowObservation: syntheticRecipeContext,
    nutritionTargets: {
      energy_kcal: { min: 80, max: 90 },
      protein_g: { min: 8, max: 10 },
      sodium_mg: { max: 100 },
    },
  });

  assert.equal(result.status, 'validated_for_dietitian_review');
  assert.equal(result.summary.passing_recipes, 3);
  assert.equal(result.recipes[0].nutrition.totals.energy_kcal, 170);
  assert.equal(result.recipes[0].nutrition.per_serving.energy_kcal, 85);
  assert.equal(result.recipes[0].nutrition.per_serving.protein_g, 8.5);
  assert.equal(result.recipes[0].recipe.ingredients[0].household_measure.label, '1 cup');
  assert.equal(result.recipes[0].recipe.ingredients[1].household_measure, null);
  assert.equal(result.recipes[0].recipe.clinical_approval, false);
  assert.equal(result.patient_visible, false);
});

test('household display metadata never changes nutrition totals and historical profiles remain grams-only', () => {
  const withPortions = evaluateRecipePlan({
    modelOutput: syntheticRecipePlan(),
    shadowObservation: syntheticRecipeContext,
  });
  const historicalContext = structuredClone(syntheticRecipeContext);
  delete historicalContext.cards[0].ingredient_mappings[0].reference_profiles[0].portions;
  const gramsOnly = evaluateRecipePlan({
    modelOutput: syntheticRecipePlan(),
    shadowObservation: historicalContext,
  });
  assert.deepEqual(withPortions.recipes[0].nutrition, gramsOnly.recipes[0].nutrition);
  assert.equal(gramsOnly.recipes[0].recipe.ingredients[0].household_measure, null);
});

test('recipe evaluator rejects an FDC ID that was not supplied for the ingredient', () => {
  const plan = syntheticRecipePlan();
  plan.recipes[0].ingredients[0].fdc_id = 123456;
  const result = evaluateRecipePlan({
    modelOutput: plan,
    shadowObservation: syntheticRecipeContext,
  });

  assert.equal(result.status, 'revision_required');
  assert.ok(result.revision_feedback.some((item) => item.code === 'fdc_id_not_allowed_for_ingredient'));
  assert.equal(result.recipes[0].nutrition, null);
});

test('recipe evaluator sends nutrition target misses to one-revision feedback', () => {
  const result = evaluateRecipePlan({
    modelOutput: syntheticRecipePlan(),
    shadowObservation: syntheticRecipeContext,
    nutritionTargets: { sodium_mg: { max: 10 } },
  });

  assert.equal(result.status, 'revision_required');
  const targetFailure = result.revision_feedback.find((item) => item.code === 'nutrition_target_not_met');
  assert.equal(targetFailure.nutrient, 'sodium_mg');
  assert.equal(targetFailure.status, 'above_maximum');
});

test('recipe evaluator rejects hard-avoid ingredient text even with a valid FDC ID', () => {
  const plan = syntheticRecipePlan();
  plan.recipes[1].ingredients[0].display_name = 'tofu with soy sauce';
  const result = evaluateRecipePlan({
    modelOutput: plan,
    shadowObservation: syntheticRecipeContext,
  });

  assert.equal(result.status, 'revision_required');
  assert.ok(result.revision_feedback.some((item) => item.code === 'prohibited_ingredient'));
});

test('nutrition targets reject unsupported nutrients and invalid ranges', () => {
  assert.throws(() => normalizeNutritionTargets({ vitamin_magic: { max: 1 } }), /Unsupported/);
  assert.throws(() => normalizeNutritionTargets({ sodium_mg: { min: 100, max: 50 } }), /cannot exceed/);
});

test('recipe evaluation snapshots are append-only', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'nourishcare-recipe-evaluation-'));
  const snapshot = { research_id: 'SYNTHETIC-RECIPE-LOG', evaluation: { status: 'revision_required' } };
  const first = await writeRecipeEvaluationSnapshot(logDir, snapshot);
  const second = await writeRecipeEvaluationSnapshot(logDir, snapshot);
  assert.notEqual(first, second);
  assert.equal((await readdir(logDir)).filter((name) => name.endsWith('.json')).length, 2);
});
