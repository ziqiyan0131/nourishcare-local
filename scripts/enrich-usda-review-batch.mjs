import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FdcClient } from '../lib/usda/fdc-client.mjs';
import { evaluateFdcCandidate } from '../lib/usda/candidate-evaluator.mjs';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const reviewDir = join(projectRoot, 'usda', 'review-batches');
const queuePath = join(projectRoot, 'usda', 'data', 'ingredient-review-queue.json');
const cacheDir = process.env.USDA_FDC_CACHE_DIR || join(projectRoot, 'usda', 'cache');

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

async function latestCandidateBatch() {
  const files = (await readdir(reviewDir))
    .filter((name) => /^fdc-review-.*\.json$/.test(name))
    .sort();
  if (!files.length) throw new Error('No fdc-review JSON batch exists.');
  return join(reviewDir, files.at(-1));
}

function cell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

function number(value) {
  return Number.isFinite(Number(value)) ? Number(value) : '';
}

function portionText(portions) {
  return (portions || []).slice(0, 3).map((portion) => {
    const label = portion.description || `${portion.amount ?? ''} ${portion.measure_unit}`.trim();
    return portion.gram_weight === null ? label : `${label || 'portion'}=${portion.gram_weight}g`;
  }).filter(Boolean).join('; ');
}

function renderMarkdown(batch) {
  const lines = [
    '# Enriched USDA FDC candidate review batch',
    '',
    `Generated: ${batch.generated_at}`,
    '',
    `Source candidate batch: \`${batch.source_candidate_batch}\``,
    '',
    '> Research candidate review only. Deterministic recommendations below never approve an FDC mapping.',
    '',
  ];

  for (const item of batch.items) {
    lines.push(`## ${item.queue_index}. ${item.canonical_name} — ${item.preparation_state}`);
    lines.push('');
    if (item.specificity_reason) {
      lines.push(`Specificity note: ${item.specificity_reason}`);
      lines.push('');
    }
    lines.push('| Recommendation | Score | FDC ID | Description | Type | kcal | Protein g | Sodium mg | Potassium mg | Portions | Flags |');
    lines.push('|---|---:|---:|---|---|---:|---:|---:|---:|---|---|');
    for (const candidate of item.candidates) {
      const nutrients = candidate.nutrient_profile_per_100g || {};
      lines.push(`| ${cell(candidate.review_recommendation)} | ${candidate.score} | ${candidate.fdc_id} | ${cell(candidate.description)} | ${cell(candidate.data_type)} | ${number(nutrients.energy_kcal)} | ${number(nutrients.protein_g)} | ${number(nutrients.sodium_mg)} | ${number(nutrients.potassium_mg)} | ${cell(portionText(candidate.portions))} | ${cell(candidate.flags.join(', '))} |`);
    }
    if (!item.candidates.length) lines.push('| requires_more_specific_ingredient |  |  | No candidate details |  |  |  |  |  |  |  |');
    lines.push('');
    lines.push('Reviewer decision: `pending`');
    lines.push('Reviewer role: `unassigned`');
    lines.push('Decision reason:');
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

const inputPath = argument('--input') || await latestCandidateBatch();
const candidateBatch = JSON.parse(await readFile(inputPath, 'utf8'));
const queue = JSON.parse(await readFile(queuePath, 'utf8'));
const client = new FdcClient({ cacheDir });
client.requireApiKey();

const items = [];
let detailRequests = 0;
let detailFailures = 0;
for (const sourceItem of candidateBatch.items) {
  const policy = queue.items[sourceItem.queue_index - 1] || sourceItem;
  const candidates = [];
  for (let index = 0; index < sourceItem.candidates.length; index += 1) {
    const candidate = sourceItem.candidates[index];
    try {
      const result = await client.getFood(candidate.fdc_id);
      detailRequests += result.cached ? 0 : 1;
      const evaluation = evaluateFdcCandidate(policy, result.data);
      candidates.push({
        search_rank: index + 1,
        fdc_id: candidate.fdc_id,
        description: result.data.description || candidate.description,
        data_type: result.data.dataType || candidate.data_type,
        fetched_from_cache: result.cached,
        ...evaluation,
      });
    } catch (error) {
      detailFailures += 1;
      candidates.push({
        search_rank: index + 1,
        fdc_id: candidate.fdc_id,
        description: candidate.description,
        data_type: candidate.data_type,
        score: -999,
        review_recommendation: 'detail_fetch_failed',
        flags: ['detail_fetch_failed'],
        reasons: [error instanceof Error ? error.message : String(error)],
        nutrient_profile_per_100g: {},
        portions: [],
      });
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.search_rank - b.search_rank);
  items.push({
    queue_index: sourceItem.queue_index,
    canonical_name: sourceItem.canonical_name,
    preparation_state: sourceItem.preparation_state,
    specificity_reason: policy.specificity_reason || null,
    review_status: 'pending',
    candidates,
  });
}

const generatedAt = new Date().toISOString();
const batch = {
  schema_version: '1.0.0',
  generated_at: generatedAt,
  status: 'enriched_candidate_review_only_not_approved',
  source: 'USDA FoodData Central API',
  source_candidate_batch: basename(inputPath),
  detail_network_requests: detailRequests,
  detail_failures: detailFailures,
  recommendation_counts: items
    .flatMap((item) => item.candidates)
    .reduce((counts, candidate) => {
      counts[candidate.review_recommendation] = (counts[candidate.review_recommendation] || 0) + 1;
      return counts;
    }, {}),
  items,
};

await mkdir(reviewDir, { recursive: true });
const stamp = generatedAt.replace(/[:.]/g, '-');
const base = `fdc-enriched-review-${stamp}`;
const jsonPath = join(reviewDir, `${base}.json`);
const markdownPath = join(reviewDir, `${base}.md`);
await writeFile(jsonPath, `${JSON.stringify(batch, null, 2)}\n`, { flag: 'wx' });
await writeFile(markdownPath, renderMarkdown(batch), { flag: 'wx' });

console.log(JSON.stringify({
  status: batch.status,
  source_candidate_batch: batch.source_candidate_batch,
  detail_network_requests: batch.detail_network_requests,
  detail_failures: batch.detail_failures,
  recommendation_counts: batch.recommendation_counts,
  json_path: jsonPath,
  markdown_path: markdownPath,
}, null, 2));
