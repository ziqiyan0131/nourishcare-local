import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateMalnutritionScreening,
  normalizeFluidStatus,
  normalizeMalnutritionScreeningInputs,
} from '../lib/portal/malnutrition-screening.mjs';

function screening(overrides = {}) {
  return {
    height: { value: 70, unit: 'in' },
    current_weight: { value: 180, unit: 'lb' },
    previous_weight_3_6_months: { value: 180, unit: 'lb' },
    weight_loss_intent: 'none',
    acute_no_intake_over_5_days: 'no',
    ...overrides,
  };
}

function evaluate(overrides = {}, fluidStatus = { ascites: 'no', edema: 'no' }) {
  return evaluateMalnutritionScreening(screening(overrides), fluidStatus);
}

test('MUST scoring uses official BMI boundary semantics', () => {
  const atTwenty = evaluate({
    height: { value: 200, unit: 'cm' },
    current_weight: { value: 80, unit: 'kg' },
  });
  const atEighteenFive = evaluate({
    height: { value: 200, unit: 'cm' },
    current_weight: { value: 74, unit: 'kg' },
  });
  const belowEighteenFive = evaluate({
    height: { value: 200, unit: 'cm' },
    current_weight: { value: 73.9, unit: 'kg' },
  });
  assert.equal(atTwenty.component_scores.bmi, 1);
  assert.equal(atEighteenFive.component_scores.bmi, 1);
  assert.equal(belowEighteenFive.component_scores.bmi, 2);
});

test('MUST weight-loss and acute disease boundaries are deterministic', () => {
  const fivePercent = evaluate({
    current_weight: { value: 95, unit: 'kg' },
    previous_weight_3_6_months: { value: 100, unit: 'kg' },
    weight_loss_intent: 'unplanned',
  });
  const tenPercent = evaluate({
    current_weight: { value: 90, unit: 'kg' },
    previous_weight_3_6_months: { value: 100, unit: 'kg' },
    weight_loss_intent: 'unplanned',
  });
  const overTenWithAcuteDisease = evaluate({
    current_weight: { value: 89.9, unit: 'kg' },
    previous_weight_3_6_months: { value: 100, unit: 'kg' },
    weight_loss_intent: 'unplanned',
    acute_no_intake_over_5_days: 'yes',
  });
  assert.equal(fivePercent.component_scores.weight_loss, 1);
  assert.equal(tenPercent.component_scores.weight_loss, 1);
  assert.equal(overTenWithAcuteDisease.component_scores.weight_loss, 2);
  assert.equal(overTenWithAcuteDisease.component_scores.acute_disease, 2);
  assert.equal(overTenWithAcuteDisease.risk, 'high');
  assert.equal(overTenWithAcuteDisease.review_priority, 'high');
});

test('planned loss is not scored as unplanned weight loss', () => {
  const result = evaluate({
    current_weight: { value: 70, unit: 'kg' },
    previous_weight_3_6_months: { value: 100, unit: 'kg' },
    weight_loss_intent: 'planned',
  });
  assert.equal(result.component_scores.weight_loss, 0);
});

test('ascites or edema prevents a definitive overall risk without estimating dry weight', () => {
  const result = evaluate({}, { ascites: 'yes', edema: 'no' });
  assert.equal(result.status, 'requires_dietitian_assessment');
  assert.equal(result.total_score, null);
  assert.equal(result.risk, null);
  assert.equal(result.review_priority, 'attention');
  assert.ok(Number.isFinite(result.component_scores.provisional_total));
  assert.ok(result.limitations.includes('ascites_may_confound_weight_and_bmi'));
  assert.equal('estimated_dry_weight_kg' in result.normalized_metrics, false);
});

test('missing or unknown inputs produce an incomplete non-patient-visible result', () => {
  const result = evaluateMalnutritionScreening({
    weight_loss_intent: 'not_sure',
    acute_no_intake_over_5_days: 'not_sure',
  }, { ascites: 'not_sure', edema: 'not_sure' });
  assert.equal(result.status, 'incomplete');
  assert.equal(result.total_score, null);
  assert.equal(result.patient_visible, false);
});

test('screening input validation converts imperial values and rejects unknown fields', () => {
  const result = evaluate();
  assert.ok(Math.abs(result.normalized_metrics.height_cm - 177.8) < 0.001);
  assert.ok(Math.abs(result.normalized_metrics.current_weight_kg - 81.647) < 0.001);
  assert.throws(
    () => normalizeMalnutritionScreeningInputs({ ...screening(), diagnosis: 'not accepted' }),
    /rejects fields: diagnosis/,
  );
  assert.throws(
    () => normalizeMalnutritionScreeningInputs({ ...screening(), ascites: 'yes' }),
    /rejects fields: ascites/,
  );
  assert.throws(
    () => normalizeFluidStatus({ ascites: 'no', edema: 'no', dry_weight: 60 }),
    /rejects fields: dry_weight/,
  );
  assert.throws(
    () => normalizeMalnutritionScreeningInputs({ ...screening(), height: { value: 70, unit: 'feet' } }),
    /unit must be one of/,
  );
});
