import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveHouseholdMeasure } from '../lib/usda/household-measure.mjs';

test('USDA portion derives an exact cup while retaining gram provenance', () => {
  const result = deriveHouseholdMeasure({
    grams: 150,
    fdcId: 900001,
    portions: [{ amount: 1, measure_unit: 'cup', gram_weight: 150 }],
  });
  assert.deepEqual(result, {
    quantity: 1,
    unit: 'cup',
    label: '1 cup',
    source: 'USDA_FDC_portion',
    source_fdc_id: 900001,
    source_portion_description: 'cup',
    relative_error: 0,
    approximate: true,
  });
});

test('volume measures use common eighth fractions within ten percent error', () => {
  const result = deriveHouseholdMeasure({
    grams: 100,
    fdcId: 900002,
    portions: [{ amount: 1, measure_unit: 'cup', gram_weight: 150 }],
  });
  assert.equal(result.label, '⅝ cup');
  assert.ok(result.relative_error <= 0.1);
});

test('a reliable USDA cup weight can yield a smaller tablespoon measure', () => {
  const result = deriveHouseholdMeasure({
    grams: 10,
    fdcId: 900002,
    portions: [{ amount: 1, measure_unit: 'cup', gram_weight: 150 }],
  });
  assert.equal(result.unit, 'tbsp');
  assert.equal(result.label, '1 ⅛ tbsp');
  assert.ok(result.relative_error <= 0.1);
});

test('count portions are preferred over volume portions for countable foods', () => {
  const result = deriveHouseholdMeasure({
    grams: 9,
    fdcId: 900003,
    portions: [
      { amount: 1, measure_unit: 'tbsp', gram_weight: 9 },
      { amount: 3, modifier: 'cloves', gram_weight: 9 },
    ],
  });
  assert.equal(result.label, '3 cloves');
});

test('unreliable rounding and missing USDA portions fall back to grams only', () => {
  assert.equal(deriveHouseholdMeasure({
    grams: 1,
    fdcId: 900004,
    portions: [{ amount: 1, measure_unit: 'cup', gram_weight: 150 }],
  }), null);
  assert.equal(deriveHouseholdMeasure({ grams: 100, fdcId: 900004, portions: [] }), null);
  assert.equal(deriveHouseholdMeasure({ grams: 100, fdcId: null, portions: [] }), null);
});
