const sourceItem = $input.first().json;
// Use the locally pinned Epicure service. The public endpoint currently
// advertises anonymous access but returns HTTP 401 in production.
const endpoint = 'http://host.docker.internal:8080/mcp';
const protocolVersion = '2025-03-26';
const httpRequest = this.helpers.httpRequest.bind(this);

const stabilityConfig = {
  requestTimeoutMs: 12000,
  maxFreshSessionTriesPerSeed: 4,
  maxTotalSessionTries: 10,
  maxTotalElapsedMs: 45000,
  retryBaseDelayMs: 250,
  retryMaxDelayMs: 2000,
};

const asArray = (value) => Array.isArray(value) ? value : value ? [value] : [];
const clean = (value) => String(value || '').trim();
const lower = (value) => clean(value).toLowerCase();
const unique = (values) => [...new Set(values.map(clean).filter(Boolean))];
const sleep = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs));

const patientProfile = sourceItem.patient_profile || {};
const clinicalProfile = sourceItem.clinical_profile || {};
const contract = sourceItem.nutrition_contract || {};
const seedPlan = sourceItem.epicure_seed_plan || {};

const stabilityState = {
  startedAtMs: Date.now(),
  totalSessionTries: 0,
  retryEvents: [],
  failedSeedAttempts: [],
};

function compactMessage(value, limit = 400) {
  const message = clean(value).replace(/\s+/g, ' ');
  return message.length > limit ? message.slice(0, limit) + '…' : message;
}

function createMcpError(message, details = {}) {
  const error = new Error(compactMessage(message));
  Object.assign(error, details);
  return error;
}

function classifyError(error) {
  if (error && error.epicureCategory) {
    return {
      category: error.epicureCategory,
      retryable: error.retryable === true,
      statusCode: error.statusCode || null,
      message: compactMessage(error.message),
    };
  }

  const message = compactMessage(error instanceof Error ? error.message : String(error));
  const normalized = lower(message);

  if (normalized.includes('session not found') || normalized.includes('missing mcp session')) {
    return { category: 'session_invalid', retryable: true, statusCode: null, message };
  }
  if (/timed?\s*out|timeout|etimedout|abort/.test(normalized)) {
    return { category: 'timeout', retryable: true, statusCode: null, message };
  }
  if (/econnreset|econnrefused|enotfound|socket hang up|network/.test(normalized)) {
    return { category: 'network_transient', retryable: true, statusCode: null, message };
  }
  if (normalized.includes('json') || normalized.includes('parse')) {
    return { category: 'response_parse_error', retryable: true, statusCode: null, message };
  }

  return { category: 'unexpected_error', retryable: false, statusCode: null, message };
}

function elapsedMs() {
  return Date.now() - stabilityState.startedAtMs;
}

function remainingTimeMs() {
  return Math.max(0, stabilityConfig.maxTotalElapsedMs - elapsedMs());
}

function retryBudgetAvailable() {
  return (
    stabilityState.totalSessionTries < stabilityConfig.maxTotalSessionTries &&
    remainingTimeMs() > 1000
  );
}

function retryDelayMs(tryIndex) {
  const exponential = Math.min(
    stabilityConfig.retryMaxDelayMs,
    stabilityConfig.retryBaseDelayMs * (2 ** Math.max(0, tryIndex - 1)),
  );
  const jitter = 0.75 + Math.random() * 0.5;
  return Math.max(1, Math.round(exponential * jitter));
}

const hardAvoid = unique([
  ...asArray(seedPlan.avoid_terms),
  ...asArray(contract.hard_avoid_ingredients),
  ...asArray(patientProfile.avoided_foods),
  ...asArray(patientProfile.allergies),
]).map(lower);

function canonicalIngredient(value) {
  const v = lower(value);
  const map = {
    eggs: 'egg',
    tofu: 'tofu',
    chicken: 'chicken',
    fish: 'fish',
    lentils: 'lentil',
    beans: 'bean',
    yogurt: 'yogurt',
    'greek yogurt': 'yogurt',
  };
  return map[v] || v;
}

let seeds = unique([
  ...asArray(seedPlan.ingredients),
  ...asArray(sourceItem.epicure_seed_ingredients),
  ...asArray(patientProfile.preferred_proteins),
].map(canonicalIngredient));

if (seeds.length === 0) {
  seeds = ['tofu', 'egg', 'ginger'];
}

if (seeds.length < 3 && !seeds.includes('ginger')) {
  seeds.push('ginger');
}

