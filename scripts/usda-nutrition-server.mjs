import { createServer } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { FdcClient } from '../lib/usda/fdc-client.mjs';
import { calculateRecipeNutrition } from '../lib/usda/nutrition-calculator.mjs';
import {
  loadIngredientLibrary,
  resolveApprovedIngredient,
  resolvePrecisionVerifiedIngredient,
} from '../lib/usda/ingredient-library.mjs';
import { evaluateShadowMapping, writeShadowSnapshot } from '../lib/usda/shadow-evaluator.mjs';
import { enqueueDiscoveryIngredient } from '../lib/usda/discovery-queue.mjs';
import { selectMostCompletePrecisionLibrary } from '../lib/usda/precision-library.mjs';
import {
  evaluateRecipePlan,
  normalizeNutritionTargets,
  writeRecipeEvaluationSnapshot,
} from '../lib/usda/recipe-evaluator.mjs';
import { evaluateMalnutritionScreening } from '../lib/portal/malnutrition-screening.mjs';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const host = process.env.USDA_SERVICE_HOST || '127.0.0.1';
const port = Number(process.env.USDA_SERVICE_PORT || 3010);
const cacheDir = process.env.USDA_FDC_CACHE_DIR || join(projectRoot, 'usda', 'cache');
const libraryPath = process.env.USDA_INGREDIENT_LIBRARY_PATH
  || join(projectRoot, 'usda', 'data', 'approved-ingredient-library.json');
const shadowLogDir = process.env.USDA_SHADOW_LOG_DIR || join(projectRoot, 'usda', 'shadow-logs');
const preciseProposalDir = process.env.USDA_PRECISE_MATCH_PROPOSAL_DIR
  || join(projectRoot, 'usda', 'match-proposals');
const precisionLibraryDir = process.env.USDA_PRECISION_LIBRARY_DIR
  || join(projectRoot, 'usda', 'precision-libraries');
const discoveryQueueDir = process.env.USDA_DISCOVERY_QUEUE_DIR
  || join(projectRoot, 'usda', 'discovery', 'queue');
const recipeEvaluationLogDir = process.env.USDA_RECIPE_EVALUATION_LOG_DIR
  || join(projectRoot, 'usda', 'recipe-evaluation-logs');
const client = new FdcClient({ cacheDir });

async function loadLatestPreciseProposals() {
  try {
    const files = (await readdir(preciseProposalDir))
      .filter((name) => /^precise-fdc-proposals-.*\.json$/.test(name))
      .sort();
    if (!files.length) return { items: [] };
    return JSON.parse(await readFile(join(preciseProposalDir, files.at(-1)), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return { items: [] };
    throw error;
  }
}

async function loadLatestPrecisionLibrary() {
  try {
    const files = (await readdir(precisionLibraryDir))
      .filter((name) => /^precision-verified-library-.*\.json$/.test(name))
      .sort();
    if (!files.length) return { items: [] };
    const libraries = await Promise.all(files.map((file) =>
      readFile(join(precisionLibraryDir, file), 'utf8').then(JSON.parse)
    ));
    return selectMostCompletePrecisionLibrary(libraries);
  } catch (error) {
    if (error?.code === 'ENOENT') return { items: [] };
    throw error;
  }
}

async function readJsonRequest(request, maxBytes = 1_000_000) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Request body exceeds 1 MB.');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

function publicError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/api_key=[^&\s]+/gi, 'api_key=<redacted>');
}

function cleanPublicString(value, maxLength = 160) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, maxLength);
}

