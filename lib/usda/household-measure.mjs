const VOLUME_UNITS = ['cup', 'tbsp', 'tsp'];
const COUNT_UNITS = ['clove', 'slice', 'piece'];
const VOLUME_UNITS_PER_CUP = { cup: 1, tbsp: 16, tsp: 48 };
const FRACTIONS = new Map([
  [0.125, '⅛'],
  [0.25, '¼'],
  [0.375, '⅜'],
  [0.5, '½'],
  [0.625, '⅝'],
  [0.75, '¾'],
  [0.875, '⅞'],
]);

function clean(value, maximum = 160) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, maximum);
}

function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function normalizedUnit(portion) {
  const text = clean([
    portion?.measure_unit,
    portion?.modifier,
    portion?.description,
  ].join(' ')).toLowerCase();
  if (/\btablespoons?\b|\btbsp\b/.test(text)) return 'tbsp';
  if (/\bteaspoons?\b|\btsp\b/.test(text)) return 'tsp';
  if (/\bcups?\b/.test(text)) return 'cup';
  if (/\bcloves?\b/.test(text)) return 'clove';
  if (/\bslices?\b/.test(text)) return 'slice';
  if (/\bpieces?\b/.test(text)) return 'piece';
  return null;
}

function roundedQuantity(raw, unit) {
  const step = VOLUME_UNITS.includes(unit) ? 0.125 : 0.5;
  return round(Math.round(raw / step) * step, 3);
}

function quantityLabel(quantity) {
  const whole = Math.floor(quantity);
  const fraction = round(quantity - whole, 3);
  const fractionLabel = FRACTIONS.get(fraction) || '';
  if (whole && fractionLabel) return `${whole} ${fractionLabel}`;
  if (whole) return String(whole);
  return fractionLabel || String(quantity);
}

function unitLabel(unit, quantity) {
  if (unit === 'tbsp' || unit === 'tsp') return unit;
  return quantity <= 1 ? unit : `${unit}s`;
}

export function deriveHouseholdMeasure({ grams, portions, fdcId } = {}) {
  const gramAmount = Number(grams);
  const sourceFdcId = Number(fdcId);
  if (!Number.isFinite(gramAmount) || gramAmount <= 0 || !Number.isSafeInteger(sourceFdcId)) return null;
  const candidates = (Array.isArray(portions) ? portions : []).flatMap((portion) => {
    const amount = Number(portion?.amount);
    const gramWeight = Number(portion?.gram_weight);
    const unit = normalizedUnit(portion);
    if (!unit || !Number.isFinite(amount) || amount <= 0 || !Number.isFinite(gramWeight) || gramWeight <= 0) {
      return [];
    }
    const targetUnits = VOLUME_UNITS.includes(unit) ? VOLUME_UNITS : [unit];
    const gramsPerSourceUnit = gramWeight / amount;
    const gramsPerCup = VOLUME_UNITS.includes(unit)
      ? gramsPerSourceUnit * VOLUME_UNITS_PER_CUP[unit]
      : null;
    return targetUnits.flatMap((targetUnit) => {
      const gramsPerTargetUnit = VOLUME_UNITS.includes(targetUnit)
        ? gramsPerCup / VOLUME_UNITS_PER_CUP[targetUnit]
        : gramsPerSourceUnit;
      const rawQuantity = gramAmount / gramsPerTargetUnit;
      const quantity = roundedQuantity(rawQuantity, targetUnit);
      const maximum = targetUnit === 'cup' ? 8 : targetUnit === 'tbsp' ? 32 : targetUnit === 'tsp' ? 48 : 10;
      const minimum = VOLUME_UNITS.includes(targetUnit) ? 0.125 : 0.5;
      if (quantity < minimum || quantity > maximum) return [];
      const impliedGrams = gramsPerTargetUnit * quantity;
      const relativeError = Math.abs(impliedGrams - gramAmount) / gramAmount;
      if (relativeError > 0.1) return [];
      return [{
        quantity,
        unit: targetUnit,
        label: `${quantityLabel(quantity)} ${unitLabel(targetUnit, quantity)}`,
        source: 'USDA_FDC_portion',
        source_fdc_id: sourceFdcId,
        source_portion_description: clean(portion.description || portion.modifier || portion.measure_unit),
        relative_error: round(relativeError),
        approximate: true,
        rank: COUNT_UNITS.includes(targetUnit)
          ? COUNT_UNITS.indexOf(targetUnit)
          : 10 + VOLUME_UNITS.indexOf(targetUnit),
      }];
    });
  });
  candidates.sort((a, b) => a.rank - b.rank || a.relative_error - b.relative_error);
  const selected = candidates[0];
  if (!selected) return null;
  const { rank, ...measure } = selected;
  return measure;
}
