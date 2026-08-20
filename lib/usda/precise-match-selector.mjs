const DEFAULT_POLICY = Object.freeze({
  minimum_score: 80,
  minimum_score_margin: 5,
  allowed_data_types: ['Foundation', 'SR Legacy'],
  allowed_nonblocking_flags: ['loq_present', 'no_portion_gram_weight'],
  required_core_nutrients: 4,
  source_precedence: ['Foundation', 'SR Legacy'],
});

function number(value, fallback = null) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function candidateId(candidate) {
  const id = Number(candidate?.fdc_id ?? candidate?.identity?.fdc_id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function disallowedFlags(candidate, policy) {
  const allowed = new Set(policy.allowed_nonblocking_flags);
  return (candidate?.flags || []).filter((flag) => !allowed.has(flag));
}

function sourceRank(candidate, policy) {
  const type = candidate?.data_type || candidate?.identity?.data_type;
  const rank = policy.source_precedence.indexOf(type);
  return rank === -1 ? Number.MAX_SAFE_INTEGER : rank;
}

export function selectPreciseFdcMatch(item, overrides = {}) {
  const policy = { ...DEFAULT_POLICY, ...overrides };
  const candidates = Array.isArray(item?.candidates) ? item.candidates : [];
  const audited = candidates.map((candidate) => {
    const rejectionReasons = [];
    const id = candidateId(candidate);
    const score = number(candidate?.score, -999);
    const dataType = candidate?.data_type || candidate?.identity?.data_type || null;
    const corePresent = number(candidate?.core_nutrient_completeness?.present, 0);
    const blockingFlags = disallowedFlags(candidate, policy);

    if (!id) rejectionReasons.push('invalid_fdc_id');
    if (candidate?.review_recommendation !== 'recommended_for_review') {
      rejectionReasons.push(`recommendation:${candidate?.review_recommendation || 'missing'}`);
    }
    if (!policy.allowed_data_types.includes(dataType)) rejectionReasons.push(`unsupported_data_type:${dataType}`);
    if (corePresent < policy.required_core_nutrients) rejectionReasons.push('incomplete_core_nutrients');
    if (blockingFlags.length) rejectionReasons.push(...blockingFlags.map((flag) => `blocking_flag:${flag}`));
    if (score < policy.minimum_score) rejectionReasons.push(`score_below_${policy.minimum_score}`);

    return {
      candidate,
      fdc_id: id,
      score,
      data_type: dataType,
      blocking_flags: blockingFlags,
      eligible: rejectionReasons.length === 0,
      rejection_reasons: rejectionReasons,
    };
  });

  const eligible = audited
    .filter((entry) => entry.eligible)
    .sort((a, b) => b.score - a.score || sourceRank(a.candidate, policy) - sourceRank(b.candidate, policy));
  const top = eligible[0] || null;
  const runnerUp = eligible[1] || null;
  const margin = top && runnerUp ? top.score - runnerUp.score : null;

  let status = 'no_eligible_candidate';
  const reasons = [];
  if (!candidates.length) reasons.push('no_candidates');
  if (top && runnerUp && margin < policy.minimum_score_margin) {
    status = 'ambiguous_eligible_candidates';
    reasons.push(`score_margin_${margin}_below_${policy.minimum_score_margin}`);
  } else if (top) {
    status = 'precise_match_proposed';
    reasons.push('all_precision_gates_passed');
    if (runnerUp) reasons.push(`score_margin_${margin}`);
    else reasons.push('single_eligible_candidate');
  } else if (candidates.length) {
    reasons.push('all_candidates_failed_precision_gates');
  }

  return {
    status,
    auto_approved: false,
    proposed_fdc_id: status === 'precise_match_proposed' ? top.fdc_id : null,
    proposed_description: status === 'precise_match_proposed'
      ? top.candidate.description || top.candidate.identity?.description || null
      : null,
    proposed_data_type: status === 'precise_match_proposed' ? top.data_type : null,
    proposed_score: status === 'precise_match_proposed' ? top.score : null,
    nutrient_profile_per_100g: status === 'precise_match_proposed'
      ? top.candidate.nutrient_profile_per_100g || {}
      : {},
    nutrient_metadata: status === 'precise_match_proposed'
      ? top.candidate.nutrient_metadata || {}
      : {},
    portions: status === 'precise_match_proposed'
      ? (Array.isArray(top.candidate.portions) ? top.candidate.portions : [])
      : [],
    eligible_candidate_count: eligible.length,
    runner_up: runnerUp ? {
      fdc_id: runnerUp.fdc_id,
      description: runnerUp.candidate.description || runnerUp.candidate.identity?.description || null,
      data_type: runnerUp.data_type,
      score: runnerUp.score,
      score_margin: margin,
    } : null,
    reasons,
    precision_policy: policy,
    candidate_audit: audited.map((entry) => ({
      fdc_id: entry.fdc_id,
      description: entry.candidate.description || entry.candidate.identity?.description || null,
      data_type: entry.data_type,
      score: entry.score,
      eligible: entry.eligible,
      rejection_reasons: entry.rejection_reasons,
    })),
  };
}

export { DEFAULT_POLICY as PRECISE_MATCH_POLICY };
