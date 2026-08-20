const source = $('Build Recipe Revision Request').first().json;
const response = $input.first().json;
const apiError = response?.error && typeof response.error === 'object' ? response.error : null;
const textParts = Array.isArray(response.output)
  ? response.output.flatMap((item) => Array.isArray(item.content) ? item.content : [])
    .filter((part) => part.type === 'output_text' && typeof part.text === 'string')
    .map((part) => part.text)
  : [];
let modelOutput = null;
let parseError = null;
try {
  modelOutput = textParts.length ? JSON.parse(textParts.join('')) : null;
} catch (error) {
  parseError = String(error?.message || error).slice(0, 300);
}
const evaluation = await this.helpers.httpRequest({
  method: 'POST',
  url: 'http://host.docker.internal:3010/v1/recipe/evaluate',
  headers: { 'Content-Type': 'application/json' },
  body: {
    research_id: source.research_id,
    source: 'n8n_gpt_recipe_revision',
    cards: source.selected_cards.map((card) => ({
      candidate_id: card.candidate_id,
      ingredients: card.ingredients,
    })),
    model_output: modelOutput,
    nutrition_targets: source.nutrition_targets,
    hard_avoid_ingredients: source.hard_avoid_ingredients,
    malnutrition_screening_inputs: source.malnutrition_screening_inputs,
    fluid_status: source.fluid_status,
    generation: {
      attempt: 2,
      model: response.model || source.openai_revision_request.model,
      response_id: response.id || '',
    },
  },
  json: true,
  timeout: 10000,
});
return [{
  json: {
    ...source,
    openai_revision: {
      response_id: response.id || null,
      model: response.model || source.openai_revision_request.model,
      status: response.status || (modelOutput ? 'completed' : 'invalid_or_unavailable'),
      parse_error: parseError,
      usage: response.usage || null,
      api_error: apiError ? {
        code: String(apiError.code || 'openai_api_error').slice(0, 100),
        type: String(apiError.type || 'api_error').slice(0, 100),
        message: String(apiError.message || 'OpenAI request failed.').slice(0, 300),
      } : null,
    },
    revised_model_output: modelOutput,
    recipe_evaluation: evaluation.evaluation,
    recipe_evaluation_meta: {
      evaluated_at: evaluation.evaluated_at,
      generation: evaluation.generation,
      malnutrition_screening: evaluation.malnutrition_screening,
    },
    generation_attempt: 2,
    recipe_revision_route: 'manual_or_complete',
  },
}];
