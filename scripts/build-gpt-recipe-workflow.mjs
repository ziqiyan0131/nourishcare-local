import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const sourcePath = resolve(process.argv[2] || 'n8n/backups/2026-07-20-pre-gpt-recipe-generator-workflow.json');
const exportStamp = new Date().toISOString().replace(/[:.]/g, '-');
const targetPath = resolve(
  process.argv[3] || `n8n/cirrhosis-ai-nutrition-local-gpt-recipe-shadow-${exportStamp}.json`,
);
const parsed = JSON.parse(await readFile(sourcePath, 'utf8'));
const workflows = Array.isArray(parsed) ? parsed : [parsed];
if (workflows.length !== 1) throw new Error('Expected exactly one workflow.');
const workflow = workflows[0];

async function code(filename) {
  return await readFile(resolve('n8n', filename), 'utf8');
}

function requireNode(name) {
  const node = workflow.nodes.find((candidate) => candidate.name === name);
  if (!node) throw new Error(`Required node not found: ${name}`);
  return node;
}

function renameNode(oldName, newName) {
  const node = requireNode(oldName);
  node.name = newName;
  if (workflow.connections[oldName]) {
    workflow.connections[newName] = workflow.connections[oldName];
    delete workflow.connections[oldName];
  }
  for (const connection of Object.values(workflow.connections)) {
    for (const groups of Object.values(connection)) {
      for (const edges of groups) {
        for (const edge of edges) if (edge.node === oldName) edge.node = newName;
      }
    }
  }
  return node;
}

const validateNode = requireNode('Validate Patient Selection');
validateNode.parameters = { jsCode: await code('validate-recipe-selection.js') };
validateNode.notesInFlow = true;
validateNode.notes = 'Strictly accepts deidentified structured selection data. Free text and PHI fields are rejected.';

const buildNode = renameNode('Build Recipe Drafting Prompt', 'Build GPT Recipe Request');
buildNode.parameters = { jsCode: await code('build-gpt-recipe-request.js') };
buildNode.notesInFlow = true;
buildNode.notes = 'Loads USDA profile options and builds a strict OpenAI Responses API request. GPT cannot supply nutrition totals.';

const initialHttp = renameNode('Mock Recipe Drafts Placeholder', 'Generate Initial Recipe Drafts');
initialHttp.type = 'n8n-nodes-base.httpRequest';
initialHttp.typeVersion = 4.4;
initialHttp.parameters = {
  method: 'POST',
  url: 'https://api.openai.com/v1/responses',
  authentication: 'predefinedCredentialType',
  nodeCredentialType: 'openAiApi',
  sendHeaders: true,
  headerParameters: { parameters: [{ name: 'Content-Type', value: 'application/json' }] },
  sendBody: true,
  specifyBody: 'json',
  jsonBody: '={{ JSON.stringify($json.openai_request) }}',
  options: {
    timeout: 60000,
    response: { response: { neverError: true, responseFormat: 'json' } },
  },
};
initialHttp.credentials = {
  openAiApi: { id: 'nourishcare-openai-local', name: 'NourishCare OpenAI Local' },
};
initialHttp.retryOnFail = true;
initialHttp.maxTries = 2;
initialHttp.waitBetweenTries = 1000;
initialHttp.onError = 'continueRegularOutput';
initialHttp.notesInFlow = true;
initialHttp.notes = 'OpenAI Responses API with strict JSON schema; key remains in encrypted n8n Credential storage.';

const initialEval = renameNode('Nutrition Calculation Placeholder', 'Evaluate Initial Recipe Drafts');
initialEval.type = 'n8n-nodes-base.code';
initialEval.typeVersion = 2;
initialEval.parameters = { jsCode: await code('evaluate-initial-gpt-recipe.js') };
delete initialEval.credentials;
initialEval.notesInFlow = true;
initialEval.notes = 'Local USDA service validates FDC IDs, calculates totals from grams, and checks per-serving targets.';

const revisionIf = renameNode('Automated QC Rule Check', 'Needs One GPT Revision?');
revisionIf.type = 'n8n-nodes-base.if';
revisionIf.typeVersion = 2.2;
revisionIf.parameters = {
  conditions: {
    options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
    conditions: [{
      id: '7e2f52f0-5039-4d2b-b83b-bb48cf4a3334',
      leftValue: '={{ $json.recipe_revision_route }}',
      rightValue: 'revise',
      operator: { type: 'string', operation: 'equals' },
    }],
    combinator: 'and',
  },
  options: {},
};
revisionIf.notesInFlow = true;
revisionIf.notes = 'At most one GPT correction. A second failure routes to manual review without further model loops.';

