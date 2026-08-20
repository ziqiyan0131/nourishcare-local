import { createHash, randomUUID } from 'node:crypto';
import {
  normalizeFluidStatus,
  normalizeMalnutritionScreeningInputs,
} from './malnutrition-screening.mjs';

export const DEFAULT_HARD_AVOID = Object.freeze([
  'salt',
  'soy sauce',
  'fish sauce',
  'oyster sauce',
  'miso',
  'bouillon',
  'broth concentrate',
  'processed meat',
  'salt substitute',
  'potassium chloride',
  'raw shellfish',
  'alcohol',
]);

const ALLOWED_NUTRIENTS = new Set([
  'energy_kcal',
  'protein_g',
  'sodium_mg',
  'potassium_mg',
  'carbohydrate_g',
  'fiber_g',
  'total_fat_g',
  'saturated_fat_g',
]);

export function cleanPortalText(value, maxLength = 500) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

export function assertSyntheticResearchId(value) {
  const researchId = cleanPortalText(value, 128);
  if (
    !researchId ||
    !/^(?:SYNTHETIC|PORTAL-(?:PREVIEW|LOCAL-TEST))[-_:][A-Za-z0-9._:-]+$/.test(researchId)
  ) {
    throw new Error(
      'research_id must be a synthetic, deidentified token beginning with SYNTHETIC-, PORTAL-PREVIEW-, or PORTAL-LOCAL-TEST-.',
    );
  }
  return researchId;
}

export function detectPotentialPhi(value) {
  const strings = [];
  const visit = (item) => {
    if (typeof item === 'string') strings.push(item);
    else if (Array.isArray(item)) item.forEach(visit);
    else if (item && typeof item === 'object') Object.values(item).forEach(visit);
  };
  visit(value);
  const patterns = [
    { label: 'email address', pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i },
    { label: 'phone number', pattern: /(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/ },
    { label: 'medical record number', pattern: /\b(?:MRN|medical record(?: number)?)[\s:#-]*[A-Z0-9-]{4,}\b/i },
    { label: 'date of birth', pattern: /\b(?:DOB|date of birth|born on)\b/i },
    { label: 'street address', pattern: /\b\d{1,6}\s+[A-Za-z0-9.' -]+\s(?:street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr)\b/i },
  ];
  for (const text of strings) {
    for (const candidate of patterns) {
      if (candidate.pattern.test(text)) return candidate.label;
    }
  }
  return null;
}

function uniqueStrings(value, limit = 50, maxLength = 120) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => cleanPortalText(item, maxLength).toLowerCase()).filter(Boolean))]
    .slice(0, limit);
}

function normalizeNutritionTargets(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('nutrition_targets must be an object.');
  }
  const result = {};
  for (const [nutrient, range] of Object.entries(value)) {
    if (!ALLOWED_NUTRIENTS.has(nutrient)) throw new Error(`Unsupported nutrition target: ${nutrient}.`);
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
    result[nutrient] = {
      ...(min !== null ? { min } : {}),
      ...(max !== null ? { max } : {}),
    };
  }
  return result;
}

