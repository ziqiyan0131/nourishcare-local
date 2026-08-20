import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { calculateRecipeNutrition, TARGET_NUTRIENTS } from './nutrition-calculator.mjs';
import { deriveHouseholdMeasure } from './household-measure.mjs';

const NUTRIENT_KEYS = new Set(Object.keys(TARGET_NUTRIENTS));
const PLAN_KEYS = new Set(['plan_version', 'recipes']);
const RECIPE_KEYS = new Set([
  'recipe_id',
  'title',
  'meal_type',
  'servings',
  'ingredients',
  'steps',
  'rationale',
  'dietitian_review_notes',
]);
const INGREDIENT_KEYS = new Set([
  'canonical_name',
  'display_name',
  'preparation_state',
  'fdc_id',
  'grams',
]);

const DEFAULT_HARD_AVOID = [
  'soy sauce',
  'fish sauce',
  'oyster sauce',
  'miso',
  'bouillon',
  'seasoning packet',
  'salt substitute',
  'potassium chloride',
  'raw shellfish',
  'bacon',
  'sausage',
  'deli meat',
  'ham',
  'pickled',
  'alcohol',
  'beer',
  'wine',
];

function clean(value, maxLength = 200) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, maxLength);
}

function lower(value) {
  return clean(value).toLowerCase();
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function unknownKeys(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value).filter((key) => !allowed.has(key));
}

function issue(code, path, message, details = {}) {
  return { code, path, message, ...details };
}

export function normalizeNutritionTargets(value) {
  if (value === undefined || value === null) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('nutrition_targets must be an object.');
  }
  const unsupported = Object.keys(value).filter((key) => !NUTRIENT_KEYS.has(key));
  if (unsupported.length) throw new Error(`Unsupported nutrition targets: ${unsupported.join(', ')}.`);

  const normalized = {};
  for (const [key, range] of Object.entries(value)) {
    if (!range || typeof range !== 'object' || Array.isArray(range)) {
      throw new Error(`nutrition_targets.${key} must contain min and/or max.`);
    }
    const rangeUnknown = Object.keys(range).filter((name) => !['min', 'max'].includes(name));
    if (rangeUnknown.length) {
      throw new Error(`nutrition_targets.${key} rejects fields: ${rangeUnknown.join(', ')}.`);
    }
    const min = range.min === undefined ? null : finiteNumber(range.min);
    const max = range.max === undefined ? null : finiteNumber(range.max);
    if ((range.min !== undefined && min === null) || (range.max !== undefined && max === null)) {
      throw new Error(`nutrition_targets.${key} min/max must be finite numbers.`);
    }
    if (min === null && max === null) throw new Error(`nutrition_targets.${key} requires min or max.`);
    if ((min !== null && min < 0) || (max !== null && max < 0)) {
      throw new Error(`nutrition_targets.${key} cannot be negative.`);
    }
    if (min !== null && max !== null && min > max) {
      throw new Error(`nutrition_targets.${key} min cannot exceed max.`);
    }
    normalized[key] = { ...(min === null ? {} : { min }), ...(max === null ? {} : { max }) };
  }
  return normalized;
}

function buildProfileIndex(shadowObservation) {
  const index = new Map();
  for (const card of shadowObservation?.cards || []) {
    for (const mapping of card?.ingredient_mappings || []) {
      const canonicalName = lower(mapping?.ingredient);
      for (const profile of mapping?.reference_profiles || []) {
        const fdcId = Number(profile?.fdc_id);
        if (!canonicalName || !Number.isInteger(fdcId)) continue;
        index.set(`${canonicalName}|${fdcId}`, {
          canonical_name: clean(mapping.ingredient, 120),
          preparation_state: clean(profile.preparation_state, 120),
          fdc_id: fdcId,
          fdc_description: clean(profile.fdc_description, 240),
          data_type: clean(profile.data_type, 80),
          nutrients_per_100g: profile.nutrients_per_100g || {},
          nutrient_metadata: profile.nutrient_metadata || {},
          portions: Array.isArray(profile.portions) ? profile.portions : [],
        });
      }
    }
  }
  return index;
}

function validateNutritionTargets(calculation, targets, path) {
  const checks = [];
  const failures = [];
  for (const [nutrient, range] of Object.entries(targets)) {
    const actual = finiteNumber(calculation?.per_serving?.[nutrient]);
    let status = 'within_target';
    if (actual === null) status = 'missing';
    else if (range.min !== undefined && actual < range.min) status = 'below_minimum';
    else if (range.max !== undefined && actual > range.max) status = 'above_maximum';
    const check = {
      nutrient,
      actual,
      unit: TARGET_NUTRIENTS[nutrient].unit,
      target: range,
      status,
    };
    checks.push(check);
    if (status !== 'within_target') {
      failures.push(issue(
        'nutrition_target_not_met',
        `${path}.nutrition.${nutrient}`,
        `${nutrient} is ${status}.`,
        check,
      ));
    }
  }
  return { checks, failures };
}