const packetNode = requireNode('Build Dietitian Review Packet');
packetNode.parameters = { jsCode: await code('build-dietitian-review-packet-v2.js') };
packetNode.position = [1260, 360];

const responseNode = requireNode('Respond Packet Created');
responseNode.position = [1510, 360];
responseNode.parameters = {
  respondWith: 'json',
  responseBody: "={{ {research_id: $json.research_id, status: $json.dietitian_review_packet.status, review_required: true, patient_visible: false, affects_patient_response: false, generation_attempts: $json.dietitian_review_packet.generation_attempts, validation_summary: $json.dietitian_review_packet.validation.summary} }}",
  options: {},
};

const buildRevision = {
  parameters: { jsCode: await code('build-recipe-revision-request.js') },
  id: '546b502e-7da3-44a4-a0c9-cce72f55ef20',
  name: 'Build Recipe Revision Request',
  type: 'n8n-nodes-base.code',
  typeVersion: 2,
  position: [780, 540],
  notesInFlow: true,
  notes: 'Builds exactly one correction request from deterministic validation feedback.',
};
const revisionHttp = {
  ...JSON.parse(JSON.stringify(initialHttp)),
  id: 'd35b845a-4016-48fa-a2c8-cb0468d8c3aa',
  name: 'Generate Revised Recipe Drafts',
  position: [1020, 540],
  parameters: {
    ...JSON.parse(JSON.stringify(initialHttp.parameters)),
    jsonBody: '={{ JSON.stringify($json.openai_revision_request) }}',
  },
  notes: 'Second and final OpenAI call for deterministic QC corrections.',
};
const revisionEval = {
  parameters: { jsCode: await code('evaluate-revised-gpt-recipe.js') },
  id: 'da314259-32e4-4f14-aaf9-f07843ff4c77',
  name: 'Evaluate Revised Recipe Drafts',
  type: 'n8n-nodes-base.code',
  typeVersion: 2,
  position: [1260, 540],
  notesInFlow: true,
  notes: 'Final deterministic USDA calculation and QC. Remaining failures require manual review.',
};
workflow.nodes.push(buildRevision, revisionHttp, revisionEval);

workflow.connections['Patient Preference Webhook'] = {
  main: [[{ node: 'Validate Patient Selection', type: 'main', index: 0 }]],
};
workflow.connections['Validate Patient Selection'] = {
  main: [[{ node: 'Build GPT Recipe Request', type: 'main', index: 0 }]],
};
workflow.connections['Build GPT Recipe Request'] = {
  main: [[{ node: 'Generate Initial Recipe Drafts', type: 'main', index: 0 }]],
};
workflow.connections['Generate Initial Recipe Drafts'] = {
  main: [[{ node: 'Evaluate Initial Recipe Drafts', type: 'main', index: 0 }]],
};
workflow.connections['Evaluate Initial Recipe Drafts'] = {
  main: [[{ node: 'Needs One GPT Revision?', type: 'main', index: 0 }]],
};
workflow.connections['Needs One GPT Revision?'] = {
  main: [
    [{ node: 'Build Recipe Revision Request', type: 'main', index: 0 }],
    [{ node: 'Build Dietitian Review Packet', type: 'main', index: 0 }],
  ],
};
workflow.connections['Build Recipe Revision Request'] = {
  main: [[{ node: 'Generate Revised Recipe Drafts', type: 'main', index: 0 }]],
};
workflow.connections['Generate Revised Recipe Drafts'] = {
  main: [[{ node: 'Evaluate Revised Recipe Drafts', type: 'main', index: 0 }]],
};
workflow.connections['Evaluate Revised Recipe Drafts'] = {
  main: [[{ node: 'Build Dietitian Review Packet', type: 'main', index: 0 }]],
};
workflow.connections['Build Dietitian Review Packet'] = {
  main: [[{ node: 'Respond Packet Created', type: 'main', index: 0 }]],
};

const sticky = workflow.nodes.find((node) => node.name === 'Replace With OpenAI Responses API');
if (sticky) {
  sticky.parameters.content = 'Implemented: OpenAI Responses API strict JSON -> local USDA calculation -> deterministic QC -> at most one automatic revision. Internal research shadow only; dietitian approval remains required.';
}

workflow.name = 'Cirrhosis AI Nutrition V3 - Local Epicure + USDA + GPT Recipe Shadow';
workflow.active = false;
delete workflow.versionId;
delete workflow.activeVersionId;
delete workflow.versionMetadata;

await writeFile(targetPath, `${JSON.stringify(workflows, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({
  source: sourcePath,
  target: targetPath,
  workflow_id: workflow.id,
  node_count: workflow.nodes.length,
  active: workflow.active,
}, null, 2));