export function buildPreferenceRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Preference request must be an object.');
  const allowed = new Set([
    'research_id',
    'selected_cards',
    'recipe_settings',
    'hard_avoid_ingredients',
    'malnutrition_screening_inputs',
    'fluid_status',
  ]);
  const unknown = Object.keys(input).filter((key) => !allowed.has(key));
  if (unknown.length) throw new Error(`Preference request rejects fields: ${unknown.join(', ')}.`);

  const researchId = assertSyntheticResearchId(input.research_id);
  const phiFinding = detectPotentialPhi(input);
  if (phiFinding) throw new Error(`Potential PHI detected (${phiFinding}). Use synthetic, deidentified data only.`);
  if (!Array.isArray(input.selected_cards) || input.selected_cards.length < 1 || input.selected_cards.length > 5) {
    throw new Error('Select 1 to 5 Flavor Cards.');
  }
  const selectedCards = input.selected_cards.map((card, index) => {
    if (!card || typeof card !== 'object' || Array.isArray(card)) throw new Error(`selected_cards[${index}] must be an object.`);
    const cardUnknown = Object.keys(card).filter((key) => !['candidate_id', 'title', 'ingredients', 'rating'].includes(key));
    if (cardUnknown.length) throw new Error(`selected_cards[${index}] rejects fields: ${cardUnknown.join(', ')}.`);
    const candidateId = cleanPortalText(card.candidate_id || `card-${index + 1}`, 128);
    const title = cleanPortalText(card.title, 160);
    const ingredients = [...new Set(
      (Array.isArray(card.ingredients) ? card.ingredients : [])
        .map((item) => cleanPortalText(item, 120))
        .filter(Boolean),
    )];
    if (ingredients.length < 2 || ingredients.length > 20) {
      throw new Error(`selected_cards[${index}] must contain 2 to 20 ingredients.`);
    }
    const rating = cleanPortalText(card.rating || 'like', 20).toLowerCase();
    if (!['like', 'neutral'].includes(rating)) throw new Error(`selected_cards[${index}] rating must be like or neutral.`);
    return { candidate_id: candidateId, title, ingredients, rating };
  });

  const settings = input.recipe_settings && typeof input.recipe_settings === 'object' && !Array.isArray(input.recipe_settings)
    ? input.recipe_settings
    : {};
  const settingsUnknown = Object.keys(settings).filter(
    (key) => !['servings', 'meal_type', 'language', 'max_prep_minutes'].includes(key),
  );
  if (settingsUnknown.length) throw new Error(`recipe_settings rejects fields: ${settingsUnknown.join(', ')}.`);
  const servings = Number(settings.servings ?? 2);
  const maxPrepMinutes = Number(settings.max_prep_minutes ?? 45);
  if (!Number.isFinite(servings) || servings < 1 || servings > 12) throw new Error('servings must be between 1 and 12.');
  if (!Number.isFinite(maxPrepMinutes) || maxPrepMinutes < 5 || maxPrepMinutes > 240) {
    throw new Error('max_prep_minutes must be between 5 and 240.');
  }

  const hardAvoid = [...new Set([
    ...DEFAULT_HARD_AVOID,
    ...uniqueStrings(input.hard_avoid_ingredients),
  ])].slice(0, 50);
  return {
    research_id: researchId,
    selected_candidate_ids: selectedCards.map((card) => card.candidate_id),
    selected_cards: selectedCards,
    nutrition_targets: normalizeNutritionTargets({}),
    recipe_settings: {
      servings,
      meal_type: cleanPortalText(settings.meal_type || 'main meal', 80),
      language: cleanPortalText(settings.language || 'English', 40),
      max_prep_minutes: maxPrepMinutes,
    },
    hard_avoid_ingredients: hardAvoid,
    malnutrition_screening_inputs: normalizeMalnutritionScreeningInputs(
      input.malnutrition_screening_inputs,
    ),
    fluid_status: normalizeFluidStatus(input.fluid_status),
  };
}

export function preferenceFingerprint(request) {
  const stable = JSON.stringify({
    research_id: request.research_id,
    selected_cards: request.selected_cards,
    nutrition_targets: request.nutrition_targets,
    recipe_settings: request.recipe_settings,
    hard_avoid_ingredients: request.hard_avoid_ingredients,
    malnutrition_screening_inputs: request.malnutrition_screening_inputs,
    fluid_status: request.fluid_status,
  });
  return createHash('sha256').update(stable).digest('hex');
}

export function compareReviewQueueRows(a, b) {
  const readyA = a?.review?.bucket === 'ready';
  const readyB = b?.review?.bucket === 'ready';
  if (readyA && readyB) {
    const priorityRank = { high: 0, attention: 1, routine: 2 };
    const rankA = priorityRank[a?.review?.malnutrition_screening?.review_priority] ?? 2;
    const rankB = priorityRank[b?.review?.malnutrition_screening?.review_priority] ?? 2;
    if (rankA !== rankB) return rankA - rankB;
  }
  return Number(b?.mtimeMs || 0) - Number(a?.mtimeMs || 0);
}

