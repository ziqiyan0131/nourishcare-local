import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const artifactUrl = new URL(
  '../n8n/cirrhosis-ai-nutrition-local-gpt-recipe-shadow-v4.json',
  import.meta.url,
);
const [workflow] = JSON.parse(await readFile(artifactUrl, 'utf8'));
const nodes = new Map(workflow.nodes.map((node) => [node.name, node]));

function node(name) {
  assert.ok(nodes.has(name), `missing node: ${name}`);
  return nodes.get(name);
}

function targets(from, output = 0) {
  return (workflow.connections[from]?.main?.[output] || []).map((item) => item.node);
}

test('preserves the existing workflow id and intake path', () => {
  assert.equal(workflow.id, 'cirrhosis-ai-nutrition-local');
  assert.equal(node('Patient Intake Webhook').parameters.path, 'cirrhosis-nutrition-intake');
  assert.equal(
    node('Patient Preference Webhook').parameters.path,
    'cirrhosis-nutrition-preference-selection',
  );
});

test('Epicure MCP uses the pinned local read-only service', () => {
  const code = node('Epicure MCP Code Node').parameters.jsCode;
  assert.match(code, /http:\/\/host\.docker\.internal:8080\/mcp/);
  assert.doesNotMatch(code, /Authorization|MCP_API_TOKEN/);
});

test('both model calls use Responses API and encrypted n8n credential', () => {
  for (const name of ['Generate Initial Recipe Drafts', 'Generate Revised Recipe Drafts']) {
    const modelNode = node(name);
    assert.equal(modelNode.parameters.url, 'https://api.openai.com/v1/responses');
    assert.equal(modelNode.credentials.openAiApi.id, 'nourishcare-openai-local');
    assert.doesNotMatch(JSON.stringify(modelNode), /sk-(?:proj-)?[A-Za-z0-9_-]{12,}/);
  }
});

test('request is strict and leaves nutrition arithmetic to local code', () => {
  const code = node('Build GPT Recipe Request').parameters.jsCode;
  assert.match(code, /model: 'gpt-5\.6-sol'/);
  assert.match(code, /store: false/);
  assert.match(code, /strict: true/);
  assert.match(code, /local code performs the authoritative calculation/);
  assert.match(code, /Never invent an FDC ID or nutrient value/);
  const modelInputSource = code.match(/const modelInput = \{([\s\S]*?)\n\};/)?.[1] || '';
  assert.doesNotMatch(modelInputSource, /malnutrition|ascites|edema|fluid_status/);
});

test('screening is forwarded only to deterministic local evaluation and internal review', () => {
  const validationCode = node('Validate Patient Selection').parameters.jsCode;
  const evaluationCode = node('Evaluate Initial Recipe Drafts').parameters.jsCode;
  const packetCode = node('Build Dietitian Review Packet').parameters.jsCode;
  assert.match(validationCode, /malnutrition_screening_inputs/);
  assert.match(validationCode, /fluid_status/);
  assert.match(evaluationCode, /malnutrition_screening_inputs: source\.malnutrition_screening_inputs/);
  assert.match(evaluationCode, /fluid_status: source\.fluid_status/);
  assert.match(packetCode, /malnutrition_screening/);
  assert.doesNotMatch(node('Respond Packet Created').parameters.responseBody, /malnutrition|risk/);
});

test('only parseable deterministic QC failures take the single revision branch', () => {
  const evaluationCode = node('Evaluate Initial Recipe Drafts').parameters.jsCode;
  assert.match(
    evaluationCode,
    /modelOutput && evaluation\.evaluation\.status === 'revision_required'/,
  );
  const condition = JSON.stringify(node('Needs One GPT Revision?').parameters);
  assert.match(condition, /recipe_revision_route/);
  assert.match(condition, /revise/);
  assert.deepEqual(targets('Needs One GPT Revision?', 0), ['Build Recipe Revision Request']);
  assert.deepEqual(targets('Needs One GPT Revision?', 1), ['Build Dietitian Review Packet']);
  assert.deepEqual(targets('Evaluate Revised Recipe Drafts'), ['Build Dietitian Review Packet']);
});

test('public response is status-only and remains non-patient-visible', () => {
  const body = node('Respond Packet Created').parameters.responseBody;
  assert.match(body, /patient_visible: false/);
  assert.match(body, /affects_patient_response: false/);
  assert.doesNotMatch(body, /recipe_drafts|nutrition|ingredients|steps/);
});
