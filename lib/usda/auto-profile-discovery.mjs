import { extractNutrientsPer100g } from './nutrition-calculator.mjs';

const CORE_NUTRIENTS = ['energy_kcal', 'protein_g', 'sodium_mg', 'potassium_mg'];
const BLOCKED_TERMS = [
  'with salt', 'added salt', 'salted', 'sweetened', 'canned', 'frozen',
  'restaurant', 'fast food', 'babyfood', 'imitation', 'substitute',
  'ready-to-eat', 'ready to eat', 'prepared with', 'added solution',
];
const IDENTITY_DILUTION_TERMS = [
  'mayonnaise', 'salad dressing', 'made with', 'yogurt', 'sauce',
  'flour', 'snack', 'chips', 'beverage', 'ale', 'grass', 'skin',
  'bread', 'pancake', 'salad', 'cookie',
];
const AUTO_REFERENCE_RULE_VERSION = '5.0.0';
const ALLOWED_CATEGORY_PREFIXES = new Set(['spice', 'oil', 'pepper']);

function clean(value) {
  return String(value || '').trim();
}

function singular(token) {
  if (token.endsWith('ies') && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith('oes') && token.length > 4) return token.slice(0, -2);
  if (token.endsWith('es') && token.length > 4) return token.slice(0, -1);
  if (token.endsWith('s') && !token.endsWith('ss') && token.length > 3) return token.slice(0, -1);
  return token;
}

function tokens(value) {
  return clean(value).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(singular);
}

function likelyBranded(food) {
  if (food?.brandOwner || food?.brandName || food?.gtinUpc) return true;
  const first = clean(food?.description).split(',')[0];
  if (first.length >= 4 && /[A-Z]/.test(first) && first === first.toUpperCase()) return true;
  const words = first.split(/\s+/).filter(Boolean);
  const leadingUppercaseWords = words.findIndex((word) => word !== word.toUpperCase());
  if ((leadingUppercaseWords === -1 ? words.length : leadingUppercaseWords) >= 2) return true;
  return /\b[A-Z][A-Z0-9&'-]{1,}\s+[A-Z][A-Z0-9&'-]{1,}\b/.test(clean(food?.description));
}

function inferReferenceState(description) {
  const text = clean(description).toLowerCase();
  const states = [];
  if (/\braw\b/.test(text)) states.push('raw');
  if (/\bcooked\b/.test(text)) states.push('cooked');
  for (const method of ['roasted', 'boiled', 'baked', 'steamed', 'fried', 'grilled']) {
    if (text.includes(method)) states.push(method);
  }
  if (/\bdry\b|\bdried\b/.test(text)) states.push('dry');
  if (/\bjuice\b/.test(text)) states.push('juice');
  if (/\boil\b/.test(text)) states.push('oil');
  if (/\bground\b|\bpowder\b/.test(text)) states.push('ground');
  if (/\bfresh\b/.test(text)) states.push('fresh');
  return [...new Set(states)].join(', ') || 'as listed by USDA';
}

export function evaluateAutoReferenceProfile(ingredient, food) {
  const description = clean(food?.description);
  const ingredientTokens = [...new Set(tokens(ingredient))];
  const descriptionTokens = new Set(tokens(description));
  const missingTokens = ingredientTokens.filter((token) => !descriptionTokens.has(token));
  const firstSegmentTokens = new Set(tokens(description.split(',')[0]));
  const ingredientIsPrimary = ingredientTokens.every((token) => firstSegmentTokens.has(token))
    || [...firstSegmentTokens].some((token) => ALLOWED_CATEGORY_PREFIXES.has(token));
  const blockedTerms = BLOCKED_TERMS.filter((term) => description.toLowerCase().includes(term));
  const identityDilutionTerms = IDENTITY_DILUTION_TERMS.filter((term) => {
    if (!description.toLowerCase().includes(term) || clean(ingredient).toLowerCase().includes(term)) {
      return false;
    }
    if (term === 'salad'
        && clean(ingredient).toLowerCase() === 'olive oil'
        && /^oil,\s*olive\b/i.test(description)) {
      return false;
    }
    return true;
  });
  const extracted = extractNutrientsPer100g(food);
  const missingCore = CORE_NUTRIENTS.filter((key) => !(key in extracted.nutrients));
  const dataType = food?.dataType || null;
  const branded = likelyBranded(food);
  const rejectionReasons = [];
  if (!description || !Number.isSafeInteger(Number(food?.fdcId))) rejectionReasons.push('invalid_identity');
  if (missingTokens.length) rejectionReasons.push(`canonical_tokens_missing:${missingTokens.join(',')}`);
  if (!ingredientIsPrimary) rejectionReasons.push('canonical_not_primary_identity');
  if (!['Foundation', 'SR Legacy'].includes(dataType)) rejectionReasons.push(`unsupported_data_type:${dataType}`);
  if (branded) rejectionReasons.push('branded_or_product_specific');
  if (blockedTerms.length) rejectionReasons.push(...blockedTerms.map((term) => `blocked_term:${term}`));
  if (identityDilutionTerms.length) {
    rejectionReasons.push(...identityDilutionTerms.map((term) => `identity_dilution:${term}`));
  }
  if (clean(ingredient).toLowerCase() === 'olive oil'
      && /\bcorn\b|\bpeanut\b|\bblend\b/.test(description.toLowerCase())) {
    rejectionReasons.push('identity_dilution:mixed_oils');
  }
  if (missingCore.length) rejectionReasons.push(`missing_core_nutrients:${missingCore.join(',')}`);

  let score = 0;
  if (!missingTokens.length) score += 35;
  if (!missingCore.length) score += 20;
  if (dataType === 'Foundation') score += 15;
  if (dataType === 'SR Legacy') score += 10;
  if (!branded) score += 10;
  const state = inferReferenceState(description);
  if (state !== 'as listed by USDA') score += 5;
  if (description.toLowerCase().includes(clean(ingredient).toLowerCase())) score += 5;
  if (score < 75) rejectionReasons.push('auto_reference_score_below_75');

  return {
    accepted: rejectionReasons.length === 0,
    score,
    rejection_reasons: rejectionReasons,
    profile: {
      canonical_name: clean(ingredient).toLowerCase(),
      preparation_state: state,
      fdc_id: Number(food?.fdcId) || null,
      fdc_description: description,
      data_type: dataType,
      review_status: 'auto_reference_profile',
      usage_scope: 'flavor_card_reference_only',
      clinical_approval: false,
      reference_basis: 'USDA nutrient values per 100 g',
      nutrient_profile_per_100g: extracted.nutrients,
      nutrient_metadata: extracted.metadata,
      discovery_score: score,
      discovery_rule_version: AUTO_REFERENCE_RULE_VERSION,
    },
  };
}

export {
  AUTO_REFERENCE_RULE_VERSION,
  BLOCKED_TERMS as AUTO_REFERENCE_BLOCKED_TERMS,
};
