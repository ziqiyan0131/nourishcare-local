import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FdcClient } from '../lib/usda/fdc-client.mjs';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const queuePath = join(projectRoot, 'usda', 'data', 'ingredient-review-queue.json');
const outputDir = join(projectRoot, 'usda', 'review-batches');

function readNumberFlag(name, fallback) {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? Number(process.argv[index + 1]) : fallback;
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function candidateSummary(food) {
  return {
    fdc_id: food.fdcId,
    description: food.description,
    data_type: food.dataType,
    publication_date: food.publicationDate || null,
    score: Number.isFinite(Number(food.score)) ? Number(food.score) : null,
    brand_owner: food.brandOwner || null,
    brand_name: food.brandName || null,
    gtin_upc: food.gtinUpc || null,
  };
}

function queryFor(item) {
  const state = String(item.preparation_state || '');
  if (/brand required|brand and|generic or branded/i.test(state)) return item.canonical_name;
  return `${item.canonical_name} ${state}`.trim();
}

function markdownCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

function renderMarkdown(batch) {
  const lines = [
    '# USDA FDC candidate review batch',
    '',
    `Generated: ${batch.generated_at}`,
    '',
    '> Candidate list only. No FDC ID in this file is approved for nutrition calculation until reviewed.',
    '',
  ];

  for (const item of batch.items) {
    lines.push(`## ${item.queue_index}. ${item.canonical_name} — ${item.preparation_state}`);
    lines.push('');
    lines.push(`Search query: \`${item.search_query}\``);
    lines.push('');
    if (item.error) {
      lines.push(`Search error: ${markdownCell(item.error)}`);
      lines.push('');
      continue;
    }
    lines.push('| Review | FDC ID | Data type | Description | Brand | Score |');
    lines.push('|---|---:|---|---|---|---:|');
    for (const candidate of item.candidates) {
      lines.push(`| ☐ | ${candidate.fdc_id} | ${markdownCell(candidate.data_type)} | ${markdownCell(candidate.description)} | ${markdownCell(candidate.brand_owner || candidate.brand_name)} | ${candidate.score ?? ''} |`);
    }
    lines.push('');
    lines.push('Reviewer decision: `pending`');
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

const limit = Math.min(33, readNumberFlag('--limit', 10));
const pageSize = Math.min(10, readNumberFlag('--page-size', 5));
const queue = JSON.parse(await readFile(queuePath, 'utf8'));
const selected = queue.items.slice(0, limit);
const client = new FdcClient();
client.requireApiKey();

const items = [];
let latestRateLimit = null;
for (let index = 0; index < selected.length; index += 1) {
  const item = selected[index];
  const searchQuery = queryFor(item);
  try {
    const result = await client.searchFoods({
      query: searchQuery,
      dataTypes: ['Foundation', 'SR Legacy'],
      pageSize,
    });
    latestRateLimit = result.rateLimit;
    items.push({
      queue_index: index + 1,
      canonical_name: item.canonical_name,
      preparation_state: item.preparation_state,
      search_query: searchQuery,
      total_hits: result.data.totalHits ?? null,
      candidates: (result.data.foods || []).map(candidateSummary),
      review_status: 'pending',
    });
  } catch (error) {
    items.push({
      queue_index: index + 1,
      canonical_name: item.canonical_name,
      preparation_state: item.preparation_state,
      search_query: searchQuery,
      candidates: [],
      review_status: 'search_failed',
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

const generatedAt = new Date().toISOString();
const batch = {
  schema_version: '1.0.0',
  generated_at: generatedAt,
  source: 'USDA FoodData Central API',
  status: 'candidate_review_only_not_approved',
  data_types: ['Foundation', 'SR Legacy'],
  requested_items: selected.length,
  successful_searches: items.filter((item) => !item.error).length,
  failed_searches: items.filter((item) => item.error).length,
  latest_rate_limit: latestRateLimit,
  items,
};

await mkdir(outputDir, { recursive: true });
const stamp = generatedAt.replace(/[:.]/g, '-');
const base = `fdc-review-${stamp}`;
const jsonPath = join(outputDir, `${base}.json`);
const markdownPath = join(outputDir, `${base}.md`);
await writeFile(jsonPath, `${JSON.stringify(batch, null, 2)}\n`, { flag: 'wx' });
await writeFile(markdownPath, renderMarkdown(batch), { flag: 'wx' });

console.log(JSON.stringify({
  status: batch.status,
  requested_items: batch.requested_items,
  successful_searches: batch.successful_searches,
  failed_searches: batch.failed_searches,
  latest_rate_limit: batch.latest_rate_limit,
  json_path: jsonPath,
  markdown_path: markdownPath,
}, null, 2));
