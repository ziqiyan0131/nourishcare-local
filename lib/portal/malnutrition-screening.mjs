const TOOL = 'Malnutrition Universal Screening Tool (MUST)';
const CALCULATION_VERSION = '1.0.0';
const INPUT_KEYS = new Set([
  'height',
  'current_weight',
  'previous_weight_3_6_months',
  'weight_loss_intent',
  'acute_no_intake_over_5_days',
]);
const MEASURE_KEYS = new Set(['value', 'unit']);
const WEIGHT_LOSS_INTENTS = new Set(['unplanned', 'planned', 'none', 'not_sure']);
const YES_NO_UNKNOWN = new Set(['yes', 'no', 'not_sure']);

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function enumValue(value, allowed, field) {
  const normalized = String(value || 'not_sure').trim().toLowerCase().replaceAll(' ', '_');
  if (!allowed.has(normalized)) throw new Error(`${field} is invalid.`);
  return normalized;
}

function normalizeMeasure(value, kind, field) {
  if (value === undefined || value === null || value === '') return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${field} must be an object with value and unit.`);
  }
  const unknown = Object.keys(value).filter((key) => !MEASURE_KEYS.has(key));
  if (unknown.length) throw new Error(`${field} rejects fields: ${unknown.join(', ')}.`);
  const number = finiteNumber(value.value);
  const unit = String(value.unit || '').trim().toLowerCase();
  const allowedUnits = kind === 'height' ? new Set(['cm', 'in']) : new Set(['kg', 'lb']);
  if (number === null || number <= 0) throw new Error(`${field}.value must be a positive finite number.`);
  if (!allowedUnits.has(unit)) throw new Error(`${field}.unit must be one of: ${[...allowedUnits].join(', ')}.`);
  const metric = kind === 'height'
    ? (unit === 'cm' ? number : number * 2.54)
    : (unit === 'kg' ? number : number * 0.45359237);
  const [minimum, maximum] = kind === 'height' ? [80, 250] : [20, 450];
  if (metric < minimum || metric > maximum) {
    throw new Error(`${field} is outside the supported adult screening range.`);
  }
  return { value: round(number), unit };
}

export function normalizeMalnutritionScreeningInputs(value) {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('malnutrition_screening_inputs must be an object.');
  }
  const unknown = Object.keys(value).filter((key) => !INPUT_KEYS.has(key));
  if (unknown.length) {
    throw new Error(`malnutrition_screening_inputs rejects fields: ${unknown.join(', ')}.`);
  }
  return {
    height: normalizeMeasure(value.height, 'height', 'malnutrition_screening_inputs.height'),
    current_weight: normalizeMeasure(
      value.current_weight,
      'weight',
      'malnutrition_screening_inputs.current_weight',
    ),
    previous_weight_3_6_months: normalizeMeasure(
      value.previous_weight_3_6_months,
      'weight',
      'malnutrition_screening_inputs.previous_weight_3_6_months',
    ),
    weight_loss_intent: enumValue(
      value.weight_loss_intent,
      WEIGHT_LOSS_INTENTS,
      'malnutrition_screening_inputs.weight_loss_intent',
    ),
    acute_no_intake_over_5_days: enumValue(
      value.acute_no_intake_over_5_days,
      YES_NO_UNKNOWN,
      'malnutrition_screening_inputs.acute_no_intake_over_5_days',
    ),
  };
}

export function normalizeFluidStatus(value) {
  if (value === undefined || value === null) {
    return { ascites: 'not_sure', edema: 'not_sure' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('fluid_status must be an object.');
  }
  const unknown = Object.keys(value).filter((key) => !['ascites', 'edema'].includes(key));
  if (unknown.length) throw new Error(`fluid_status rejects fields: ${unknown.join(', ')}.`);
  return {
    ascites: enumValue(value.ascites, YES_NO_UNKNOWN, 'fluid_status.ascites'),
    edema: enumValue(value.edema, YES_NO_UNKNOWN, 'fluid_status.edema'),
  };
}

function metricValue(measure, kind) {
  if (!measure) return null;
  if (kind === 'height') return measure.unit === 'cm' ? measure.value : measure.value * 2.54;
  return measure.unit === 'kg' ? measure.value : measure.value * 0.45359237;
}

function bmiScore(bmi) {
  if (!Number.isFinite(bmi)) return null;
  if (bmi > 20) return 0;
  if (bmi >= 18.5) return 1;
  return 2;
}

function weightLossScore(percent, intent) {
  if (intent === 'none' || intent === 'planned') return 0;
  if (intent !== 'unplanned' || !Number.isFinite(percent)) return null;
  if (percent < 5) return 0;
  if (percent <= 10) return 1;
  return 2;
}

function riskForScore(score) {
  if (score === 0) return 'low';
  if (score === 1) return 'medium';
  return 'high';
}

export function evaluateMalnutritionScreening(value, fluidStatusValue) {
  if (value === undefined || value === null) {
    return {
      tool: TOOL,
      calculation_version: CALCULATION_VERSION,
      status: 'not_available',
      reported_values: null,
      normalized_metrics: null,
      component_scores: null,
      total_score: null,
      risk: null,
      limitations: ['screening_not_submitted'],
      review_priority: 'routine',
      patient_visible: false,
    };
  }
  const input = normalizeMalnutritionScreeningInputs(value);
  const fluidStatus = normalizeFluidStatus(fluidStatusValue);
  const heightCm = metricValue(input.height, 'height');
  const currentWeightKg = metricValue(input.current_weight, 'weight');
  const previousWeightKg = metricValue(input.previous_weight_3_6_months, 'weight');
  const heightM = Number.isFinite(heightCm) ? heightCm / 100 : null;
  const bmi = Number.isFinite(currentWeightKg) && Number.isFinite(heightM)
    ? currentWeightKg / (heightM ** 2)
    : null;
  const reportedWeightLossPercent = Number.isFinite(currentWeightKg) && Number.isFinite(previousWeightKg)
    ? Math.max(0, ((previousWeightKg - currentWeightKg) / previousWeightKg) * 100)
    : null;
  const unplannedWeightLossPercent = input.weight_loss_intent === 'unplanned'
    ? reportedWeightLossPercent
    : null;
  const components = {
    bmi: bmiScore(bmi),
    weight_loss: weightLossScore(unplannedWeightLossPercent, input.weight_loss_intent),
    acute_disease: input.acute_no_intake_over_5_days === 'yes'
      ? 2
      : input.acute_no_intake_over_5_days === 'no' ? 0 : null,
  };
  const limitations = [];
  if (!input.height) limitations.push('missing_height');
  if (!input.current_weight) limitations.push('missing_current_weight');
  if (input.weight_loss_intent === 'unplanned' && !input.previous_weight_3_6_months) {
    limitations.push('missing_previous_weight_for_unplanned_loss');
  }
  if (input.weight_loss_intent === 'not_sure') limitations.push('weight_loss_intent_unknown');
  if (input.acute_no_intake_over_5_days === 'not_sure') limitations.push('acute_intake_status_unknown');
  if (fluidStatus.ascites === 'yes') limitations.push('ascites_may_confound_weight_and_bmi');
  if (fluidStatus.edema === 'yes') limitations.push('edema_may_confound_weight_and_bmi');
  if (fluidStatus.ascites === 'not_sure' || fluidStatus.edema === 'not_sure') {
    limitations.push('fluid_status_unknown');
  }

  const fluidConfounded = fluidStatus.ascites === 'yes' || fluidStatus.edema === 'yes';
  const allComponentsAvailable = Object.values(components).every(Number.isFinite);
  const fluidUnknown = fluidStatus.ascites === 'not_sure' || fluidStatus.edema === 'not_sure';
  const status = fluidConfounded
    ? 'requires_dietitian_assessment'
    : allComponentsAvailable && !fluidUnknown ? 'scored' : 'incomplete';
  const provisionalTotal = allComponentsAvailable
    ? components.bmi + components.weight_loss + components.acute_disease
    : null;
  const totalScore = status === 'scored' ? provisionalTotal : null;
  const risk = status === 'scored' ? riskForScore(totalScore) : null;
  const reviewPriority = risk === 'high'
    ? 'high'
    : risk === 'medium' || status === 'incomplete' || status === 'requires_dietitian_assessment'
      ? 'attention'
      : 'routine';

  return {
    tool: TOOL,
    calculation_version: CALCULATION_VERSION,
    status,
    reported_values: {
      ...input,
      fluid_status: fluidStatus,
    },
    normalized_metrics: {
      height_cm: round(heightCm),
      current_weight_kg: round(currentWeightKg),
      previous_weight_kg: round(previousWeightKg),
      bmi: round(bmi),
      unplanned_weight_loss_percent: round(unplannedWeightLossPercent),
    },
    component_scores: {
      bmi: components.bmi,
      weight_loss: components.weight_loss,
      acute_disease: components.acute_disease,
      provisional_total: provisionalTotal,
    },
    total_score: totalScore,
    risk,
    limitations: [...new Set(limitations)],
    review_priority: reviewPriority,
    patient_visible: false,
  };
}

export { CALCULATION_VERSION as MUST_CALCULATION_VERSION };