export function deriveReviewLifecycle(review) {
  if (review?.latest_publication) return 'published';
  const decision = review?.latest_decision?.decision;
  if (decision === 'accept_draft_for_clinical_review') return 'accepted_for_release';
  if (decision === 'request_changes') return 'changes_requested';
  if (decision === 'reject_draft') return 'rejected';
  if (
    review?.status === 'validated_for_dietitian_review' &&
    Number(review?.summary?.passing_recipes || 0) > 0
  ) return 'ready_for_review';
  return 'generation_failed';
}

export function lifecycleBucket(lifecycle) {
  if (lifecycle === 'generation_failed') return 'archive';
  if (['published', 'rejected'].includes(lifecycle)) return 'completed';
  return 'ready';
}

export function buildPublicationRecord(review, input, options = {}) {
  if (!review || typeof review !== 'object') throw new Error('Review is required.');
  const recipeId = cleanPortalText(input?.recipe_id, 100);
  const releaseNote = cleanPortalText(input?.release_note, 1000);
  if (input?.reviewer_attestation !== true) throw new Error('Reviewer attestation is required.');
  if (!releaseNote) throw new Error('A patient-facing release note is required.');
  if (review.status !== 'validated_for_dietitian_review') throw new Error('Only validated reviews can be released.');
  if (
    review.latest_decision?.decision !== 'accept_draft_for_clinical_review' ||
    review.latest_decision?.recipe_id !== recipeId
  ) {
    throw new Error('This recipe must first be accepted for release review.');
  }
  const selected = review.recipes?.find((item) => item.recipe?.recipe_id === recipeId);
  if (!selected || selected.passes !== true || selected.hard_fails?.length) {
    throw new Error('Only a recipe that passes deterministic QC can be released.');
  }
  const publishedAt = options.publishedAt || new Date().toISOString();
  const publicationId = options.publicationId || randomUUID();
  return {
    publication_id: publicationId,
    review_id: review.review_id,
    recipe_id: recipeId,
    research_id: review.research_id,
    published_at: publishedAt,
    version: 1,
    patient_visible: true,
    clinical_approval: true,
    approval_basis: 'local_reviewer_attestation_prototype',
    release_note: releaseNote,
    recipe: selected.recipe,
    nutrition: selected.nutrition,
    target_checks: selected.target_checks,
  };
}

export function patientPublicationView(record) {
  if (!record || record.patient_visible !== true || record.clinical_approval !== true) return null;
  return {
    publication_id: cleanPortalText(record.publication_id, 160),
    research_id: cleanPortalText(record.research_id, 128),
    recipe_id: cleanPortalText(record.recipe_id, 100),
    published_at: cleanPortalText(record.published_at, 80),
    version: Number(record.version || 1),
    patient_visible: true,
    release_note: cleanPortalText(record.release_note, 1000),
    recipe: {
      title: cleanPortalText(record.recipe?.title, 180),
      meal_type: cleanPortalText(record.recipe?.meal_type, 80),
      servings: Number(record.recipe?.servings || 0),
      ingredients: Array.isArray(record.recipe?.ingredients)
        ? record.recipe.ingredients.slice(0, 30).map((ingredient) => ({
          display_name: cleanPortalText(ingredient.display_name || ingredient.canonical_name, 160),
          preparation_state: cleanPortalText(ingredient.preparation_state, 160),
          grams: Number.isFinite(ingredient.grams) ? ingredient.grams : null,
          household_measure: ingredient.household_measure?.source === 'USDA_FDC_portion'
            && Number.isFinite(ingredient.household_measure?.quantity)
            ? {
                quantity: ingredient.household_measure.quantity,
                unit: cleanPortalText(ingredient.household_measure.unit, 20),
                label: cleanPortalText(ingredient.household_measure.label, 80),
                approximate: true,
              }
            : null,
        }))
        : [],
      steps: Array.isArray(record.recipe?.steps)
        ? record.recipe.steps.slice(0, 30).map((step) => cleanPortalText(step, 600)).filter(Boolean)
        : [],
    },
    nutrition_per_serving: record.nutrition?.per_serving || {},
  };
}
