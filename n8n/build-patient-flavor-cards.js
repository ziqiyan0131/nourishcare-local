const sourceCards = $json.flavor_cards_for_patient || [];

const clean = (value) => String(value || '').trim();
const lower = (value) => clean(value).toLowerCase();
const unique = (values) => [...new Set(values.map(clean).filter(Boolean))];

const proteinTerms = [
  'tofu',
  'egg',
  'chicken',
  'fish',
  'shrimp',
  'turkey',
  'yogurt',
  'bean',
  'lentil',
];

const backgroundTerms = new Set([
  'oil',
  'olive oil',
  'canola oil',
  'water',
  'black pepper',
  'white pepper',
  'onion',
  'garlic',
]);

function titleCase(value) {
  return clean(value)
    .split(/\s+/)
    .map((word) => word ? word[0].toUpperCase() + word.slice(1).toLowerCase() : '')
    .join(' ');
}

function isProtein(value) {
  const ingredient = lower(value);
  return proteinTerms.some((term) => ingredient === term || ingredient.includes(term));
}

function cardFeatures(card) {
  const ingredients = unique(card.ingredients || []);
  const anchor = ingredients.find(isProtein) || '';
  const structured = unique([
    card.primary_ingredient,
    ...(card.pairing_ingredients || []),
  ]);
  const fallback = ingredients.filter((ingredient) => !isProtein(ingredient));
  const featured = unique([...structured, ...fallback])
    .filter((ingredient) => !backgroundTerms.has(lower(ingredient)))
    .filter((ingredient) => lower(ingredient) !== lower(anchor))
    .slice(0, 2);

  return {
    anchor,
    featured: featured.length ? featured : fallback.slice(0, 2),
  };
}

function flavorProfile(featured) {
  const text = featured.map(lower).join(' ');
  if (/lemon|lime|orange|citrus/.test(text)) return 'a bright, fresh lift';
  if (/ginger|scallion|shallot/.test(text)) return 'a warm, aromatic flavor';
  if (/parsley|cilantro|coriander|basil|oregano|thyme/.test(text)) return 'a fresh, herb-forward flavor';
  if (/cumin|paprika|chili|pepper/.test(text)) return 'a gently spiced flavor';
  if (/tomato/.test(text)) return 'a savory, bright flavor';
  if (/mushroom/.test(text)) return 'a deeper savory flavor';
  return 'a balanced, layered flavor';
}

const titleCounts = new Map();
const cards = sourceCards.slice(0, 5).map((card) => {
  const { anchor, featured } = cardFeatures(card);
  const featureTitle = featured.map(titleCase).join(' & ') || 'Balanced Flavor';
  const baseTitle = anchor
    ? `${featureTitle} ${titleCase(anchor)}`
    : `${featureTitle} Direction`;
  const titleCount = (titleCounts.get(baseTitle) || 0) + 1;
  titleCounts.set(baseTitle, titleCount);
  const displayTitle = titleCount === 1 ? baseTitle : `${baseTitle} ${titleCount}`;
  const featureNames = featured.map(titleCase).join(' and ') || 'These ingredients';
  const anchorName = anchor ? `the ${titleCase(anchor).toLowerCase()}` : 'the main ingredients';

  return {
    candidate_id: card.candidate_id,
    display_title: displayTitle,
    ingredients: card.ingredients,
    why_it_may_taste_good: `${featureNames} bring ${flavorProfile(featured)} to ${anchorName}.`,
    cuisine_fit: card.cuisine_fit,
    question: 'How does this flavor direction sound? like / neutral / dislike',
  };
});

return [{
  json: {
    research_id: $json.research_id,
    message: cards.length
      ? 'Choose the flavor directions that sound good to you. These are not final recipes.'
      : 'No patient-facing flavor cards are ready. Clinical review is needed.',
    flavor_cards: cards,
    rejected_count: ($json.rejected_flavor_candidates || []).length,
  },
}];
