import fs from 'node:fs';
import path from 'node:path';

const sourceArgument = process.argv[2];
if (!sourceArgument) {
  throw new Error(
    'Usage: node scripts/prepare-local-n8n-workflow.mjs <source-workflow.json> [output-workflow.json]',
  );
}
const sourcePath = path.resolve(sourceArgument);
const outputPath = path.resolve(
  process.argv[3] || 'n8n/cirrhosis-ai-nutrition-local.json',
);

const workflow = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
const epicureMcpCode = fs.readFileSync(path.resolve('n8n/epicure-mcp-code-node.js'), 'utf8');
const safetyFilterCode = fs.readFileSync(path.resolve('n8n/safety-filter-flavor-candidates.js'), 'utf8');
const patientFlavorCardsCode = fs.readFileSync(path.resolve('n8n/build-patient-flavor-cards.js'), 'utf8');

const seedPlanCode = `const x = $json;
if (x.status !== 'ok') return [{ json: x }];

const contract = x.nutrition_contract || {};
const patient = x.patient_profile || {};

const asArray = (value) => Array.isArray(value) ? value : value ? [value] : [];
const clean = (value) => String(value || '').trim();
const lower = (value) => clean(value).toLowerCase();
const unique = (values) => [...new Set(values.map(clean).filter(Boolean))];

const hardAvoid = unique([
  ...asArray(contract.hard_avoid_ingredients),
  ...asArray(patient.avoided_foods),
  ...asArray(patient.allergies),
  'salt',
  'soy sauce',
  'oyster sauce',
  'fish sauce',
  'msg',
  'white wine',
  'rice wine',
  'beer',
  'alcohol',
]).map(lower);

const proteinSeeds = unique([
  ...asArray(contract.preferred_proteins),
  ...asArray(patient.preferred_proteins),
  'tofu',
  'egg',
  'lentil',
  'chicken',
]).filter((item) => !hardAvoid.some((avoid) => lower(item).includes(avoid)));

const aromaticSeeds = [
  'ginger',
  'garlic',
  'scallion',
  'lemon',
  'lime',
  'parsley',
  'cilantro',
  'cumin',
  'coriander',
  'oregano',
  'thyme',
  'tomato',
  'onion',
  'shallot',
].filter((item) => !hardAvoid.some((avoid) => lower(item).includes(avoid)));

const ingredients = unique([
  ...proteinSeeds.slice(0, 2),
  ...aromaticSeeds.slice(0, 3),
]).slice(0, 5);

return [{
  json: {
    ...x,
    epicure_seed_plan: {
      strategy: 'clinical_low_sodium_seed_plan',
      attempt: 1,
      ingredients,
      avoid_terms: hardAvoid,
      note: 'Seeds are ingredients for Epicure flavor-pairing search only. Safety filter remains authoritative before patient display.',
    },
  },
}];`;

for (const node of workflow.nodes) {
  if (node.name === 'Build Epicure Prompt') {
    node.name = 'Build Epicure Seed Plan';
    node.parameters.jsCode = seedPlanCode;
  }

  if (node.name === 'Mock Epicure Candidates Placeholder') {
    node.name = 'Epicure MCP Code Node';
    node.parameters.jsCode = epicureMcpCode;
  }

  if (node.name === 'Safety Filter Flavor Candidates') {
    node.parameters.jsCode = safetyFilterCode;
  }

  if (node.name === 'Build Patient Flavor Cards') {
    node.parameters.jsCode = patientFlavorCardsCode;
  }

  if (node.name === 'Replace With Epicure MCP Client') {
    node.parameters.content = 'Epicure MCP is called by the Code node below for this local prototype. The built-in n8n MCP Client was left out because session handling was unstable with this Epicure endpoint.';
  }
}

function renameConnection(oldName, newName) {
  if (!workflow.connections?.[oldName]) return;
  workflow.connections[newName] = workflow.connections[oldName];
  delete workflow.connections[oldName];
  for (const outputs of Object.values(workflow.connections)) {
    for (const outputGroup of Object.values(outputs)) {
      for (const edges of outputGroup) {
        for (const edge of edges) {
          if (edge.node === oldName) edge.node = newName;
        }
      }
    }
  }
}

renameConnection('Build Epicure Prompt', 'Build Epicure Seed Plan');
renameConnection('Mock Epicure Candidates Placeholder', 'Epicure MCP Code Node');

workflow.name = 'Cirrhosis AI Nutrition V3 - Local Epicure MCP';
workflow.id = 'cirrhosis-ai-nutrition-local';
workflow.active = false;

fs.writeFileSync(outputPath, JSON.stringify(workflow, null, 2));
console.log(outputPath);
