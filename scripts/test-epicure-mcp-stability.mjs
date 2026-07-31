import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const sourcePath = resolve(
  process.argv[2] || 'n8n/epicure-mcp-code-node.js',
);

let sourceCode = await readFile(sourcePath, 'utf8');
sourceCode = sourceCode
  .replace('retryBaseDelayMs: 250', 'retryBaseDelayMs: 1')
  .replace('retryMaxDelayMs: 2000', 'retryMaxDelayMs: 2');

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const execute = new AsyncFunction('$input', sourceCode);

const baseInput = {
  patient_profile: {
    research_id: 'SYN-STABILITY-TEST',
    cultural_food_pattern: ['Synthetic'],
    preferred_proteins: ['tofu', 'egg'],
    avoided_foods: [],
    allergies: [],
  },
  clinical_profile: {},
  nutrition_contract: {
    preferred_proteins: ['tofu', 'egg'],
    hard_avoid_ingredients: ['soy sauce', 'wine'],
  },
  epicure_seed_plan: {
    ingredients: ['tofu', 'egg', 'ginger', 'lemon'],
    avoid_terms: ['soy sauce', 'wine'],
  },
};

function initializeResponse(sessionId) {
  return {
    statusCode: 200,
    headers: { 'mcp-session-id': sessionId },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'init-test',
      result: { protocolVersion: '2025-03-26' },
    }),
  };
}

function toolSuccessResponse(sessionId) {
  return {
    statusCode: 200,
    headers: { 'mcp-session-id': sessionId },
    body: `data: ${JSON.stringify({
      jsonrpc: '2.0',
      id: 'tool-test',
      result: {
        content: [{
          type: 'text',
          text: [
            'CONNECTIONS',
            'tomato: parsley, basil',
            'coriander: lime, cumin',
            'mushroom: ginger, scallion',
            'BRIDGES',
          ].join('\n'),
        }],
      },
    })}`,
  };
}

async function runScenario(name, httpRequest) {
  const context = { helpers: { httpRequest } };
  const result = await execute.call(context, {
    first: () => ({ json: structuredClone(baseInput) }),
  });
  const json = result?.[0]?.json || {};
  return { name, json };
}

const scenarios = [];

{
  let sessionNumber = 0;
  let toolCalls = 0;
  scenarios.push(await runScenario('session-not-found then fresh-session recovery', async (options) => {
    const body = JSON.parse(options.body);
    if (body.method === 'initialize') {
      sessionNumber += 1;
      return initializeResponse(`session-${sessionNumber}`);
    }
    toolCalls += 1;
    if (toolCalls === 1) {
      return {
        statusCode: 404,
        headers: {},
        body: JSON.stringify({ error: 'Session not found' }),
      };
    }
    return toolSuccessResponse(`session-${sessionNumber}`);
  }));
}

{
  let sessionNumber = 0;
  let requestCount = 0;
  scenarios.push(await runScenario('transient timeout then recovery', async (options) => {
    requestCount += 1;
    if (requestCount === 1) throw new Error('ETIMEDOUT synthetic upstream timeout');
    const body = JSON.parse(options.body);
    if (body.method === 'initialize') {
      sessionNumber += 1;
      return initializeResponse(`timeout-session-${sessionNumber}`);
    }
    return toolSuccessResponse(`timeout-session-${sessionNumber}`);
  }));
}

{
  let sessionNumber = 0;
  let requestCount = 0;
  scenarios.push(await runScenario('HTTP 503 then recovery', async (options) => {
    requestCount += 1;
    if (requestCount === 1) {
      return { statusCode: 503, headers: {}, body: 'Synthetic service unavailable' };
    }
    const body = JSON.parse(options.body);
    if (body.method === 'initialize') {
      sessionNumber += 1;
      return initializeResponse(`http-session-${sessionNumber}`);
    }
    return toolSuccessResponse(`http-session-${sessionNumber}`);
  }));
}

scenarios.push(await runScenario('permanent HTTP 400 safe degradation', async () => ({
  statusCode: 400,
  headers: {},
  body: 'Synthetic invalid request',
})));

const assertions = [
  {
    name: 'session failure is retried with a fresh session',
    pass: scenarios[0].json.epicure_mcp_status === 'available' &&
      scenarios[0].json.epicure_mcp_stability.total_session_tries === 2 &&
      scenarios[0].json.epicure_mcp_stability.retry_events.some((event) => event.category === 'session_invalid'),
  },
  {
    name: 'timeout is classified and recovered',
    pass: scenarios[1].json.epicure_mcp_status === 'available' &&
      scenarios[1].json.epicure_mcp_stability.retry_events.some((event) => event.category === 'timeout'),
  },
  {
    name: 'HTTP 503 is classified and recovered',
    pass: scenarios[2].json.epicure_mcp_status === 'available' &&
      scenarios[2].json.epicure_mcp_stability.retry_events.some((event) => event.category === 'upstream_5xx'),
  },
  {
    name: 'permanent HTTP 400 does not retry repeatedly',
    pass: scenarios[3].json.epicure_mcp_status === 'unavailable_after_retries' &&
      scenarios[3].json.epicure_mcp_stability.total_session_tries === 1 &&
      scenarios[3].json.epicure_mcp_stability.retry_event_count === 0,
  },
  {
    name: 'permanent failure degrades to zero patient cards without throwing',
    pass: scenarios[3].json.epicure_mcp_stability.degraded_safely === true &&
      scenarios[3].json.flavor_cards_for_patient.length === 0 &&
      scenarios[3].json.epicure_parse_summary.retry_status === 'epicure_unavailable_requires_review',
  },
  {
    name: 'recovered scenarios still meet the three-card gate',
    pass: scenarios.slice(0, 3).every((scenario) =>
      scenario.json.flavor_cards_for_patient.length >= 3 &&
      scenario.json.epicure_mcp_stability.degraded_safely === false
    ),
  },
];

for (const assertion of assertions) {
  console.log(`${assertion.pass ? 'PASS' : 'FAIL'}  ${assertion.name}`);
}

for (const scenario of scenarios) {
  const stability = scenario.json.epicure_mcp_stability;
  console.log(JSON.stringify({
    scenario: scenario.name,
    status: scenario.json.epicure_mcp_status,
    cards: scenario.json.flavor_cards_for_patient.length,
    total_session_tries: stability.total_session_tries,
    retry_categories: stability.retry_events.map((event) => event.category),
    last_error_category: stability.last_error_category,
  }));
}

if (assertions.some((assertion) => !assertion.pass)) process.exitCode = 1;
