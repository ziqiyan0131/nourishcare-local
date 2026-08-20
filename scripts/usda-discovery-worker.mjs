import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { FdcClient } from '../lib/usda/fdc-client.mjs';
import {
  AUTO_REFERENCE_RULE_VERSION,
  evaluateAutoReferenceProfile,
} from '../lib/usda/auto-profile-discovery.mjs';
import { selectMostCompletePrecisionLibrary } from '../lib/usda/precision-library.mjs';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const queueDir = process.env.USDA_DISCOVERY_QUEUE_DIR || join(projectRoot, 'usda', 'discovery', 'queue');
const resultDir = process.env.USDA_DISCOVERY_RESULT_DIR || join(projectRoot, 'usda', 'discovery', 'results');
const libraryDir = process.env.USDA_PRECISION_LIBRARY_DIR || join(projectRoot, 'usda', 'precision-libraries');
const cacheDir = process.env.USDA_FDC_CACHE_DIR || join(projectRoot, 'usda', 'cache');
const pollMs = Math.max(2000, Number(process.env.USDA_DISCOVERY_POLL_MS || 10000));
const client = new FdcClient({ cacheDir });

async function jsonFiles(dir, pattern) {
  try {
    return (await readdir(dir)).filter((name) => pattern.test(name)).sort();
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

async function latestLibrary() {
  const files = await jsonFiles(libraryDir, /^precision-verified-library-.*\.json$/);
  if (!files.length) return { schema_version: '1.0.0', items: [] };
  const libraries = await Promise.all(files.map((file) =>
    readFile(join(libraryDir, file), 'utf8').then(JSON.parse)
  ));
  return selectMostCompletePrecisionLibrary(libraries);
}

async function processedKeys() {
  const files = await jsonFiles(resultDir, /^discovery-result-.*\.json$/);
  const keys = new Set();
  for (const file of files) {
    const result = JSON.parse(await readFile(join(resultDir, file), 'utf8'));
    if (result.ingredient_key && result.discovery_rule_version === AUTO_REFERENCE_RULE_VERSION) {
      keys.add(result.ingredient_key);
    }
  }
  return keys;
}

async function writeResult(result) {
  await mkdir(resultDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const path = join(resultDir, `discovery-result-${stamp}-${randomUUID()}.json`);
  await writeFile(path, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
  return path;
}

async function writeLibrary(previous, addedItems, sourceResults) {
  if (!addedItems.length) return null;
  await mkdir(libraryDir, { recursive: true });
  const retainedItems = (previous.items || []).filter((item) =>
    item.review_status !== 'auto_reference_profile'
    || item.discovery_rule_version === AUTO_REFERENCE_RULE_VERSION
  );
  const byIdentity = new Map(retainedItems.map((item) => [
    `${item.canonical_name}|${item.fdc_id}`,
    item,
  ]));
  for (const item of addedItems) byIdentity.set(`${item.canonical_name}|${item.fdc_id}`, item);
  const generatedAt = new Date().toISOString();
  const library = {
    schema_version: '1.1.0',
    generated_at: generatedAt,
    status: 'mixed_precision_verified_and_auto_reference_profiles',
    parent_library_generated_at: previous.generated_at || null,
    source_discovery_results: sourceResults,
    item_count: byIdentity.size,
    items: [...byIdentity.values()],
  };
  const path = join(libraryDir, `precision-verified-library-${generatedAt.replace(/[:.]/g, '-')}.json`);
  await writeFile(path, `${JSON.stringify(library, null, 2)}\n`, { flag: 'wx' });
  return path;
}

export async function processDiscoveryOnce({ maximumIngredients = 10 } = {}) {
  client.requireApiKey();
  await mkdir(queueDir, { recursive: true });
  const queueFiles = await jsonFiles(queueDir, /\.json$/);
  const processed = await processedKeys();
  const pending = [];
  const seen = new Set();
  for (const file of queueFiles) {
    const event = JSON.parse(await readFile(join(queueDir, file), 'utf8'));
    if (!event.ingredient_key || processed.has(event.ingredient_key) || seen.has(event.ingredient_key)) continue;
    seen.add(event.ingredient_key);
    pending.push(event);
    if (pending.length >= maximumIngredients) break;
  }

  const addedItems = [];
  const sourceResults = [];
  for (const event of pending) {
    const evaluated = [];
    let searchError = null;
    try {
      const search = await client.searchFoods({
        query: event.ingredient,
        dataTypes: ['Foundation', 'SR Legacy'],
        pageSize: 10,
        requireAllWords: true,
      });
      for (const candidate of (search.data.foods || []).slice(0, 10)) {
        try {
          const detail = await client.getFood(candidate.fdcId);
          evaluated.push(evaluateAutoReferenceProfile(event.ingredient, detail.data));
        } catch (error) {
          evaluated.push({
            accepted: false,
            score: -999,
            rejection_reasons: [`detail_fetch_failed:${error instanceof Error ? error.message : String(error)}`],
            profile: { canonical_name: event.ingredient, fdc_id: candidate.fdcId || null },
          });
        }
      }
    } catch (error) {
      searchError = error instanceof Error ? error.message : String(error);
    }

    const accepted = evaluated
      .filter((item) => item.accepted)
      .sort((a, b) => b.score - a.score)
      .filter((item, index, array) => array.findIndex(
        (other) => other.profile.fdc_id === item.profile.fdc_id,
      ) === index)
      .slice(0, 3)
      .map((item) => ({
        ...item.profile,
        internal_ingredient_id: `AUTO_REFERENCE_${event.ingredient_key.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_${item.profile.fdc_id}`,
        discovered_at: new Date().toISOString(),
        discovery_rule_version: AUTO_REFERENCE_RULE_VERSION,
      }));
    const result = {
      schema_version: '1.0.0',
      status: accepted.length ? 'auto_reference_profiles_discovered' : 'auto_reference_unresolved',
      processed_at: new Date().toISOString(),
      ingredient: event.ingredient,
      ingredient_key: event.ingredient_key,
      discovery_rule_version: AUTO_REFERENCE_RULE_VERSION,
      search_error: searchError,
      accepted_profiles: accepted,
      candidate_audit: evaluated.map((item) => ({
        fdc_id: item.profile?.fdc_id || null,
        description: item.profile?.fdc_description || null,
        score: item.score,
        accepted: item.accepted,
        rejection_reasons: item.rejection_reasons,
      })),
    };
    const resultPath = await writeResult(result);
    sourceResults.push(resultPath.split('/').at(-1));
    addedItems.push(...accepted);
  }

  const libraryPath = await writeLibrary(await latestLibrary(), addedItems, sourceResults);
  return { processed: pending.length, profiles_added: addedItems.length, library_path: libraryPath };
}

const once = process.argv.includes('--once');
if (once) {
  console.log(JSON.stringify(await processDiscoveryOnce(), null, 2));
} else {
  console.log(`USDA discovery worker ready; poll interval ${pollMs} ms`);
  while (true) {
    try {
      const result = await processDiscoveryOnce();
      if (result.processed) console.log(JSON.stringify(result));
    } catch (error) {
      console.error(`USDA discovery worker cycle failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