function sanitizeStringList(value, limit, maxLength) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, limit).map((item) => clean(item, maxLength)).filter(Boolean);
}

export function evaluateRecipePlan({
  modelOutput,
  shadowObservation,
  nutritionTargets,
  hardAvoidTerms = [],
  expectedRecipeCount = 3,
} = {}) {
  const targets = normalizeNutritionTargets(nutritionTargets);
  const globalIssues = [];
  const profileIndex = buildProfileIndex(shadowObservation);
  const avoidTerms = [...new Set([...DEFAULT_HARD_AVOID, ...hardAvoidTerms].map(lower).filter(Boolean))];

  if (!modelOutput || typeof modelOutput !== 'object' || Array.isArray(modelOutput)) {
    globalIssues.push(issue('invalid_plan', '$', 'Model output must be a JSON object.'));
  }
  const plan = modelOutput && typeof modelOutput === 'object' && !Array.isArray(modelOutput)
    ? modelOutput
    : {};
  const planUnknown = unknownKeys(plan, PLAN_KEYS);
  if (planUnknown.length) {
    globalIssues.push(issue('unexpected_fields', '$', `Unexpected plan fields: ${planUnknown.join(', ')}.`));
  }
  const recipes = Array.isArray(plan.recipes) ? plan.recipes : [];
  if (recipes.length !== expectedRecipeCount) {
    globalIssues.push(issue(
      'recipe_count_mismatch',
      '$.recipes',
      `Expected exactly ${expectedRecipeCount} recipes; received ${recipes.length}.`,
    ));
  }

  const seenRecipeIds = new Set();
  const evaluatedRecipes = recipes.slice(0, 5).map((recipe, recipeIndex) => {
    const path = `$.recipes[${recipeIndex}]`;
    const hardFails = [];
    const softFlags = [];
    const recipeUnknown = unknownKeys(recipe, RECIPE_KEYS);
    if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) {
      hardFails.push(issue('invalid_recipe', path, 'Recipe must be an object.'));
      return { recipe: null, nutrition: null, target_checks: [], hard_fails: hardFails, soft_flags: [] };
    }
    if (recipeUnknown.length) {
      hardFails.push(issue('unexpected_fields', path, `Unexpected recipe fields: ${recipeUnknown.join(', ')}.`));
    }

    const recipeId = clean(recipe.recipe_id, 80);
    if (!recipeId) hardFails.push(issue('missing_recipe_id', `${path}.recipe_id`, 'recipe_id is required.'));
    if (recipeId && seenRecipeIds.has(recipeId)) {
      hardFails.push(issue('duplicate_recipe_id', `${path}.recipe_id`, 'recipe_id must be unique.'));
    }
    seenRecipeIds.add(recipeId);

    const servings = finiteNumber(recipe.servings);
    if (servings === null || servings < 1 || servings > 12) {
      hardFails.push(issue('invalid_servings', `${path}.servings`, 'servings must be between 1 and 12.'));
    }
    const rawIngredients = Array.isArray(recipe.ingredients) ? recipe.ingredients : [];
    if (rawIngredients.length < 2 || rawIngredients.length > 20) {
      hardFails.push(issue(
        'invalid_ingredient_count',
        `${path}.ingredients`,
        'Each recipe must contain between 2 and 20 ingredients.',
      ));
    }

    const hydratedIngredients = rawIngredients.slice(0, 20).map((ingredient, ingredientIndex) => {
      const ingredientPath = `${path}.ingredients[${ingredientIndex}]`;
      if (!ingredient || typeof ingredient !== 'object' || Array.isArray(ingredient)) {
        hardFails.push(issue('invalid_ingredient', ingredientPath, 'Ingredient must be an object.'));
        return null;
      }
      const ingredientUnknown = unknownKeys(ingredient, INGREDIENT_KEYS);
      if (ingredientUnknown.length) {
        hardFails.push(issue(
          'unexpected_fields',
          ingredientPath,
          `Unexpected ingredient fields: ${ingredientUnknown.join(', ')}.`,
        ));
      }
      const canonicalName = clean(ingredient.canonical_name, 120);
      const preparationState = clean(ingredient.preparation_state, 120);
      const displayName = clean(ingredient.display_name || canonicalName, 160);
      const fdcId = Number(ingredient.fdc_id);
      const grams = finiteNumber(ingredient.grams);
      if (!canonicalName) {
        hardFails.push(issue('missing_canonical_name', `${ingredientPath}.canonical_name`, 'canonical_name is required.'));
      }
      if (!Number.isInteger(fdcId)) {
        hardFails.push(issue('invalid_fdc_id', `${ingredientPath}.fdc_id`, 'fdc_id must be an integer.'));
      }
      if (grams === null || grams < 0.1 || grams > 2000) {
        hardFails.push(issue('invalid_grams', `${ingredientPath}.grams`, 'grams must be between 0.1 and 2000.'));
      }
      const profile = profileIndex.get(`${lower(canonicalName)}|${fdcId}`);
      const preparationMatches = profile
        ? lower(preparationState) === lower(profile.preparation_state)
        : false;
      if (!profile) {
        hardFails.push(issue(
          'fdc_id_not_allowed_for_ingredient',
          `${ingredientPath}.fdc_id`,
          'The FDC ID is not one of the supplied USDA profiles for this ingredient.',
          { canonical_name: canonicalName, fdc_id: Number.isFinite(fdcId) ? fdcId : null },
        ));
      } else if (!preparationMatches) {
        hardFails.push(issue(
          'preparation_state_mismatch',
          `${ingredientPath}.preparation_state`,
          'preparation_state must exactly match the selected USDA profile.',
          { expected: profile.preparation_state, actual: preparationState },
        ));
      }
      const avoidHits = avoidTerms.filter((term) =>
        lower(`${canonicalName} ${displayName} ${preparationState}`).includes(term)
      );
      if (avoidHits.length) {
        hardFails.push(issue(
          'prohibited_ingredient',
          ingredientPath,
          'Ingredient conflicts with a hard-avoid term.',
          { hits: avoidHits },
        ));
      }
      if (!profile || grams === null) return null;
      return {
        ingredient_id: `${recipeId || `recipe-${recipeIndex + 1}`}-${ingredientIndex + 1}`,
        canonical_name: canonicalName,
        display_name: displayName,
        preparation_state: profile.preparation_state,
        fdc_id: profile.fdc_id,
        fdc_description: profile.fdc_description,
        data_type: profile.data_type,
        grams: round(grams),
        household_measure: preparationMatches
          ? deriveHouseholdMeasure({
              grams,
              portions: profile.portions,
              fdcId: profile.fdc_id,
            })
          : null,
        nutrients_per_100g: profile.nutrients_per_100g,
        nutrient_metadata: profile.nutrient_metadata,
      };
    }).filter(Boolean);

    let calculation = null;
    if (servings !== null && servings > 0 && hydratedIngredients.length === rawIngredients.length) {
      try {
        calculation = calculateRecipeNutrition({
          recipeId,
          servings,
          ingredients: hydratedIngredients,
        });
        if (calculation.status !== 'calculated') {
          hardFails.push(issue(
            'required_nutrients_missing',
            `${path}.nutrition`,
            'One or more selected USDA profiles are missing required nutrients.',
            { unresolved: calculation.unresolved },
          ));
        }
      } catch (error) {
        hardFails.push(issue('nutrition_calculation_failed', `${path}.nutrition`, clean(error?.message, 300)));
      }
    }

    const targetResult = calculation
      ? validateNutritionTargets(calculation, targets, path)
      : { checks: [], failures: [] };
    hardFails.push(...targetResult.failures);
    if (Object.keys(targets).length === 0) {
      softFlags.push({ code: 'nutrition_targets_not_provided', message: 'Only structural and safety QC was applied.' });
    }

    const normalizedRecipe = {
      recipe_id: recipeId,
      title: clean(recipe.title, 160),
      meal_type: clean(recipe.meal_type, 80),
      servings,
      ingredients: hydratedIngredients,
      steps: sanitizeStringList(recipe.steps, 20, 500),
      rationale: clean(recipe.rationale, 600),
      dietitian_review_notes: sanitizeStringList(recipe.dietitian_review_notes, 20, 400),
      clinical_approval: false,
      patient_visible: false,
    };
    return {
      recipe: normalizedRecipe,
      nutrition: calculation,
      target_checks: targetResult.checks,
      hard_fails: hardFails,
      soft_flags: softFlags,
      passes: hardFails.length === 0,
    };
  });

  const allIssues = [
    ...globalIssues,
    ...evaluatedRecipes.flatMap((item) => item.hard_fails),
  ];
  const status = allIssues.length === 0 ? 'validated_for_dietitian_review' : 'revision_required';
  return {
    status,
    mode: 'internal_research_shadow',
    affects_patient_response: false,
    clinical_approval: false,
    patient_visible: false,
    calculation_authority: 'local_deterministic_code_using_USDA_per_100g_profiles',
    target_basis: 'per_serving',
    nutrition_targets: targets,
    summary: {
      expected_recipes: expectedRecipeCount,
      received_recipes: recipes.length,
      evaluated_recipes: evaluatedRecipes.length,
      passing_recipes: evaluatedRecipes.filter((item) => item.passes).length,
      hard_fail_count: allIssues.length,
      reference_profiles_available: profileIndex.size,
    },
    global_issues: globalIssues,
    recipes: evaluatedRecipes,
    revision_feedback: allIssues.slice(0, 50),
  };
}

export async function writeRecipeEvaluationSnapshot(logDir, snapshot) {
  if (!logDir) return null;
  await mkdir(logDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const path = join(logDir, `${timestamp}-${randomUUID()}.json`);
  await writeFile(path, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: 'wx' });
  return path;
}

export { DEFAULT_HARD_AVOID };