seeds = seeds.slice(0, 4);

function seedIsAllowed(seed) {
  const value = lower(seed);
  return value && !hardAvoid.some((avoid) => value.includes(avoid));
}

const seedAttempts = [];
function addSeedAttempt(values, strategy) {
  const ingredients = unique(values.map(canonicalIngredient))
    .filter(seedIsAllowed)
    .slice(0, 4);
  const signature = ingredients.join('|');

  if (ingredients.length >= 3 && !seedAttempts.some((attempt) => attempt.signature === signature)) {
    seedAttempts.push({ ingredients, strategy, signature });
  }
}

addSeedAttempt(seeds, 'clinical_seed_plan');
addSeedAttempt([...seeds.slice(0, 2), 'lemon', 'garlic'], 'low_sodium_acid_aromatic_retry');
addSeedAttempt([...seeds.slice(0, 2), 'ginger', 'scallion'], 'low_sodium_aromatic_retry');
addSeedAttempt([...seeds.slice(0, 1), 'lemon', 'parsley', 'cumin'], 'low_sodium_herb_spice_retry');
addSeedAttempt([...seeds.slice(0, 1), 'tomato', 'basil', 'garlic'], 'low_sodium_tomato_herb_retry');
addSeedAttempt([...seeds.slice(0, 1), 'lime', 'cilantro', 'cumin'], 'low_sodium_citrus_spice_retry');
addSeedAttempt([...seeds.slice(0, 1), 'ginger', 'garlic', 'mushroom'], 'low_sodium_umami_aromatic_retry');
addSeedAttempt(['lemon', 'parsley', 'garlic', 'olive oil'], 'low_sodium_mediterranean_fallback');
addSeedAttempt(['ginger', 'garlic', 'scallion', 'sesame oil'], 'low_sodium_chinese_aromatic_fallback');

if (seedAttempts.length === 0) {
  addSeedAttempt(['ginger', 'garlic', 'lemon', 'scallion'], 'default_low_sodium_retry');
}

const vegetarianText = lower([
  ...asArray(patientProfile.dietary_pattern),
  ...asArray(clinicalProfile.dietary_pattern),
].join(' '));

const isVegetarian =
  vegetarianText.includes('vegetarian') ||
  vegetarianText.includes('vegan');

function parseSseOrJson(text) {
  const trimmed = String(text || '').trim();
  const dataLines = trimmed
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice(6).trim())
    .filter((line) => line && line !== '[DONE]');

  const candidates = dataLines.length ? [...dataLines].reverse() : [trimmed];
  let lastError;

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch (error) {
      lastError = error;
    }
  }

  throw createMcpError(
    'Epicure MCP returned an unreadable response: ' + compactMessage(trimmed, 220),
    {
      epicureCategory: 'response_parse_error',
      retryable: true,
      cause: lastError,
    },
  );
}

function readHeader(headers, name) {
  const wanted = name.toLowerCase();
  const key = Object.keys(headers || {}).find((candidate) => candidate.toLowerCase() === wanted);
  const value = key ? headers[key] : undefined;

  if (Array.isArray(value)) {
    return value[0];
  }

  return value;
}

function httpErrorDetails(statusCode) {
  if (statusCode === 408) return { category: 'timeout', retryable: true };
  if (statusCode === 425) return { category: 'upstream_not_ready', retryable: true };
  if (statusCode === 429) return { category: 'rate_limited', retryable: true };
  if (statusCode >= 500) return { category: 'upstream_5xx', retryable: true };
  return { category: 'http_' + statusCode, retryable: false };
}

