const source = $input.first().json;
const cards = Array.isArray(source.flavor_cards_for_patient)
  ? source.flavor_cards_for_patient.slice(0, 10)
  : [];
const requestBody = {
  research_id: String(source.research_id || ''),
  source: 'n8n_post_safety_filter_flavor_cards',
  cards: cards.map((card, index) => ({
    candidate_id: String(card.candidate_id || `card-${index + 1}`),
    ingredients: Array.isArray(card.ingredients)
      ? card.ingredients.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 20)
      : [],
  })),
};
const startedAt = Date.now();

try {
  const observation = await this.helpers.httpRequest({
    method: 'POST',
    url: 'http://host.docker.internal:3010/v1/shadow/evaluate',
    headers: { 'Content-Type': 'application/json' },
    body: requestBody,
    json: true,
    timeout: 1500,
  });
  return [{
    json: {
      ...source,
      usda_shadow: {
        ...observation,
        n8n_status: 'observed_non_blocking',
        elapsed_ms: Date.now() - startedAt,
      },
    },
  }];
} catch (error) {
  return [{
    json: {
      ...source,
      usda_shadow: {
        status: 'unavailable_non_blocking',
        mode: 'shadow_observation_only',
        affects_patient_response: false,
        nutrition_calculated: false,
        elapsed_ms: Date.now() - startedAt,
        error_category: 'usda_shadow_transport_error',
        error_message: String(error?.message || error).replace(/api_key=[^&\s]+/gi, 'api_key=<redacted>').slice(0, 300),
      },
    },
  }];
}
