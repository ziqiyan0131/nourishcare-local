import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectPreciseFdcMatch } from '../lib/usda/precise-match-selector.mjs';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const reviewDir = join(projectRoot, 'usda', 'review-batches');
const proposalDir = join(projectRoot, 'usda', 'match-proposals');

async function latestEnrichedBatch() {
  const files = (await readdir(reviewDir))
    .filter((name) => /^fdc-enriched-review-.*\.json$/.test(name))
    .sort();
  if (!files.length) throw new Error('No enriched review batch exists.');
  return join(reviewDir, files.at(-1));
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

function cell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

const inputPath = argument('--input') || await latestEnrichedBatch();
const enriched = JSON.parse(await readFile(inputPath, 'utf8'));
const items = enriched.items.map((item) => ({
  queue_index: item.queue_index,
  canonical_name: item.canonical_name,
  preparation_state: item.preparation_state,
  ...selectPreciseFdcMatch(item),
}));
const generatedAt = new Date().toISOString();
const report = {
  schema_version: '1.0.0',
  generated_at: generatedAt,
  status: 'precise_match_proposals_not_approved',
  source_enriched_batch: basename(inputPath),
  summary: items.reduce((summary, item) => {
    summary[item.status] = (summary[item.status] || 0) + 1;
    return summary;
  }, {}),
  items,
};

const lines = [
  '# Precise USDA FDC match proposals',
  '',
  `Generated: ${generatedAt}`,
  '',
  '> Deterministic proposals only. No FDC ID in this report is automatically approved.',
  '',
  '| Ingredient | State | Status | Proposed FDC ID | Description | Type | Score | Runner-up |',
  '|---|---|---|---:|---|---|---:|---|',
];
for (const item of items) {
  const runner = item.runner_up
    ? `${item.runner_up.fdc_id} (${item.runner_up.score}, margin ${item.runner_up.score_margin})`
    : '';
  lines.push(`| ${cell(item.canonical_name)} | ${cell(item.preparation_state)} | ${item.status} | ${item.proposed_fdc_id || ''} | ${cell(item.proposed_description)} | ${cell(item.proposed_data_type)} | ${item.proposed_score ?? ''} | ${runner} |`);
}

await mkdir(proposalDir, { recursive: true });
const stamp = generatedAt.replace(/[:.]/g, '-');
const base = `precise-fdc-proposals-${stamp}`;
const jsonPath = join(proposalDir, `${base}.json`);
const markdownPath = join(proposalDir, `${base}.md`);
await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
await writeFile(markdownPath, `${lines.join('\n')}\n`, { flag: 'wx' });
console.log(JSON.stringify({ status: report.status, summary: report.summary, json_path: jsonPath, markdown_path: markdownPath }, null, 2));
