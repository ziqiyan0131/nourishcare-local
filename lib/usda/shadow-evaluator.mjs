import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveApprovedIngredient, resolvePrecisionVerifiedIngredient } from './ingredient-library.mjs';

const ALLOWED_TOP_LEVEL_KEYS = new Set(['research_id', 'source', 'cards']);

function clean(value, maxLength = 160) {
  return String(value || '').trim().slice(0, maxLength);
}

function validateResearchId(value) {
  const id = clean(value, 128);
  if (!id || !/^[A-Za-z0-9._:-]+$/.test(id)) {
    throw new Error('research_id must be a deidentified token using letters, numbers, dot, colon, underscore, or hyphen.');
  }
  return id;
}

function normalizeCards(value) {
  if (!Array.isArray(value)) throw new Error('cards must be an array.');
  if (value.length > 10) throw new Error('cards must contain at most 10 entries.');
  return value.map((card, index) => {
    const rawIngredients = Array.isArray(card?.ingredients) ? card.ingredients : [];
    const ingredients = rawIngredients.map((item, ingredientIndex) => {
      if (typeof item === 'string') {
        return { canonical_name: clean(item, 120), preparation_state: '' };
      }
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error(`cards[${index}].ingredients[${ingredientIndex}] must be a string or descriptor object.`);
      }
      const unknownKeys = Object.keys(item).filter((key) => !['canonical_name', 'preparation_state'].includes(key));
      if (unknownKeys.length) throw new Error(`Ingredient descriptor rejects fields: ${unknownKeys.join(', ')}.`);
      return {
        canonical_name: clean(item.canonical_name, 120),
        preparation_state: clean(item.preparation_state, 120),
      };
    }).filter((item) => item.canonical_name);
    const uniqueIngredients = [...new Map(ingredients.map((item) => [
      `${item.canonical_name.toLowerCase()}|${item.preparation_state.toLowerCase()}`,
      item,
    ])).values()];
    if (uniqueIngredients.length > 20) throw new Error(`cards[${index}].ingredients must contain at most 20 entries.`);
    return {
      candidate_id: clean(card?.candidate_id || `card-${index + 1}`, 128),
      ingredients: uniqueIngredients,
    };
  });
}

function preciseMatchEvidence(ingredient, preciseCatalog) {
  const matchingName = (preciseCatalog?.items || []).filter(
    (item) => clean(item.canonical_name).toLowerCase() === ingredient.canonical_name.toLowerCase(),
  );
  if (!matchingName.length) return { status: 'not_evaluated', proposed_fdc_id: null, available_states: [] };
  if (!ingredient.preparation_state) {
    return {
      status: 'requires_preparation_state',
      proposed_fdc_id: null,
      available_states: matchingName.map((item) => ({
        preparation_state: item.preparation_state,
        status: item.status,
        proposed_fdc_id: item.status === 'precise_match_proposed' ? item.proposed_fdc_id : null,
      })),
    };
  }
  const exact = matchingName.find(
    (item) => clean(item.preparation_state).toLowerCase() === ingredient.preparation_state.toLowerCase(),
  );
  if (!exact) {
    return {
      status: 'preparation_state_not_evaluated',
      proposed_fdc_id: null,
      available_states: matchingName.map((item) => ({
        preparation_state: item.preparation_state,
        status: item.status,
        proposed_fdc_id: null,
      })),
    };
  }
  return {
    status: exact.status,
    proposed_fdc_id: exact.status === 'precise_match_proposed' ? exact.proposed_fdc_id : null,
    proposed_description: exact.status === 'precise_match_proposed' ? exact.proposed_description : null,
    proposed_data_type: exact.status === 'precise_match_proposed' ? exact.proposed_data_type : null,
    proposed_score: exact.status === 'precise_match_proposed' ? exact.proposed_score : null,
    auto_approved: false,
    available_states: [],
  };
}

