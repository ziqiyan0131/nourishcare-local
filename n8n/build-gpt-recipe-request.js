const source = $input.first().json;
const observation = await this.helpers.httpRequest({
  method: 'POST',
  url: 'http://host.docker.internal:3010/v1/shadow/evaluate',
  headers: { 'Content-Type': 'application/json' },
  body: {
    research_id: source.research_id,
    source: 'n8n_recipe_generator_context',
    cards: source.selected_cards.map((card) => ({
      candidate_id: card.candidate_id,
      ingredients: card.ingredients,
    })),
  },
  json: true,
  timeout: 5000,
});

const allowedIngredients = [];
const seen = new Set();
for (const card of observation.cards || []) {
  for (const mapping of card.ingredient_mappings || []) {
    for (const profile of mapping.reference_profiles || []) {
      const key = `${String(mapping.ingredient).toLowerCase()}|${profile.fdc_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      allowedIngredients.push({
        canonical_name: mapping.ingredient,
        preparation_state: profile.preparation_state,
        fdc_id: profile.fdc_id,
        fdc_description: profile.fdc_description,
        nutrients_per_100g: profile.nutrients_per_100g,
      });
    }
  }
}
if (allowedIngredients.length < 2) {
  throw new Error('At least two USDA-backed ingredient profiles are required for recipe generation.');
}

const canonicalNames = [...new Set(allowedIngredients.map((item) => item.canonical_name))];
const preparationStates = [...new Set(allowedIngredients.map((item) => item.preparation_state))];
const fdcIds = [...new Set(allowedIngredients.map((item) => Number(item.fdc_id)))];
const servings = source.recipe_settings.servings;
const recipeSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    plan_version: { type: 'string', enum: ['1.0'] },
    recipes: {
      type: 'array',
      minItems: 3,
      maxItems: 3,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          recipe_id: { type: 'string', minLength: 1, maxLength: 80 },
          title: { type: 'string', minLength: 1, maxLength: 160 },
          meal_type: { type: 'string', minLength: 1, maxLength: 80 },
          servings: { type: 'number', enum: [servings] },
          ingredients: {
            type: 'array',
            minItems: 2,
            maxItems: 20,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                canonical_name: { type: 'string', enum: canonicalNames },
                display_name: { type: 'string', minLength: 1, maxLength: 160 },
                preparation_state: { type: 'string', enum: preparationStates },
                fdc_id: { type: 'integer', enum: fdcIds },
                grams: { type: 'number', minimum: 0.1, maximum: 2000 },
              },
              required: ['canonical_name', 'display_name', 'preparation_state', 'fdc_id', 'grams'],
            },
          },
          steps: {
            type: 'array',
            minItems: 1,
            maxItems: 20,
            items: { type: 'string', minLength: 1, maxLength: 500 },
          },
          rationale: { type: 'string', minLength: 1, maxLength: 600 },
          dietitian_review_notes: {
            type: 'array',
            maxItems: 20,
            items: { type: 'string', maxLength: 400 },
          },
        },
        required: [
          'recipe_id', 'title', 'meal_type', 'servings', 'ingredients', 'steps',
          'rationale', 'dietitian_review_notes',
        ],
      },
    },
  },
  required: ['plan_version', 'recipes'],
};

const developerPrompt = `Role: Generate recipe drafts for internal dietitian review in a liver-nutrition research prototype.

Success criteria:
- Return exactly three distinct recipes.
- Use only the supplied USDA profile options.
- For every ingredient, copy canonical_name, preparation_state, and fdc_id from one matching profile exactly.
- Choose a positive gram quantity for every ingredient and use exactly ${servings} servings.
- Respect every supplied per-serving nutrition target and hard-avoid term.
- Keep preparation within ${source.recipe_settings.max_prep_minutes} minutes when practical.

Constraints:
- These are unapproved drafts, not medical advice.
- Never invent an FDC ID or nutrient value.
- Do not add salt, salty condiments, alcohol, raw shellfish, processed meat, potassium salt substitutes, or any food absent from the profile list.
- Do not calculate or state nutrition totals; local code performs the authoritative calculation.
- Do not include patient identifiers or claims of clinical approval.

Output: Follow the supplied JSON schema exactly. Use ${source.recipe_settings.language} for human-readable text.`;
const modelInput = {
  selected_flavor_cards: source.selected_cards,
  recipe_settings: source.recipe_settings,
  nutrition_targets_per_serving: source.nutrition_targets,
  hard_avoid_ingredients: source.hard_avoid_ingredients,
  allowed_usda_profiles: allowedIngredients,
};

return [{
  json: {
    ...source,
    usda_recipe_context: {
      status: observation.status,
      summary: observation.summary,
      allowed_ingredients: allowedIngredients,
    },
    openai_request: {
      model: 'gpt-5.6-sol',
      reasoning: { effort: 'low' },
      store: false,
      max_output_tokens: 5000,
      instructions: developerPrompt,
      input: JSON.stringify(modelInput),
      text: {
        format: {
          type: 'json_schema',
          name: 'nourishcare_recipe_plan',
          strict: true,
          schema: recipeSchema,
        },
      },
      metadata: { workflow: 'nourishcare_recipe_shadow' },
    },
  },
}];
