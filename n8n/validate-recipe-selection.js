const input = $json.body || $json;
const clean = (value, max = 160) => String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
const allowedTopLevel = new Set([
  'research_id',
  'selected_candidate_ids',
  'selected_cards',
  'nutrition_targets',
  'recipe_settings',
  'hard_avoid_ingredients',
  'malnutrition_screening_inputs',
  'fluid_status',
]);
const unknownTopLevel = Object.keys(input || {}).filter((key) => !allowedTopLevel.has(key));
if (unknownTopLevel.length) throw new Error(`Preference payload rejects fields: ${unknownTopLevel.join(', ')}.`);

const researchId = clean(input.research_id, 128);
if (!researchId || !/^[A-Za-z0-9._:-]+$/.test(researchId)) {
  throw new Error('research_id must be a deidentified token.');
}

if (!Array.isArray(input.selected_cards) || input.selected_cards.length < 1 || input.selected_cards.length > 5) {
  throw new Error('selected_cards must contain 1 to 5 Flavor Cards with ingredient names.');
}
const selectedCards = input.selected_cards.map((card, cardIndex) => {
  if (!card || typeof card !== 'object' || Array.isArray(card)) {
    throw new Error(`selected_cards[${cardIndex}] must be an object.`);
  }
  const unknown = Object.keys(card).filter((key) => !['candidate_id', 'title', 'ingredients', 'rating'].includes(key));
  if (unknown.length) throw new Error(`selected_cards[${cardIndex}] rejects fields: ${unknown.join(', ')}.`);
  const ingredients = Array.isArray(card.ingredients)
    ? [...new Set(card.ingredients.map((item) => clean(item, 120)).filter(Boolean))]
    : [];
  if (ingredients.length < 2 || ingredients.length > 20) {
    throw new Error(`selected_cards[${cardIndex}].ingredients must contain 2 to 20 names.`);
  }
  const rating = clean(card.rating || 'like', 20).toLowerCase();
  if (!['like', 'neutral'].includes(rating)) {
    throw new Error(`selected_cards[${cardIndex}].rating must be like or neutral.`);
  }
  return {
    candidate_id: clean(card.candidate_id || `card-${cardIndex + 1}`, 128),
    title: clean(card.title, 160),
    ingredients,
    rating,
  };
});

const selectedIds = Array.isArray(input.selected_candidate_ids)
  ? input.selected_candidate_ids.map((item) => clean(item, 128)).filter(Boolean)
  : selectedCards.map((card) => card.candidate_id);
const selectedCardIds = new Set(selectedCards.map((card) => card.candidate_id));
if (selectedIds.some((id) => !selectedCardIds.has(id))) {
  throw new Error('selected_candidate_ids must match selected_cards.');
}

const allowedNutrients = new Set([
  'energy_kcal',
  'protein_g',
  'sodium_mg',
  'potassium_mg',
  'carbohydrate_g',
  'fiber_g',
  'total_fat_g',
  'saturated_fat_g',
]);
const nutritionTargets = input.nutrition_targets || {};
if (!nutritionTargets || typeof nutritionTargets !== 'object' || Array.isArray(nutritionTargets)) {
  throw new Error('nutrition_targets must be an object.');
}
for (const [nutrient, range] of Object.entries(nutritionTargets)) {
  if (!allowedNutrients.has(nutrient)) throw new Error(`Unsupported nutrition target: ${nutrient}.`);
  if (!range || typeof range !== 'object' || Array.isArray(range)) {
    throw new Error(`nutrition_targets.${nutrient} must contain min and/or max.`);
  }
  const unknown = Object.keys(range).filter((key) => !['min', 'max'].includes(key));
  if (unknown.length) throw new Error(`nutrition_targets.${nutrient} rejects fields: ${unknown.join(', ')}.`);
  const min = range.min === undefined ? null : Number(range.min);
  const max = range.max === undefined ? null : Number(range.max);
  if ((min !== null && (!Number.isFinite(min) || min < 0)) || (max !== null && (!Number.isFinite(max) || max < 0))) {
    throw new Error(`nutrition_targets.${nutrient} must use non-negative finite numbers.`);
  }
  if (min === null && max === null) throw new Error(`nutrition_targets.${nutrient} requires min or max.`);
  if (min !== null && max !== null && min > max) throw new Error(`nutrition_targets.${nutrient} min cannot exceed max.`);
}

const settingsInput = input.recipe_settings || {};
if (!settingsInput || typeof settingsInput !== 'object' || Array.isArray(settingsInput)) {
  throw new Error('recipe_settings must be an object.');
}
const settingsUnknown = Object.keys(settingsInput).filter(
  (key) => !['servings', 'meal_type', 'language', 'max_prep_minutes'].includes(key),
);
if (settingsUnknown.length) throw new Error(`recipe_settings rejects fields: ${settingsUnknown.join(', ')}.`);
const servings = Number(settingsInput.servings ?? 2);
if (!Number.isFinite(servings) || servings < 1 || servings > 12) {
  throw new Error('recipe_settings.servings must be between 1 and 12.');
}
const maxPrepMinutes = Number(settingsInput.max_prep_minutes ?? 45);
if (!Number.isFinite(maxPrepMinutes) || maxPrepMinutes < 5 || maxPrepMinutes > 240) {
  throw new Error('recipe_settings.max_prep_minutes must be between 5 and 240.');
}

