import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertSyntheticResearchId,
  buildPreferenceRequest,
  buildPublicationRecord,
  compareReviewQueueRows,
  detectPotentialPhi,
  deriveReviewLifecycle,
  lifecycleBucket,
  patientPublicationView,
  preferenceFingerprint,
} from '../lib/portal/workflow-state.mjs';

const preferenceInput = {
  research_id: 'SYNTHETIC-P0-001',
  selected_cards: [{
    candidate_id: 'card-1',
    title: 'Warm bowl',
    ingredients: ['chicken breast', 'brown rice', 'broccoli'],
    rating: 'like',
  }],
  recipe_settings: {
    servings: 2,
    meal_type: 'main meal',
    language: 'English',
    max_prep_minutes: 45,
  },
  hard_avoid_ingredients: ['Synthetic allergen'],
  malnutrition_screening_inputs: {
    height: { value: 68, unit: 'in' },
    current_weight: { value: 150, unit: 'lb' },
    previous_weight_3_6_months: { value: 165, unit: 'lb' },
    weight_loss_intent: 'unplanned',
    acute_no_intake_over_5_days: 'no',
  },
  fluid_status: { ascites: 'no', edema: 'no' },
};

function passingReview() {
  return {
    review_id: 'review-1',
    research_id: 'SYNTHETIC-P0-001',
    status: 'validated_for_dietitian_review',
    summary: { passing_recipes: 1 },
    latest_decision: {
      decision: 'accept_draft_for_clinical_review',
      recipe_id: 'recipe-1',
    },
    recipes: [{
      passes: true,
      hard_fails: [],
      recipe: {
        recipe_id: 'recipe-1',
        title: 'Synthetic chicken bowl',
        meal_type: 'main meal',
        servings: 2,
        ingredients: [{
          canonical_name: 'chicken breast',
          display_name: 'Chicken breast',
          preparation_state: 'cooked',
          grams: 120,
          fdc_id: 171077,
          household_measure: {
            quantity: 1,
            unit: 'cup',
            label: '1 cup',
            source: 'USDA_FDC_portion',
            source_fdc_id: 171077,
            relative_error: 0.01,
            approximate: true,
          },
        }],
        steps: ['Cook and serve.'],
        rationale: 'Internal-only rationale.',
      },
      nutrition: {
        per_serving: { energy_kcal: 420, protein_g: 31, sodium_mg: 380 },
      },
      target_checks: [],
    }],
  };
}

test('patient preference becomes a strict n8n recipe request', () => {
  const request = buildPreferenceRequest(preferenceInput);
  assert.deepEqual(request.selected_candidate_ids, ['card-1']);
  assert.equal(request.selected_cards[0].rating, 'like');
  assert.deepEqual(request.nutrition_targets, {});
  assert.ok(request.hard_avoid_ingredients.includes('salt'));
  assert.ok(request.hard_avoid_ingredients.includes('synthetic allergen'));
  assert.equal(request.malnutrition_screening_inputs.height.unit, 'in');
  assert.deepEqual(request.fluid_status, { ascites: 'no', edema: 'no' });
});

test('preference request rejects disliked cards and all patient-supplied target fields', () => {
  assert.throws(
    () => buildPreferenceRequest({
      ...preferenceInput,
      selected_cards: [{ ...preferenceInput.selected_cards[0], rating: 'dislike' }],
    }),
    /like or neutral/,
  );
  assert.throws(
    () => buildPreferenceRequest({
      ...preferenceInput,
      nutrition_targets: { sodium_mg: { max: 500 } },
    }),
    /rejects fields: nutrition_targets/,
  );
});

test('synthetic research IDs and obvious PHI are rejected at the boundary', () => {
  assert.equal(assertSyntheticResearchId('SYNTHETIC-P0-001'), 'SYNTHETIC-P0-001');
  assert.throws(() => assertSyntheticResearchId('1234'), /synthetic, deidentified token/);
  assert.equal(detectPotentialPhi({ note: 'Contact test.person@example.com' }), 'email address');
  assert.equal(detectPotentialPhi({ note: 'No identifiers are present.' }), null);
});

test('preference fingerprint is stable for the same normalized request', () => {
  const first = buildPreferenceRequest(preferenceInput);
  const second = buildPreferenceRequest(JSON.parse(JSON.stringify(preferenceInput)));
  assert.equal(preferenceFingerprint(first), preferenceFingerprint(second));
});

test('review lifecycle separates active, completed, and archived work', () => {
  assert.equal(deriveReviewLifecycle(passingReview()), 'accepted_for_release');
  assert.equal(lifecycleBucket('accepted_for_release'), 'ready');
  assert.equal(lifecycleBucket('published'), 'completed');
  assert.equal(lifecycleBucket('generation_failed'), 'archive');
});

test('high-risk ready reviews sort ahead without changing completed or archive buckets', () => {
  const rows = [
    { review: { bucket: 'ready', malnutrition_screening: { review_priority: 'routine' } }, mtimeMs: 30 },
    { review: { bucket: 'ready', malnutrition_screening: { review_priority: 'high' } }, mtimeMs: 10 },
    { review: { bucket: 'ready', malnutrition_screening: { review_priority: 'attention' } }, mtimeMs: 20 },
  ].sort(compareReviewQueueRows);
  assert.deepEqual(rows.map((row) => row.review.malnutrition_screening.review_priority), [
    'high', 'attention', 'routine',
  ]);
});

test('patient publication requires prior accept and explicit attestation', () => {
  const review = passingReview();
  assert.throws(
    () => buildPublicationRecord(review, {
      recipe_id: 'recipe-1',
      release_note: 'Synthetic release.',
      reviewer_attestation: false,
    }),
    /attestation/,
  );
  const record = buildPublicationRecord(
    review,
    {
      recipe_id: 'recipe-1',
      release_note: 'Synthetic release.',
      reviewer_attestation: true,
    },
    { publicationId: 'publication-1', publishedAt: '2026-07-22T00:00:00.000Z' },
  );
  assert.equal(record.patient_visible, true);
  assert.equal(record.clinical_approval, true);
});

test('patient view strips FDC and internal rationale fields', () => {
  const record = buildPublicationRecord(
    passingReview(),
    {
      recipe_id: 'recipe-1',
      release_note: 'Synthetic release.',
      reviewer_attestation: true,
    },
    { publicationId: 'publication-1', publishedAt: '2026-07-22T00:00:00.000Z' },
  );
  const view = patientPublicationView(record);
  const serialized = JSON.stringify(view);
  assert.equal(view.patient_visible, true);
  assert.doesNotMatch(serialized, /fdc_id/);
  assert.doesNotMatch(serialized, /rationale/);
  assert.doesNotMatch(serialized, /target_checks/);
  assert.doesNotMatch(serialized, /malnutrition_screening/);
  assert.doesNotMatch(serialized, /source_fdc_id/);
  assert.doesNotMatch(serialized, /USDA_FDC_portion/);
  assert.match(serialized, /household_measure/);
});
