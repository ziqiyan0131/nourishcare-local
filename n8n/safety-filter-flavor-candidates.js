const c = $json.nutrition_contract || {};
const avoid = [
  ...(c.hard_avoid_ingredients || []),
  ...($json.epicure_seed_plan?.avoid_terms || []),
  ...($json.patient_profile?.avoided_foods || []),
  ...($json.patient_profile?.allergies || []),
].map((item) => String(item || '').trim().toLowerCase()).filter(Boolean);

const highSodiumTerms = [
  'salt',
  'sea salt',
  'kosher salt',
  'soy sauce',
  'light soy sauce',
  'dark soy sauce',
  'oyster sauce',
  'msg',
];

const alcoholTerms = [
  'alcohol',
  'wine',
  'white wine',
  'red wine',
  'rice wine',
  'shaoxing wine',
  'beer',
  'mirin',
  'sake',
  'liquor',
];

const raw = $json.epicure_candidates_raw || $json.epicure_candidates || [];
const accepted = [];
const rejected = [];

function hasAnyTerm(ingredients, terms) {
  return terms.filter((term) =>
    ingredients.some((ingredient) => ingredient.includes(term))
  );
}

for (const cand of raw) {
  const ingredients = (cand.ingredients || [])
    .map((item) => String(item || '').trim().toLowerCase())
    .filter(Boolean);

  const hardAvoidHits = hasAnyTerm(ingredients, avoid);
  const sodiumHits = hasAnyTerm(ingredients, highSodiumTerms);
  const alcoholHits = hasAnyTerm(ingredients, alcoholTerms);

  const clinicalStatus = cand.clinical_status || {};
  const reasons = [
    ...hardAvoidHits.map((term) => `hard_avoid:${term}`),
    ...sodiumHits.map((term) => `high_sodium:${term}`),
    ...alcoholHits.map((term) => `alcohol:${term}`),
  ];

  if (clinicalStatus.hard_avoid_match) reasons.push('clinical_status:hard_avoid_match');
  if (clinicalStatus.sodium_risk === 'high' || cand.sodium_risk === 'high') reasons.push('clinical_status:high_sodium_risk');
  if (clinicalStatus.alcohol_risk === 'high' || cand.alcohol_risk === 'high') reasons.push('clinical_status:alcohol_risk');

  const uniqueReasons = [...new Set(reasons)];

  if (uniqueReasons.length > 0) {
    rejected.push({
      ...cand,
      rejection_reasons: uniqueReasons,
    });
  } else {
    accepted.push({
      ...cand,
      status: 'patient_selectable_flavor_card',
    });
  }
}

return [{
  json: {
    ...$json,
    flavor_cards_for_patient: accepted,
    rejected_flavor_candidates: rejected,
    safety_filter_summary: {
      accepted: accepted.length,
      rejected: rejected.length,
      blocked_terms: [...new Set([...avoid, ...highSodiumTerms, ...alcoholTerms])],
    },
  },
}];