const hardAvoid = Array.isArray(input.hard_avoid_ingredients)
  ? [...new Set(input.hard_avoid_ingredients.map((item) => clean(item, 120).toLowerCase()).filter(Boolean))].slice(0, 50)
  : [];

const normalizeScreeningMeasure = (value, kind, field) => {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${field} must be an object.`);
  const unknown = Object.keys(value).filter((key) => !['value', 'unit'].includes(key));
  if (unknown.length) throw new Error(`${field} rejects fields: ${unknown.join(', ')}.`);
  const number = Number(value.value);
  const unit = clean(value.unit, 8).toLowerCase();
  const allowedUnits = kind === 'height' ? ['cm', 'in'] : ['kg', 'lb'];
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${field}.value must be a positive finite number.`);
  if (!allowedUnits.includes(unit)) throw new Error(`${field}.unit is invalid.`);
  const metric = kind === 'height'
    ? (unit === 'cm' ? number : number * 2.54)
    : (unit === 'kg' ? number : number * 0.45359237);
  const [minimum, maximum] = kind === 'height' ? [80, 250] : [20, 450];
  if (metric < minimum || metric > maximum) throw new Error(`${field} is outside the supported adult screening range.`);
  return { value: number, unit };
};

let malnutritionScreeningInputs = null;
if (input.malnutrition_screening_inputs !== undefined && input.malnutrition_screening_inputs !== null) {
  const screening = input.malnutrition_screening_inputs;
  if (!screening || typeof screening !== 'object' || Array.isArray(screening)) {
    throw new Error('malnutrition_screening_inputs must be an object.');
  }
  const allowedScreening = [
    'height', 'current_weight', 'previous_weight_3_6_months', 'weight_loss_intent',
    'acute_no_intake_over_5_days',
  ];
  const unknown = Object.keys(screening).filter((key) => !allowedScreening.includes(key));
  if (unknown.length) throw new Error(`malnutrition_screening_inputs rejects fields: ${unknown.join(', ')}.`);
  const weightLossIntent = clean(screening.weight_loss_intent || 'not_sure', 20).toLowerCase();
  const acuteIntake = clean(screening.acute_no_intake_over_5_days || 'not_sure', 20).toLowerCase();
  if (!['unplanned', 'planned', 'none', 'not_sure'].includes(weightLossIntent)) {
    throw new Error('malnutrition_screening_inputs.weight_loss_intent is invalid.');
  }
  for (const [field, value] of Object.entries({ acute_no_intake_over_5_days: acuteIntake })) {
    if (!['yes', 'no', 'not_sure'].includes(value)) throw new Error(`malnutrition_screening_inputs.${field} is invalid.`);
  }
  malnutritionScreeningInputs = {
    height: normalizeScreeningMeasure(screening.height, 'height', 'malnutrition_screening_inputs.height'),
    current_weight: normalizeScreeningMeasure(screening.current_weight, 'weight', 'malnutrition_screening_inputs.current_weight'),
    previous_weight_3_6_months: normalizeScreeningMeasure(screening.previous_weight_3_6_months, 'weight', 'malnutrition_screening_inputs.previous_weight_3_6_months'),
    weight_loss_intent: weightLossIntent,
    acute_no_intake_over_5_days: acuteIntake,
  };
}

const fluidInput = input.fluid_status || {};
if (!fluidInput || typeof fluidInput !== 'object' || Array.isArray(fluidInput)) {
  throw new Error('fluid_status must be an object.');
}
const unknownFluid = Object.keys(fluidInput).filter((key) => !['ascites', 'edema'].includes(key));
if (unknownFluid.length) throw new Error(`fluid_status rejects fields: ${unknownFluid.join(', ')}.`);
const fluidStatus = {
  ascites: clean(fluidInput.ascites || 'not_sure', 20).toLowerCase(),
  edema: clean(fluidInput.edema || 'not_sure', 20).toLowerCase(),
};
for (const [field, value] of Object.entries(fluidStatus)) {
  if (!['yes', 'no', 'not_sure'].includes(value)) throw new Error(`fluid_status.${field} is invalid.`);
}

return [{
  json: {
    status: 'ok',
    research_id: researchId,
    selected_candidate_ids: selectedCards.map((card) => card.candidate_id),
    selected_cards: selectedCards,
    nutrition_targets: nutritionTargets,
    recipe_settings: {
      servings,
      meal_type: clean(settingsInput.meal_type || 'main meal', 80),
      language: clean(settingsInput.language || 'English', 40),
      max_prep_minutes: maxPrepMinutes,
    },
    hard_avoid_ingredients: hardAvoid,
    malnutrition_screening_inputs: malnutritionScreeningInputs,
    fluid_status: fluidStatus,
    privacy: {
      deidentified_only: true,
      free_text_accepted: false,
      phi_fields_accepted: false,
    },
    timestamp: new Date().toISOString(),
  },
}];