async function mcpPost(body, sessionId) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': protocolVersion,
  };

  if (sessionId) {
    headers['mcp-session-id'] = sessionId;
  }

  let response;
  try {
    response = await httpRequest({
      method: 'POST',
      url: endpoint,
      headers,
      body: JSON.stringify(body),
      returnFullResponse: true,
      ignoreHttpStatusErrors: true,
      timeout: Math.min(stabilityConfig.requestTimeoutMs, Math.max(1000, remainingTimeMs())),
    });
  } catch (error) {
    const classified = classifyError(error);
    throw createMcpError('Epicure MCP request failed: ' + classified.message, {
      epicureCategory: classified.category,
      retryable: classified.retryable,
      cause: error,
    });
  }

  const text = typeof response.body === 'string'
    ? response.body
    : JSON.stringify(response.body);

  const responseHeaders = response.headers || {};
  const responseSessionId = String(readHeader(responseHeaders, 'mcp-session-id') || sessionId || '');

  if (response.statusCode < 200 || response.statusCode >= 300) {
    const details = httpErrorDetails(response.statusCode);
    const bodyMessage = compactMessage(text, 260);
    const sessionInvalid = lower(bodyMessage).includes('session not found');
    throw createMcpError(
      'Epicure MCP HTTP ' + response.statusCode + ': ' + bodyMessage,
      {
        epicureCategory: sessionInvalid ? 'session_invalid' : details.category,
        retryable: sessionInvalid || details.retryable,
        statusCode: response.statusCode,
      },
    );
  }

  const message = parseSseOrJson(text);
  if (message && message.error) {
    const rpcMessage = compactMessage(JSON.stringify(message.error), 260);
    const sessionInvalid = lower(rpcMessage).includes('session not found');
    throw createMcpError('Epicure MCP JSON-RPC error: ' + rpcMessage, {
      epicureCategory: sessionInvalid ? 'session_invalid' : 'jsonrpc_error',
      retryable: sessionInvalid,
    });
  }

  return {
    sessionId: responseSessionId,
    message,
    rawText: text,
  };
}

function requestId(prefix) {
  return prefix + '-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
}

async function initializeMcp() {
  const initialized = await mcpPost({
    jsonrpc: '2.0',
    id: requestId('init'),
    method: 'initialize',
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: {
        name: 'n8n-epicure-code-bridge',
        version: '0.2.0',
      },
    },
  });

  if (!initialized.sessionId) {
    throw createMcpError('Epicure MCP initialize response is missing MCP session ID.', {
      epicureCategory: 'missing_session_id',
      retryable: true,
    });
  }

  return initialized;
}

async function callFindPairings(sessionId, attemptSeeds) {
  return await mcpPost({
    jsonrpc: '2.0',
    id: requestId('find_pairings'),
    method: 'tools/call',
    params: {
      name: 'find_pairings',
      arguments: {
        ingredients: attemptSeeds,
        is_vegetarian: isVegetarian,
      },
    },
  }, sessionId);
}

async function callFindPairingsWithFreshSession(attemptSeeds, seedAttemptIndex) {
  let lastError;
  let triesUsed = 0;

  for (
    let tryIndex = 1;
    tryIndex <= stabilityConfig.maxFreshSessionTriesPerSeed;
    tryIndex += 1
  ) {
    if (!retryBudgetAvailable()) {
      throw createMcpError('Epicure MCP global retry or time budget exhausted.', {
        epicureCategory: 'retry_budget_exhausted',
        retryable: false,
        try_count: triesUsed,
      });
    }

    stabilityState.totalSessionTries += 1;
    triesUsed += 1;

    try {
      const init = await initializeMcp();
      const toolCall = await callFindPairings(init.sessionId, attemptSeeds);
      return {
        toolCall,
        try_count: triesUsed,
      };
    } catch (error) {
      const classified = classifyError(error);
      lastError = error;

      const canRetry = (
        classified.retryable &&
        tryIndex < stabilityConfig.maxFreshSessionTriesPerSeed &&
        retryBudgetAvailable()
      );

      if (!canRetry) {
        if (error && typeof error === 'object') error.try_count = triesUsed;
        throw error;
      }

      const delayMs = Math.min(retryDelayMs(tryIndex), Math.max(1, remainingTimeMs() - 500));
      stabilityState.retryEvents.push({
        seed_attempt: seedAttemptIndex,
        try_index: tryIndex,
        category: classified.category,
        status_code: classified.statusCode,
        delay_ms: delayMs,
        message: classified.message,
      });
      await sleep(delayMs);
    }
  }

  const classified = classifyError(lastError);
  throw createMcpError('Epicure MCP failed after fresh-session retries: ' + classified.message, {
    epicureCategory: classified.category,
    retryable: classified.retryable,
    try_count: triesUsed,
  });
}

function parseIngredientList(text) {
  return unique(String(text || '')
    .split(',')
    .map((piece) => piece.replace(/\([^)]*\)/g, '').replace(/\s+\d+(\.\d+)?$/g, '').trim())
    .filter(Boolean));
}

const highSodiumTerms = [
  'salt',
  'sea salt',
  'kosher salt',
  'soy sauce',
  'light soy sauce',
  'dark soy sauce',
  'oyster sauce',
  'msg',
];

