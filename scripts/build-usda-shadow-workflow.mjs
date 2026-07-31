import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const sourcePath = resolve(process.argv[2] || 'n8n/backups/2026-07-17T01-39-25Z-pre-usda-shadow-workflow.json');
const targetPath = resolve(process.argv[3] || 'n8n/cirrhosis-ai-nutrition-local-usda-shadow-v2.json');
const codePath = resolve('n8n/usda-shadow-mode-code-node.js');
const parsed = JSON.parse(await readFile(sourcePath, 'utf8'));
const workflows = Array.isArray(parsed) ? parsed : [parsed];
if (workflows.length !== 1) throw new Error('Expected exactly one workflow.');
const workflow = workflows[0];
const nodeName = 'USDA Nutrition Shadow Mode';

if (workflow.nodes.some((node) => node.name === nodeName)) {
  throw new Error(`${nodeName} already exists; refusing to create a duplicate.`);
}

workflow.nodes.push({
  parameters: { jsCode: await readFile(codePath, 'utf8') },
  id: 'a91cb5b6-4f61-4bb3-a840-5a51fc592cf7',
  name: nodeName,
  type: 'n8n-nodes-base.code',
  typeVersion: 2,
  position: [780, 100],
  notesInFlow: true,
  notes: 'Non-blocking shadow observation only. Receives deidentified research_id and post-safety-filter ingredient names. Does not alter the patient response.',
});

const safetyConnections = workflow.connections['Safety Filter Flavor Candidates']?.main?.[0];
if (!Array.isArray(safetyConnections)) throw new Error('Safety Filter connection was not found.');
const patientCardConnection = safetyConnections.find((connection) => connection.node === 'Build Patient Flavor Cards');
if (!patientCardConnection) throw new Error('Build Patient Flavor Cards connection was not found.');
workflow.connections['Safety Filter Flavor Candidates'].main[0] = [
  { node: nodeName, type: 'main', index: 0 },
];
workflow.connections[nodeName] = {
  main: [[patientCardConnection]],
};

workflow.active = false;
workflow.name = `${workflow.name} + USDA Shadow`;
delete workflow.versionId;
delete workflow.activeVersionId;
delete workflow.versionMetadata;

await writeFile(targetPath, `${JSON.stringify(workflows, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({ sourcePath, targetPath, nodeCount: workflow.nodes.length }, null, 2));
