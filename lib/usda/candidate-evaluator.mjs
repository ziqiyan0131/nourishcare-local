import { extractNutrientsPer100g } from './nutrition-calculator.mjs';

const CORE_NUTRIENTS = ['energy_kcal', 'protein_g', 'sodium_mg', 'potassium_mg'];
const CRITICAL_PREPARATION_TERMS = ['raw', 'cooked', 'roasted', 'dry', 'boiled'];

function clean(value) {
  return String(value || '').trim();
}

function lower(value) {
  return clean(value).toLowerCase();
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function containsTerm(text, term) {
  return lower(text).includes(lower(term));
}

function normalizedPortions(food) {
  const portions = Array.isArray(food?.foodPortions) ? food.foodPortions : [];
  const normalized = portions.map((portion) => ({
    amount: Number.isFinite(Number(portion.amount)) ? Number(portion.amount) : null,
    measure_unit: clean(portion.measureUnit?.name || portion.measureUnit?.abbreviation),
    modifier: clean(portion.modifier),
    description: clean(portion.portionDescription),
    gram_weight: Number.isFinite(Number(portion.gramWeight)) ? Number(portion.gramWeight) : null,
  }));

  if (Number.isFinite(Number(food?.servingSize))) {
    normalized.push({
      amount: Number(food.servingSize),
      measure_unit: clean(food.servingSizeUnit),
      modifier: '',
      description: clean(food.householdServingFullText),
      gram_weight: lower(food.servingSizeUnit) === 'g' ? Number(food.servingSize) : null,
    });
  }

  return normalized.filter((portion) =>
    portion.gram_weight !== null || portion.description || portion.measure_unit
  );
}

function likelyBranded(food) {
  if (food?.dataType === 'Branded') return true;
  if (food?.brandOwner || food?.brandName || food?.gtinUpc) return true;
  const firstSegment = clean(food?.description).split(',')[0];
  return firstSegment.length >= 4
    && /[A-Z]/.test(firstSegment)
    && firstSegment === firstSegment.toUpperCase();
}

function specificityFlags(policy) {
  return unique([
    policy.requires_preparation_detail ? 'requires_preparation_detail' : '',
    policy.requires_species_detail ? 'requires_species_detail' : '',
    policy.requires_coagulant_or_product_detail ? 'requires_coagulant_or_product_detail' : '',
  ]);
}

export function evaluateFdcCandidate(policy, food) {
  const description = clean(food?.description);
  const descriptionLower = lower(description);
  const extracted = extractNutrientsPer100g(food);
  const portions = normalizedPortions(food);
  const flags = [];
  const reasons = [];
  const scoreComponents = [];
  let score = 0;

  const addScore = (value, reason) => {
    score += value;
    scoreComponents.push({ value, reason });
  };

  const canonicalTerms = lower(policy?.canonical_name)
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length > 1);
  const missingCanonicalTerms = canonicalTerms.filter((term) => !descriptionLower.includes(term));
  if (missingCanonicalTerms.length === 0) {
    addScore(25, 'canonical_name_match');
  } else {
    addScore(-60, 'canonical_name_mismatch');
    flags.push('canonical_name_mismatch');
    reasons.push(`Missing canonical terms: ${missingCanonicalTerms.join(', ')}`);
  }

  for (const term of CRITICAL_PREPARATION_TERMS) {
    if (!containsTerm(policy?.preparation_state, term)) continue;
    if (descriptionLower.includes(term)) {
      addScore(8, `preparation_match:${term}`);
    } else {
      addScore(-25, `preparation_mismatch:${term}`);
      flags.push(`preparation_mismatch:${term}`);
    }
  }

  const preferredHits = (policy?.preferred_terms || []).filter((term) => containsTerm(description, term));
  if (preferredHits.length) addScore(preferredHits.length * 5, 'preferred_term_matches');

  const excludedHits = (policy?.excluded_terms || []).filter((term) => containsTerm(description, term));
  if (excludedHits.length) {
    addScore(excludedHits.length * -50, 'excluded_term_matches');
    flags.push(...excludedHits.map((term) => `excluded_term:${term}`));
    reasons.push(`Excluded description terms: ${excludedHits.join(', ')}`);
  }

  if (policy?.salt_state === 'without salt' && /with salt/.test(descriptionLower) && !/without salt/.test(descriptionLower)) {
    addScore(-75, 'salt_state_conflict');
    flags.push('salt_state_conflict');
  }

  if (/added solution/.test(descriptionLower)) {
    addScore(-75, 'added_solution');
    flags.push('added_solution');
  }

  if (food?.dataType === 'Foundation') addScore(15, 'foundation_food');
  if (food?.dataType === 'SR Legacy') addScore(8, 'sr_legacy_food');

  const missingCore = CORE_NUTRIENTS.filter((key) => !(key in extracted.nutrients));
  addScore((CORE_NUTRIENTS.length - missingCore.length) * 5, 'core_nutrient_completeness');
  if (missingCore.length) {
    flags.push('missing_core_nutrients');
    reasons.push(`Missing core nutrients: ${missingCore.join(', ')}`);
  }

  if (portions.some((portion) => portion.gram_weight !== null)) {
    addScore(5, 'gram_weight_available');
  } else {
    flags.push('no_portion_gram_weight');
  }

  const loqNutrients = Object.entries(extracted.metadata)
    .filter(([, metadata]) => metadata.loq !== null)
    .map(([key]) => key);
  if (loqNutrients.length) flags.push('loq_present');

  const branded = likelyBranded(food);
  if (branded && policy?.brand_requirement === 'generic_preferred') {
    addScore(-20, 'brand_when_generic_preferred');
    flags.push('brand_review_required');
  }

  const needsSpecificity = specificityFlags(policy);
  flags.push(...needsSpecificity);
  if (policy?.specificity_reason) reasons.push(policy.specificity_reason);

  const hardReject = flags.some((flag) =>
    flag === 'canonical_name_mismatch'
    || flag.startsWith('preparation_mismatch:')
    || flag.startsWith('excluded_term:')
    || flag === 'salt_state_conflict'
    || flag === 'added_solution'
  );

  let reviewRecommendation = 'recommended_for_review';
  if (hardReject) reviewRecommendation = 'reject_by_rule';
  else if (needsSpecificity.length) reviewRecommendation = 'requires_more_specific_ingredient';
  else if (flags.includes('brand_review_required')) reviewRecommendation = 'requires_brand_review';
  else if (missingCore.length) reviewRecommendation = 'requires_nutrient_review';

  return {
    score,
    review_recommendation: reviewRecommendation,
    flags: unique(flags),
    reasons: unique(reasons),
    score_components: scoreComponents,
    nutrient_profile_per_100g: extracted.nutrients,
    nutrient_metadata: extracted.metadata,
    core_nutrient_completeness: {
      present: CORE_NUTRIENTS.length - missingCore.length,
      expected: CORE_NUTRIENTS.length,
      missing: missingCore,
    },
    loq_nutrients: loqNutrients,
    portions,
    identity: {
      fdc_id: food?.fdcId || null,
      description,
      data_type: food?.dataType || null,
      publication_date: food?.publicationDate || null,
      food_category: food?.foodCategory?.description || food?.foodCategory || null,
      brand_owner: food?.brandOwner || null,
      brand_name: food?.brandName || null,
      gtin_upc: food?.gtinUpc || null,
      likely_branded: branded,
    },
  };
}

export { CORE_NUTRIENTS };
