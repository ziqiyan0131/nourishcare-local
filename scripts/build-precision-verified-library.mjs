import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const proposalDir = join(projectRoot, 'usda', 'match-proposals');
const outputDir = join(projectRoot, 'usda', 'precision-libraries');

const files = (await readdir(proposalDir))
  .filter((name) => /^precise-fdc-proposals-.*\.json$/.test(name))
  .sort();
if (!files.length) throw new Error('No precise FDC proposal report exists.');
const sourceFile = files.at(-1);
const proposals = JSON.parse(await readFile(join(proposalDir, sourceFile), 'utf8'));
const generatedAt = new Date().toISOString();
const slug = (value) => String(value || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
const items = proposals.items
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

const library = {
  schema_version: '1.0.0',
  generated_at: generatedAt,
  status: 'precision_verified_shadow_only_not_clinically_approved',
  source_proposal_report: sourceFile,
  item_count: items.length,
  items,
};
await mkdir(outputDir, { recursive: true });
const stamp = generatedAt.replace(/[:.]/g, '-');
const outputPath = join(outputDir, `precision-verified-library-${stamp}.json`);
await writeFile(outputPath, `${JSON.stringify(library, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({ status: library.status, item_count: items.length, source: basename(sourceFile), output_path: outputPath }, null, 2));
