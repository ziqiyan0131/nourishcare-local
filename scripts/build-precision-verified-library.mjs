import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const proposalDir = join(projectRoot, 'usda', 'match-proposals');
const outputDir = join(projectRoot, 'usda', 'precision-libraries');

const proposalFiles = (await readdir(proposalDir))
  .filter((name) => /^precise-fdc-proposals-.*\.json$/.test(name))
  .sort();
if (!proposalFiles.length) throw new Error('No precise FDC proposal report exists.');
const sourceFile = proposalFiles.at(-1);
const proposals = JSON.parse(await readFile(join(proposalDir, sourceFile), 'utf8'));
const generatedAt = new Date().toISOString();
const slug = (value) => String(value || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
const proposedItems = proposals.items
  .filter((item) => item.status === 'precise_match_proposed')
  .map((item) => ({
    internal_ingredient_id: `PRECISION_${slug(item.canonical_name)}_${slug(item.preparation_state)}`,
    canonical_name: item.canonical_name,
    aliases: [],
    preparation_state: item.preparation_state,
    fdc_id: item.proposed_fdc_id,
    fdc_description: item.proposed_description,
    data_type: item.proposed_data_type,
    review_status: 'precision_verified',
    usage_scope: 'shadow_research_only',
    clinical_approval: false,
    reference_basis: 'USDA nutrient values per 100 g',
    nutrient_profile_per_100g: item.nutrient_profile_per_100g || {},
    nutrient_metadata: item.nutrient_metadata || {},
    portions: Array.isArray(item.portions) ? item.portions : [],
    verification: {
      method: 'deterministic_precision_gate',
      verified_at: generatedAt,
      score: item.proposed_score,
      runner_up: item.runner_up,
      reasons: item.reasons,
      policy: item.precision_policy,
      source_proposal_queue_index: item.queue_index,
    },
  }));

async function existingLibraries() {
  try {
    const names = (await readdir(outputDir))
      .filter((name) => /^precision-verified-library-.*\.json$/.test(name))
      .sort();
    return await Promise.all(names.map(async (name) => ({
      name,
      value: JSON.parse(await readFile(join(outputDir, name), 'utf8')),
    })));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

function itemIdentity(item) {
  return [
    String(item.canonical_name || '').trim().toLowerCase(),
    String(item.preparation_state || '').trim().toLowerCase(),
    Number(item.fdc_id || 0),
  ].join('|');
}

const previousLibraries = await existingLibraries();
const baseIndex = previousLibraries.reduce((bestIndex, entry, index, entries) => {
  const count = Array.isArray(entry.value?.items) ? entry.value.items.length : 0;
  const bestCount = bestIndex >= 0 && Array.isArray(entries[bestIndex].value?.items)
    ? entries[bestIndex].value.items.length
    : -1;
  return count >= bestCount ? index : bestIndex;
}, -1);
const cumulativeItems = new Map();
for (const entry of previousLibraries.slice(Math.max(0, baseIndex))) {
  for (const item of entry.value?.items || []) cumulativeItems.set(itemIdentity(item), item);
}
for (const item of proposedItems) cumulativeItems.set(itemIdentity(item), item);
const items = [...cumulativeItems.values()];
const parentLibrary = baseIndex >= 0 ? previousLibraries.at(-1)?.value : null;

const library = {
  schema_version: '1.1.0',
  generated_at: generatedAt,
  status: 'cumulative_precision_verified_shadow_only_not_clinically_approved',
  source_proposal_report: sourceFile,
  parent_library_generated_at: parentLibrary?.generated_at || null,
  cumulative_base_library: baseIndex >= 0 ? previousLibraries[baseIndex].name : null,
  item_count: items.length,
  items,
};
await mkdir(outputDir, { recursive: true });
const stamp = generatedAt.replace(/[:.]/g, '-');
const outputPath = join(outputDir, `precision-verified-library-${stamp}.json`);
await writeFile(outputPath, `${JSON.stringify(library, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({ status: library.status, item_count: items.length, source: basename(sourceFile), output_path: outputPath }, null, 2));