async function calculateFromFdc(body) {
  if (!Array.isArray(body.ingredients) || body.ingredients.length === 0) {
    throw new Error('ingredients must be a non-empty array.');
  }
  const hydrated = await Promise.all(body.ingredients.map(async (ingredient) => {
    const result = await client.getFood(ingredient.fdc_id);
    return { ...ingredient, food: result.data };
  }));
  return calculateRecipeNutrition({ ...body, recipeId: body.recipe_id, ingredients: hydrated });
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url || '/', `http://${request.headers.host || `${host}:${port}`}`);

    if (request.method === 'GET' && url.pathname === '/healthz') {
      sendJson(response, 200, {
        status: 'ok',
        service: 'nourishcare-usda-nutrition',
        usda_api_configured: client.configured,
        cache_enabled: Boolean(client.cacheDir),
      });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/v1/fdc/search') {
      const body = await readJsonRequest(request);
      const result = await client.searchFoods(body);
      sendJson(response, 200, result);
      return;
    }

    const foodMatch = url.pathname.match(/^\/v1\/fdc\/foods\/(\d+)$/);
    if (request.method === 'GET' && foodMatch) {
      const result = await client.getFood(foodMatch[1], { refresh: url.searchParams.get('refresh') === 'true' });
      sendJson(response, 200, result);
      return;
    }

    if (request.method === 'POST' && url.pathname === '/v1/library/resolve') {
      const body = await readJsonRequest(request);
      const library = await loadIngredientLibrary(libraryPath);
      sendJson(response, 200, resolveApprovedIngredient(library, body));
      return;
    }

    if (request.method === 'POST' && url.pathname === '/v1/nutrition/calculate') {
      const body = await readJsonRequest(request);
      sendJson(response, 200, await calculateFromFdc(body));
      return;
    }

    if (request.method === 'POST' && url.pathname === '/v1/shadow/evaluate') {
      const body = await readJsonRequest(request);
      const library = await loadIngredientLibrary(libraryPath);
      const proposals = await loadLatestPreciseProposals();
      const precisionLibrary = await loadLatestPrecisionLibrary();
      const observation = evaluateShadowMapping(body, library, proposals, precisionLibrary);
      const missingIngredients = [...new Set(observation.cards
        .flatMap((card) => card.ingredient_mappings)
        .filter((mapping) => mapping.reference_profiles.length === 0)
        .map((mapping) => mapping.ingredient))];
      try {
        await Promise.all(missingIngredients.map((ingredient) =>
          enqueueDiscoveryIngredient(discoveryQueueDir, ingredient, observation.source)
        ));
        observation.discovery = {
          mode: 'asynchronous_non_blocking',
          status: 'queued',
          ingredients_enqueued: missingIngredients.length,
        };
      } catch (error) {
        observation.discovery = {
          mode: 'asynchronous_non_blocking',
          status: 'queue_write_failed_non_blocking',
          ingredients_enqueued: 0,
          error_message: publicError(error).slice(0, 300),
        };
      }
      await writeShadowSnapshot(shadowLogDir, observation);
      sendJson(response, 200, observation);
      return;
    }

    if (request.method === 'POST' && url.pathname === '/v1/recipe/evaluate') {
      const body = await readJsonRequest(request);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new Error('JSON object body is required.');
      }
      const allowedKeys = new Set([
        'research_id',
        'source',
        'cards',
        'model_output',
        'nutrition_targets',
        'hard_avoid_ingredients',
        'generation',
        'malnutrition_screening_inputs',
        'fluid_status',
      ]);
      const unknownKeys = Object.keys(body).filter((key) => !allowedKeys.has(key));
      if (unknownKeys.length) {
        throw new Error(`Recipe endpoint rejects unexpected fields: ${unknownKeys.join(', ')}.`);
      }
      const library = await loadIngredientLibrary(libraryPath);
      const proposals = await loadLatestPreciseProposals();
      const precisionLibrary = await loadLatestPrecisionLibrary();
      const context = evaluateShadowMapping({
        research_id: body.research_id,
        source: body.source || 'n8n_recipe_evaluation',
        cards: body.cards,
      }, library, proposals, precisionLibrary);
      const evaluation = evaluateRecipePlan({
        modelOutput: body.model_output,
        shadowObservation: context,
        nutritionTargets: normalizeNutritionTargets(body.nutrition_targets),
        hardAvoidTerms: Array.isArray(body.hard_avoid_ingredients)
          ? body.hard_avoid_ingredients.slice(0, 50)
          : [],
      });
      const malnutritionScreening = evaluateMalnutritionScreening(
        body.malnutrition_screening_inputs,
        body.fluid_status,
      );
      const snapshot = {
        research_id: context.research_id,
        source: context.source,
        evaluated_at: new Date().toISOString(),
        generation: {
          attempt: Number(body.generation?.attempt) || 1,
          model: cleanPublicString(body.generation?.model, 100),
          response_id: cleanPublicString(body.generation?.response_id, 160),
        },
        malnutrition_screening: malnutritionScreening,
        evaluation,
      };
      await writeRecipeEvaluationSnapshot(recipeEvaluationLogDir, snapshot);
      sendJson(response, 200, snapshot);
      return;
    }

    if (request.method === 'GET' && url.pathname === '/v1/precise-match/latest') {
      sendJson(response, 200, await loadLatestPreciseProposals());
      return;
    }

    if (request.method === 'GET' && url.pathname === '/v1/precision-library/latest') {
      sendJson(response, 200, await loadLatestPrecisionLibrary());
      return;
    }

    if (request.method === 'POST' && url.pathname === '/v1/precision-library/resolve') {
      const body = await readJsonRequest(request);
      sendJson(response, 200, resolvePrecisionVerifiedIngredient(await loadLatestPrecisionLibrary(), body));
      return;
    }

    sendJson(response, 404, { status: 'error', message: 'Not found.' });
  } catch (error) {
    const message = publicError(error);
    const status = /not configured/i.test(message) ? 503 : /required|must|exceeds|invalid/i.test(message) ? 400 : 502;
    sendJson(response, status, { status: 'error', message });
  }
});

server.listen(port, host, () => {
  console.log(`USDA nutrition service ready: http://${host}:${port}`);
  console.log(`USDA API configured: ${client.configured ? 'yes' : 'no'}`);
  console.log(`FDC cache: ${cacheDir}`);
  console.log(`Shadow logs: ${shadowLogDir}`);
  console.log(`Precise match proposals: ${preciseProposalDir}`);
  console.log(`Precision-verified libraries: ${precisionLibraryDir}`);
  console.log(`Discovery queue: ${discoveryQueueDir}`);
  console.log(`Recipe evaluation logs: ${recipeEvaluationLogDir}`);
});