const alcoholTerms = [
  'alcohol',
  'wine',
  'white wine',
  'red wine',
  'rice wine',
  'shaoxing wine',
  'beer',
  'mirin',
  'sake',
  'liquor',
];

const candidates = [];
const candidateSignatures = new Set();
const mcpAttempts = [];
const minimumSafeCards = 3;
const maximumEpicureAttempts = Math.min(seedAttempts.length, 8);

function addCandidatesFromText(textBlock, attemptSeeds, attemptIndex, strategy) {
  const connectionsSection = String(textBlock || '').includes('CONNECTIONS')
    ? String(textBlock || '').split('CONNECTIONS')[1].split('BRIDGES')[0]
    : String(textBlock || '');

  const connectionLines = connectionsSection
    .split('\n')
    .map((line) => line.trim())
    .filter((line) =>
      /^[a-zA-Z][^:]+:\s/.test(line) &&
      !line.startsWith('Pairing graph for') &&
      !line.includes('[') &&
      !line.includes('->')
    );

  for (const line of connectionLines) {
    const separatorIndex = line.indexOf(':');
    const primary = clean(line.slice(0, separatorIndex));
    const rest = line.slice(separatorIndex + 1);

    if (!primary || primary.toUpperCase() === primary) {
      continue;
    }

    const secondaries = parseIngredientList(rest).slice(0, 4);
    const ingredients = unique([...attemptSeeds, primary, ...secondaries]);
    const lowerIngredients = ingredients.map(lower);
    const signature = lowerIngredients.join('|');

    if (candidateSignatures.has(signature)) {
      continue;
    }
    candidateSignatures.add(signature);

    const containsHardAvoid = hardAvoid.some((avoid) =>
      lowerIngredients.some((ingredient) => ingredient.includes(avoid))
    );

    const sodiumRisk = highSodiumTerms.some((term) =>
      lowerIngredients.some((ingredient) => ingredient.includes(term))
    ) ? 'high' : 'low';

    const alcoholRisk = alcoholTerms.some((term) =>
      lowerIngredients.some((ingredient) => ingredient.includes(term))
    ) ? 'high' : 'low';

    candidates.push({
      candidate_id: 'F' + String(candidates.length + 1).padStart(2, '0'),
      title: ingredients.slice(0, 4).join(' + '),
      ingredients,
      seed_ingredients: attemptSeeds,
      primary_ingredient: primary,
      pairing_ingredients: secondaries,
      flavor_rationale:
        'Epicure pairing graph links this primary with bridge ingredients that commonly connect the selected seeds.',
      cuisine_fit:
        asArray(patientProfile.cultural_food_pattern).join('/') ||
        'patient preference adaptable',
      clinical_status: {
        hard_avoid_match: containsHardAvoid,
        sodium_risk: sodiumRisk,
        alcohol_risk: alcoholRisk,
      },
      epicure_attempt: attemptIndex,
      epicure_seed_strategy: strategy,
      patient_prompt:
        'Would you like this flavor direction? like / neutral / dislike',
    });
  }
}

function getPatientSafeCandidates() {
  return candidates.filter((candidate) =>
    !candidate.clinical_status.hard_avoid_match &&
    candidate.clinical_status.sodium_risk !== 'high' &&
    candidate.clinical_status.alcohol_risk !== 'high'
  );
}

for (let index = 0; index < maximumEpicureAttempts; index += 1) {
  if (!retryBudgetAvailable()) break;

  const attempt = seedAttempts[index];

  try {
    const result = await callFindPairingsWithFreshSession(attempt.ingredients, index + 1);
    const toolCall = result.toolCall;
    const mcpResult = toolCall.message.result || {};
    const textBlock = (mcpResult.content || [])
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n\n');

    mcpAttempts.push({
      attempt: index + 1,
      success: true,
      strategy: attempt.strategy,
      ingredients: attempt.ingredients,
      session_id: toolCall.sessionId,
      try_count: result.try_count,
      response: mcpResult,
      text: textBlock,
    });

    addCandidatesFromText(textBlock, attempt.ingredients, index + 1, attempt.strategy);

    const safeCountAfterAttempt = getPatientSafeCandidates().length;
    mcpAttempts[mcpAttempts.length - 1].safe_count_after_attempt = safeCountAfterAttempt;
    mcpAttempts[mcpAttempts.length - 1].raw_count_after_attempt = candidates.length;

    if (safeCountAfterAttempt >= minimumSafeCards) {
      break;
    }
  } catch (error) {
    const classified = classifyError(error);
    const failure = {
      attempt: index + 1,
      success: false,
      strategy: attempt.strategy,
      ingredients: attempt.ingredients,
      try_count: error && error.try_count ? error.try_count : 0,
      error_category: classified.category,
      error_retryable: classified.retryable,
      error_message: classified.message,
    };
    mcpAttempts.push(failure);
    stabilityState.failedSeedAttempts.push(failure);

    if (!classified.retryable) break;
  }
}

