import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

function readArg(name, fallback = null) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

const workflowPath = resolve(readArg('--workflow') || 'n8n/cirrhosis-ai-nutrition-local.json');
const codePath = resolve(readArg('--code') || 'n8n/epicure-mcp-code-node.js');
const outputPath = resolve(readArg('--output') || workflowPath);
const backupCodePath = readArg('--backup-code');

const workflowText = await readFile(workflowPath, 'utf8');
const code = await readFile(codePath, 'utf8');
const parsed = JSON.parse(workflowText);
const workflows = Array.isArray(parsed) ? parsed : [parsed];

if (workflows.length !== 1) {
  throw new Error(`Expected one workflow; found ${workflows.length}.`);
}

const workflow = workflows[0];
const node = workflow.nodes?.find((candidate) => candidate.name === 'Epicure MCP Code Node');
if (!node?.parameters || typeof node.parameters.jsCode !== 'string') {
  throw new Error('Epicure MCP Code Node was not found.');
}

const previousCode = node.parameters.jsCode;
node.parameters.jsCode = code;

if (backupCodePath) {
  await writeFile(resolve(backupCodePath), previousCode, { flag: 'wx' });
}

const output = Array.isArray(parsed) ? workflows : workflow;
await writeFile(outputPath, JSON.stringify(output, null, 2) + '\n', { flag: 'wx' });

const hash = (value) => createHash('sha256').update(value).digest('hex');
console.log(JSON.stringify({
  workflow_id: workflow.id,
  workflow_name: workflow.name,
  active: workflow.active,
  node_count: workflow.nodes.length,
  previous_code_sha256: hash(previousCode),
  new_code_sha256: hash(code),
  output: outputPath,
  backup_code: backupCodePath ? resolve(backupCodePath) : null,
}, null, 2));
