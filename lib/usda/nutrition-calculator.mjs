const TARGET_NUTRIENTS = {
  energy_kcal: {
    ids: new Set([1008, 2047, 2048]),
    names: new Set([
      'energy',
      'energy (atwater general factors)',
      'energy (atwater specific factors)',
    ]),
    unit: 'KCAL',
    selectionPriority: [2048, 2047, 1008],
    selectionPolicy: 'atwater_specific_then_general_then_legacy_energy',
  },
  protein_g: {
    ids: new Set([1003]),
    names: new Set(['protein']),
    unit: 'G',
  },
  sodium_mg: {
    ids: new Set([1093]),
    names: new Set(['sodium, na', 'sodium']),
    unit: 'MG',
  },
  potassium_mg: {
    ids: new Set([1092]),
    names: new Set(['potassium, k', 'potassium']),
    unit: 'MG',
  },
  carbohydrate_g: {
    ids: new Set([1005]),
    names: new Set(['carbohydrate, by difference', 'carbohydrate']),
    unit: 'G',
  },
  fiber_g: {
    ids: new Set([1079]),
    names: new Set(['fiber, total dietary', 'dietary fiber']),
    unit: 'G',
  },
  total_fat_g: {
    ids: new Set([1004]),
    names: new Set(['total lipid (fat)', 'total fat']),
    unit: 'G',
  },
  saturated_fat_g: {
    ids: new Set([1258]),
    names: new Set(['fatty acids, total saturated', 'saturated fat']),
    unit: 'G',
  },
};

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function nutrientParts(entry) {
  const nutrient = entry?.nutrient || {};
  return {
    id: finiteNumber(nutrient.id ?? entry?.nutrientId),
    name: String(nutrient.name ?? entry?.nutrientName ?? '').trim().toLowerCase(),
    unit: String(nutrient.unitName ?? entry?.unitName ?? '').trim().toUpperCase(),
    amount: finiteNumber(entry?.amount ?? entry?.value),
    loq: finiteNumber(entry?.loq),
  };
}

function findTargetKey(parts) {
  for (const [key, target] of Object.entries(TARGET_NUTRIENTS)) {
    const idMatches = parts.id !== null && target.ids.has(parts.id);
    const nameMatches = target.names.has(parts.name);
    if ((idMatches || nameMatches) && parts.unit === target.unit) return key;
  }
  return null;
}

export function extractNutrientsPer100g(food) {
  const source = Array.isArray(food?.foodNutrients) ? food.foodNutrients : [];
  const nutrients = {};
  const metadata = {};
  const candidates = {};

  for (const entry of source) {
    const parts = nutrientParts(entry);
    const key = findTargetKey(parts);
    if (!key || parts.amount === null) continue;
    if (!candidates[key]) candidates[key] = [];
    candidates[key].push(parts);
  }

  for (const [key, matches] of Object.entries(candidates)) {
    const target = TARGET_NUTRIENTS[key];
    const priority = target.selectionPriority || [];
    const selected = [...matches].sort((a, b) => {
      const aRank = priority.indexOf(a.id);
      const bRank = priority.indexOf(b.id);
      return (aRank === -1 ? Number.MAX_SAFE_INTEGER : aRank)
        - (bRank === -1 ? Number.MAX_SAFE_INTEGER : bRank);
    })[0];
    nutrients[key] = selected.amount;
    metadata[key] = {
      nutrient_id: selected.id,
      nutrient_name: selected.name,
      unit: selected.unit,
      loq: selected.loq,
      ...(target.selectionPolicy ? {
        selection_policy: target.selectionPolicy,
        alternatives: matches
          .filter((item) => item !== selected)
          .map((item) => ({
            nutrient_id: item.id,
            nutrient_name: item.name,
            amount: item.amount,
            unit: item.unit,
          })),
      } : {}),
    };
  }

  return {
    nutrients,
    metadata,
    missing: Object.keys(TARGET_NUTRIENTS).filter((key) => !(key in nutrients)),
  };
}

function validateIngredient(ingredient, index) {
  const grams = finiteNumber(ingredient?.grams);
  if (grams === null || grams <= 0) {
    throw new Error(`ingredients[${index}].grams must be a positive number.`);
  }
  if (!ingredient?.food && !ingredient?.nutrients_per_100g) {
    throw new Error(`ingredients[${index}] requires food or nutrients_per_100g.`);
  }
  return grams;
}

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function calculateRecipeNutrition({ recipeId, servings, ingredients } = {}) {
  const servingCount = finiteNumber(servings);
  if (servingCount === null || servingCount <= 0) throw new Error('servings must be a positive number.');
  if (!Array.isArray(ingredients) || ingredients.length === 0) {
    throw new Error('ingredients must be a non-empty array.');
  }

  const totals = {};
  const unresolved = [];
  const lineItems = ingredients.map((ingredient, index) => {
    const grams = validateIngredient(ingredient, index);
    const extracted = ingredient.food
      ? extractNutrientsPer100g(ingredient.food)
      : {
          nutrients: ingredient.nutrients_per_100g,
          metadata: ingredient.nutrient_metadata || {},
          missing: Object.keys(TARGET_NUTRIENTS).filter(
            (key) => finiteNumber(ingredient.nutrients_per_100g?.[key]) === null,
          ),
        };
    const calculated = {};

    for (const key of Object.keys(TARGET_NUTRIENTS)) {
      const per100g = finiteNumber(extracted.nutrients?.[key]);
      if (per100g === null) continue;
      const amount = (per100g * grams) / 100;
      calculated[key] = round(amount);
      totals[key] = (totals[key] || 0) + amount;
    }

    if (extracted.missing.length) {
      unresolved.push({
        ingredient_id: ingredient.ingredient_id || null,
        fdc_id: ingredient.fdc_id || ingredient.food?.fdcId || null,
        missing_nutrients: extracted.missing,
      });
    }

    return {
      ingredient_id: ingredient.ingredient_id || null,
      display_name: ingredient.display_name || ingredient.food?.description || null,
      fdc_id: ingredient.fdc_id || ingredient.food?.fdcId || null,
      grams,
      nutrients_per_100g: extracted.nutrients,
      nutrient_metadata: extracted.metadata,
      calculated_nutrients: calculated,
      missing_nutrients: extracted.missing,
    };
  });

  const roundedTotals = Object.fromEntries(
    Object.entries(totals).map(([key, value]) => [key, round(value)]),
  );
  const perServing = Object.fromEntries(
    Object.entries(totals).map(([key, value]) => [key, round(value / servingCount)]),
  );
  const required = ['energy_kcal', 'protein_g', 'sodium_mg', 'potassium_mg'];
  const requiredComplete = required.every((key) => key in roundedTotals)
    && unresolved.every((item) => required.every((key) => !item.missing_nutrients.includes(key)));

  return {
    recipe_id: recipeId || null,
    servings: servingCount,
    status: requiredComplete ? 'calculated' : 'requires_nutrient_review',
    calculation_method: 'USDA nutrient-per-100g multiplied by ingredient grams',
    totals: roundedTotals,
    per_serving: perServing,
    ingredients: lineItems,
    unresolved,
  };
}

export { TARGET_NUTRIENTS };