const successfulAttempts = mcpAttempts.filter((attempt) => attempt.success);
const latestAttempt = successfulAttempts[successfulAttempts.length - 1] || {};
const patientSafeCandidates = getPatientSafeCandidates();
const finalMcpStatus = successfulAttempts.length === 0
  ? 'unavailable_after_retries'
  : patientSafeCandidates.length >= minimumSafeCards
    ? 'available'
    : 'partial_requires_review';
const lastFailedAttempt = stabilityState.failedSeedAttempts[stabilityState.failedSeedAttempts.length - 1] || {};

return [{
  json: {
    ...sourceItem,
    epicure_mcp_protocol: protocolVersion,
    epicure_mcp_status: finalMcpStatus,
    epicure_mcp_session_id: latestAttempt.session_id || '',
    epicure_mcp_response: latestAttempt.response || {},
    epicure_mcp_attempts: mcpAttempts.map((attempt) => ({
      attempt: attempt.attempt,
      success: attempt.success,
      strategy: attempt.strategy,
      ingredients: attempt.ingredients,
      session_id: attempt.session_id || '',
      try_count: attempt.try_count,
      raw_count_after_attempt: attempt.raw_count_after_attempt,
      safe_count_after_attempt: attempt.safe_count_after_attempt,
      error_category: attempt.error_category,
      error_retryable: attempt.error_retryable,
      error_message: attempt.error_message,
    })),
    epicure_mcp_stability: {
      status: finalMcpStatus,
      request_timeout_ms: stabilityConfig.requestTimeoutMs,
      maximum_total_elapsed_ms: stabilityConfig.maxTotalElapsedMs,
      maximum_total_session_tries: stabilityConfig.maxTotalSessionTries,
      total_session_tries: stabilityState.totalSessionTries,
      retry_event_count: stabilityState.retryEvents.length,
      retry_events: stabilityState.retryEvents,
      successful_seed_attempts: successfulAttempts.length,
      failed_seed_attempts: stabilityState.failedSeedAttempts.length,
      elapsed_ms: elapsedMs(),
      last_error_category: lastFailedAttempt.error_category || null,
      degraded_safely: finalMcpStatus !== 'available',
    },
    epicure_pairing_graph_text: successfulAttempts
      .map((attempt) => attempt.text)
      .join('\n\n--- NEXT EPICURE ATTEMPT ---\n\n'),
    epicure_seed_ingredients: seeds,
    epicure_seed_attempts: seedAttempts.map((attempt) => ({
      strategy: attempt.strategy,
      ingredients: attempt.ingredients,
    })),
    epicure_candidates_raw: candidates,
    flavor_cards_for_patient: patientSafeCandidates.map((candidate) => ({
      candidate_id: candidate.candidate_id,
      title: candidate.title,
      ingredients: candidate.ingredients,
      seed_ingredients: candidate.seed_ingredients,
      primary_ingredient: candidate.primary_ingredient,
      pairing_ingredients: candidate.pairing_ingredients,
      why_it_may_taste_good: candidate.flavor_rationale,
      cuisine_fit: candidate.cuisine_fit,
      question: candidate.patient_prompt,
    })),
    epicure_parse_summary: {
      bridge_count: candidates.length,
      safe_candidate_count: patientSafeCandidates.length,
      minimum_safe_cards: minimumSafeCards,
      epicure_seed_attempts_used: mcpAttempts.length,
      epicure_seed_attempts_available: maximumEpicureAttempts,
      session_tries_used: stabilityState.totalSessionTries,
      retry_status: patientSafeCandidates.length >= minimumSafeCards
        ? 'minimum_safe_cards_met'
        : finalMcpStatus === 'unavailable_after_retries'
          ? 'epicure_unavailable_requires_review'
          : 'needs_review_after_retry_limit',
      filtered_terms: unique([...hardAvoid, ...highSodiumTerms, ...alcoholTerms]),
    },
  },
}];