function referenceProfiles(ingredient, precisionLibrary) {
  return (precisionLibrary?.items || [])
    .filter((item) => clean(item.canonical_name).toLowerCase() === ingredient.canonical_name.toLowerCase())
    .filter((item) => !ingredient.preparation_state
      || clean(item.preparation_state).toLowerCase() === ingredient.preparation_state.toLowerCase())
    .map((item) => ({
      preparation_state: item.preparation_state,
      fdc_id: Number(item.fdc_id),
      fdc_description: item.fdc_description,
      data_type: item.data_type,
      reference_basis: item.reference_basis || 'USDA nutrient values per 100 g',
      nutrients_per_100g: item.nutrient_profile_per_100g || {},
      nutrient_metadata: item.nutrient_metadata || {},
      portions: Array.isArray(item.portions) ? item.portions : [],
      quantity_selected: false,
      clinical_approval: false,
      verification_score: item.verification?.score ?? null,
    }));
}

export function evaluateShadowMapping(
  body,
  library,
  preciseCatalog = { items: [] },
  precisionLibrary = { items: [] },
) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object body is required.');
  const unknownKeys = Object.keys(body).filter((key) => !ALLOWED_TOP_LEVEL_KEYS.has(key));
  if (unknownKeys.length) {
    throw new Error(`Shadow endpoint rejects unexpected fields: ${unknownKeys.join(', ')}.`);
  }

  const researchId = validateResearchId(body.research_id);
  const cards = normalizeCards(body.cards);
  const uniqueIngredients = [...new Map(cards.flatMap((card) => card.ingredients).map((item) => [
    `${item.canonical_name.toLowerCase()}|${item.preparation_state.toLowerCase()}`,
    item,
  ])).values()];
  const mappings = uniqueIngredients.map((ingredient) => {
    const resolved = resolveApprovedIngredient(library, {
      canonicalName: ingredient.canonical_name,
      preparationState: ingredient.preparation_state,
    });
    const precisionResolved = resolved.status === 'approved_match'
      ? null
      : resolvePrecisionVerifiedIngredient(precisionLibrary, {
          canonicalName: ingredient.canonical_name,
          preparationState: ingredient.preparation_state,
        });
    const precisionMatched = precisionResolved?.status === 'precision_verified_match';
    const profiles = referenceProfiles(ingredient, precisionLibrary);
    return {
      ingredient: ingredient.canonical_name,
      preparation_state: ingredient.preparation_state || null,
      mapping_status: resolved.status === 'approved_match'
        ? 'approved_match'
        : precisionMatched
          ? 'precision_verified_match'
          : resolved.status,
      fdc_id: resolved.status === 'approved_match'
        ? Number(resolved.item.fdc_id)
        : precisionMatched
          ? Number(precisionResolved.item.fdc_id)
          : null,
      internal_ingredient_id: resolved.status === 'approved_match'
        ? resolved.item.internal_ingredient_id || null
        : precisionMatched
          ? precisionResolved.item.internal_ingredient_id || null
        : null,
      reference_profiles: profiles,
      reference_profiles_are_options_not_selection: true,
      reference_profile_scope: 'verified_profiles_only_not_exhaustive',
      precise_match: resolved.status === 'approved_match'
        ? { status: 'already_approved', proposed_fdc_id: Number(resolved.item.fdc_id), auto_approved: false }
        : precisionMatched
          ? {
              status: 'precision_verified',
              proposed_fdc_id: Number(precisionResolved.item.fdc_id),
              proposed_description: precisionResolved.item.fdc_description,
              proposed_data_type: precisionResolved.item.data_type,
              auto_approved: true,
              usage_scope: precisionResolved.item.usage_scope,
              clinical_approval: false,
            }
        : preciseMatchEvidence(ingredient, preciseCatalog),
    };
  });
  const mappingByName = new Map(mappings.map((item) => [
    `${item.ingredient.toLowerCase()}|${String(item.preparation_state || '').toLowerCase()}`,
    item,
  ]));
  const approvedCount = mappings.filter((item) => item.mapping_status === 'approved_match').length;
  const precisionVerifiedCount = mappings.filter(
    (item) => item.mapping_status === 'precision_verified_match',
  ).length;
  const mappingComplete = mappings.length > 0 && approvedCount === mappings.length;
  const shadowUsableComplete = mappings.length > 0
    && approvedCount + precisionVerifiedCount === mappings.length;
  const ingredientsWithProfiles = mappings.filter((item) => item.reference_profiles.length > 0).length;
  const referenceProfilesComplete = mappings.length > 0 && ingredientsWithProfiles === mappings.length;
  const referenceProfileCount = mappings.reduce(
    (total, item) => total + item.reference_profiles.length,
    0,
  );

  return {
    status: mappingComplete
      ? 'mapping_complete_no_quantities'
      : shadowUsableComplete
        ? 'precision_verified_complete_no_quantities'
        : referenceProfilesComplete
          ? 'reference_profiles_complete_no_quantities'
          : ingredientsWithProfiles > 0
            ? 'reference_profiles_partial_no_quantities'
            : 'mapping_incomplete',
    mode: 'shadow_observation_only',
    affects_patient_response: false,
    nutrition_calculated: false,
    nutrition_reference_values_provided: ingredientsWithProfiles > 0,
    reason: mappingComplete
      ? 'All ingredients have approved mappings, but Flavor Cards do not contain gram quantities.'
      : shadowUsableComplete
        ? 'All ingredients have exact precision-verified mappings for shadow use, but gram quantities are absent.'
        : referenceProfilesComplete
          ? 'All ingredients have one or more verified USDA per-100-g reference profiles; GPT must select state and quantity later.'
          : ingredientsWithProfiles > 0
            ? 'Verified USDA per-100-g reference profiles are available for some ingredients; remaining ingredients need precise matching.'
            : 'One or more ingredients do not have an approved or exact precision-verified FDC mapping.',
    research_id: researchId,
    source: clean(body.source || 'n8n_post_safety_filter', 80),
    observed_at: new Date().toISOString(),
    summary: {
      cards: cards.length,
      unique_ingredients: mappings.length,
      approved_mappings: approvedCount,
      precision_verified_mappings: precisionVerifiedCount,
      unresolved_mappings: mappings.length - approvedCount - precisionVerifiedCount,
      mapping_coverage: mappings.length ? approvedCount / mappings.length : 0,
      shadow_usable_coverage: mappings.length
        ? (approvedCount + precisionVerifiedCount) / mappings.length
        : 0,
      ingredients_with_reference_profiles: ingredientsWithProfiles,
      ingredients_without_reference_profiles: mappings.length - ingredientsWithProfiles,
      reference_profile_count: referenceProfileCount,
      reference_profile_coverage: mappings.length ? ingredientsWithProfiles / mappings.length : 0,
      precise_match_proposals: mappings.filter(
        (item) => item.precise_match?.status === 'precise_match_proposed',
      ).length,
      descriptors_requiring_preparation_state: mappings.filter(
        (item) => item.precise_match?.status === 'requires_preparation_state',
      ).length,
    },
    cards: cards.map((card) => ({
      candidate_id: card.candidate_id,
      ingredient_mappings: card.ingredients.map((ingredient) => mappingByName.get(
        `${ingredient.canonical_name.toLowerCase()}|${ingredient.preparation_state.toLowerCase()}`,
      )),
    })),
  };
}

export async function writeShadowSnapshot(logDir, observation) {
  if (!logDir) return null;
  await mkdir(logDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `${timestamp}-${randomUUID()}.json`;
  const path = join(logDir, filename);
  await writeFile(path, `${JSON.stringify(observation, null, 2)}\n`, { flag: 'wx' });
  return path;
}
