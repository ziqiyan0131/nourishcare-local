import { readFile } from 'node:fs/promises';

const code = await readFile(new URL('../n8n/epicure-mcp-code-node.js', import.meta.url), 'utf8');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const execute = new AsyncFunction('$input', code);

async function httpRequest(options) {
  const url = String(options.url).replace('http://host.docker.internal:8080', 'http://127.0.0.1:8080');
  const response = await fetch(url, {
    method: options.method,
    headers: options.headers,
    body: options.body,
    signal: AbortSignal.timeout(options.timeout || 12000),
  });
  return {
    statusCode: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body: await response.text(),
  };
}

const syntheticInput = {
  patient_profile: {
    research_id: 'SYNTHETIC-EPICURE-LOCAL-CHECK',
    cultural_food_pattern: ['Chinese', 'Mediterranean'],
    preferred_proteins: ['tofu', 'egg'],
    avoided_foods: [],
    allergies: [],
  },
  clinical_profile: {},
  nutrition_contract: {
    preferred_proteins: ['tofu', 'egg'],
    hard_avoid_ingredients: ['soy sauce', 'wine', 'salt'],
  },
  epicure_seed_plan: {
    ingredients: ['tofu', 'egg', 'ginger', 'lemon'],
    avoid_terms: ['soy sauce', 'wine', 'salt'],
  },
};

const result = await execute.call({ helpers: { httpRequest } }, {
  first: () => ({ json: syntheticInput }),
});
const output = result?.[0]?.json || {};
const summary = {
  status: output.epicure_mcp_status,
  cards: output.flavor_cards_for_patient?.length || 0,
  raw_candidates: output.epicure_candidates_raw?.length || 0,
  attempts: output.epicure_mcp_attempts?.length || 0,
  session_tries: output.epicure_mcp_stability?.total_session_tries || 0,
  last_error_category: output.epicure_mcp_stability?.last_error_category || null,
};

console.log(JSON.stringify(summary, null, 2));
if (summary.status !== 'available' || summary.cards < 3) process.exitCode = 1;
