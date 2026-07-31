const source = $input.first().json;
const feedback = source.recipe_evaluation?.revision_feedback || [];
const revisionInstruction = `Revise the previous JSON recipe plan once.

Fix every validation issue. Keep exactly three recipes and use only matching canonical_name, preparation_state, and fdc_id combinations from the allowed USDA profiles. Adjust gram quantities when a per-serving nutrition target failed. Do not introduce any new ingredient or FDC ID. Return only JSON matching the same schema.`;
return [{
  json: {
    ...source,
    openai_revision_request: {
      ...source.openai_request,
      instructions: `${source.openai_request.instructions}\n\n${revisionInstruction}`,
      input: JSON.stringify({
        previous_plan: source.initial_model_output,
        validation_feedback: feedback,
        original_context: JSON.parse(source.openai_request.input),
      }),
      metadata: { workflow: 'nourishcare_recipe_shadow_revision' },
    },
  },
}];
