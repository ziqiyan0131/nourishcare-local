const evaluation = $json.recipe_evaluation || {};
const validated = evaluation.status === 'validated_for_dietitian_review';
const packet = {
  research_id: $json.research_id,
  packet_type: 'dietitian_review_required',
  status: validated ? 'ready_for_dietitian_review' : 'requires_manual_review',
  clinical_approval: false,
  patient_visible: false,
  affects_patient_response: false,
  generation_attempts: Number($json.generation_attempt || 1),
  automatic_revision_attempted: Number($json.generation_attempt || 1) > 1,
  model: ($json.openai_revision || $json.openai_initial || {}).model || null,
  generation_issue: ($json.openai_revision || $json.openai_initial || {}).api_error || null,
  malnutrition_screening: $json.recipe_evaluation_meta?.malnutrition_screening || {
    status: 'not_available',
    risk: null,
    review_priority: 'routine',
    patient_visible: false,
  },
  validation: {
    status: evaluation.status || 'unavailable',
    summary: evaluation.summary || {},
    global_issues: evaluation.global_issues || [],
    revision_feedback: evaluation.revision_feedback || [],
  },
  recipe_drafts: (evaluation.recipes || []).map((item) => ({
    recipe: item.recipe,
    nutrition: item.nutrition,
    target_checks: item.target_checks,
    hard_fails: item.hard_fails,
    soft_flags: item.soft_flags,
    passes: item.passes,
  })),
  dietitian_requested_actions: [
    'approve',
    'approve_with_modifications',
    'reject',
    'specify_reason',
    'provide_final_patient_facing_comment',
  ],
  generated_at: new Date().toISOString(),
};
return [{ json: { ...$json, dietitian_review_packet: packet } }];
