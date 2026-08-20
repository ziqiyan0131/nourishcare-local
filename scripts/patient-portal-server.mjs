import { createServer } from 'node:http';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import {
  assertSyntheticResearchId,
  buildPreferenceRequest,
  buildPublicationRecord,
  compareReviewQueueRows,
  detectPotentialPhi,
  deriveReviewLifecycle,
  lifecycleBucket,
  patientPublicationView,
  preferenceFingerprint,
} from '../lib/portal/workflow-state.mjs';
import { normalizeMalnutritionScreeningInputs } from '../lib/portal/malnutrition-screening.mjs';

const port = Number(process.env.PORT || 3000);
const host = '127.0.0.1';
const mustScreeningEnabled = String(process.env.MUST_SCREENING_ENABLED || 'false').toLowerCase() === 'true';
const webhookUrl =
  process.env.N8N_PATIENT_INTAKE_WEBHOOK_URL ||
  'http://localhost:5678/webhook/cirrhosis-ai-nutrition-local/patient%2520intake%2520webhook/cirrhosis-nutrition-intake';
const preferenceWebhookUrl =
  process.env.N8N_PATIENT_PREFERENCE_WEBHOOK_URL ||
  'http://localhost:5678/webhook/cirrhosis-ai-nutrition-local/patient%2520preference%2520webhook/cirrhosis-nutrition-preference-selection';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const root = join(projectRoot, 'patient-portal');
const recipeEvaluationLogDir =
  process.env.USDA_RECIPE_EVALUATION_LOG_DIR ||
  join(projectRoot, 'usda', 'recipe-evaluation-logs');
const dietitianReviewLogDir =
  process.env.DIETITIAN_REVIEW_LOG_DIR ||
  join(projectRoot, 'usda', 'dietitian-review-logs');
const patientPreferenceLogDir =
  process.env.PATIENT_PREFERENCE_LOG_DIR ||
  join(projectRoot, 'usda', 'patient-preference-logs');
const patientPublicationLogDir =
  process.env.PATIENT_RECIPE_PUBLICATION_DIR ||
  join(projectRoot, 'usda', 'patient-recipe-publications');
const reviewerAuthEventDir =
  process.env.REVIEWER_AUTH_EVENT_DIR ||
  join(projectRoot, 'usda', 'reviewer-auth-events');

const scrypt = promisify(scryptCallback);
const REVIEW_SESSION_COOKIE = 'nourishcare_review_session';
const REVIEW_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const reviewSessions = new Map();
const loginFailures = new Map();

const NUTRIENT_KEYS = [
  'energy_kcal',
  'protein_g',
  'sodium_mg',
  'potassium_mg',
  'carbohydrate_g',
  'fiber_g',
  'total_fat_g',
  'saturated_fat_g',
];
const REVIEW_DECISIONS = new Set([
  'accept_draft_for_clinical_review',
  'request_changes',
  'reject_draft',
]);

function splitList(value) {
  return String(value || '')
    .split(',')
    .map((item) => cleanText(item, 120))
    .filter(Boolean)
    .slice(0, 20);
}

function sodiumTarget(value) {
  if (value === '2,000 mg/day') return 2000;
  if (value === '1,500 mg/day') return 1500;
  return null;
}

function cleanText(value, maxLength = 500) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLength);
}

function cleanStringArray(value, limit = 20, maxLength = 500) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, limit).map((item) => cleanText(item, maxLength)).filter(Boolean);
}

function cleanIssueArray(value, limit = 40) {
  if (!Array.isArray(value)) return [];
  const unique = new Map();
  for (const item of value.slice(0, limit)) {
    const issue = item && typeof item === 'object'
      ? {
        code: cleanText(item.code, 100) || 'review_issue',
        path: cleanText(item.path, 180),
        message: cleanText(item.message, 500) || 'Review attention is required.',
      }
      : {
        code: 'review_issue',
        path: '',
        message: cleanText(item, 500),
      };
    if (!issue.message) continue;
    unique.set(`${issue.code}|${issue.path}|${issue.message}`, issue);
  }
  return [...unique.values()];
}

function cleanNutrients(value) {
  const source = value && typeof value === 'object' ? value : {};
  return Object.fromEntries(
    NUTRIENT_KEYS.map((key) => [key, Number.isFinite(source[key]) ? source[key] : null]),
  );
}

function cleanTargetChecks(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 20).map((check) => ({
    nutrient: cleanText(check?.nutrient, 80),
    actual: Number.isFinite(check?.actual) ? check.actual : null,
    unit: cleanText(check?.unit, 20),
    target: {
      ...(Number.isFinite(check?.target?.min) ? { min: check.target.min } : {}),
      ...(Number.isFinite(check?.target?.max) ? { max: check.target.max } : {}),
    },
    status: cleanText(check?.status, 80),
  }));
}

function cleanMalnutritionScreening(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      status: 'not_available',
      risk: null,
      review_priority: 'routine',
      patient_visible: false,
    };
  }
  const reported = value.reported_values && typeof value.reported_values === 'object'
    ? value.reported_values
    : null;
  const metrics = value.normalized_metrics && typeof value.normalized_metrics === 'object'
    ? value.normalized_metrics
    : {};
  const components = value.component_scores && typeof value.component_scores === 'object'
    ? value.component_scores
    : {};
  const numberOrNull = (number) => Number.isFinite(number) ? number : null;
  const reportedMeasure = (measure, units) => {
    const number = Number(measure?.value);
    const unit = cleanText(measure?.unit, 8).toLowerCase();
    return Number.isFinite(number) && number > 0 && units.includes(unit)
      ? { value: number, unit }
      : null;
  };
  const reportedFluid = reported?.fluid_status && typeof reported.fluid_status === 'object'
    ? reported.fluid_status
    : {};
  return {
    tool: cleanText(value.tool, 160),
    calculation_version: cleanText(value.calculation_version, 40),
    status: cleanText(value.status, 80) || 'not_available',
    reported_values: reported ? {
      height: reportedMeasure(reported.height, ['cm', 'in']),
      current_weight: reportedMeasure(reported.current_weight, ['kg', 'lb']),
      previous_weight_3_6_months: reportedMeasure(
        reported.previous_weight_3_6_months,
        ['kg', 'lb'],
      ),
      weight_loss_intent: cleanText(reported.weight_loss_intent, 20),
      acute_no_intake_over_5_days: cleanText(reported.acute_no_intake_over_5_days, 20),
      fluid_status: {
        ascites: cleanText(reportedFluid.ascites, 20),
        edema: cleanText(reportedFluid.edema, 20),
      },
    } : null,
    normalized_metrics: {
      height_cm: numberOrNull(metrics.height_cm),
      current_weight_kg: numberOrNull(metrics.current_weight_kg),
      previous_weight_kg: numberOrNull(metrics.previous_weight_kg),
      bmi: numberOrNull(metrics.bmi),
      unplanned_weight_loss_percent: numberOrNull(metrics.unplanned_weight_loss_percent),
    },
    component_scores: {
      bmi: numberOrNull(components.bmi),
      weight_loss: numberOrNull(components.weight_loss),
      acute_disease: numberOrNull(components.acute_disease),
      provisional_total: numberOrNull(components.provisional_total),
    },
    total_score: numberOrNull(value.total_score),
    risk: ['low', 'medium', 'high'].includes(value.risk) ? value.risk : null,
    limitations: cleanStringArray(value.limitations, 20, 160),
    review_priority: ['routine', 'attention', 'high'].includes(value.review_priority)
      ? value.review_priority
      : 'routine',
    patient_visible: false,
  };
}

function cleanHouseholdMeasure(value, includeProvenance = true) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const quantity = Number(value.quantity);
  const relativeError = Number(value.relative_error);
  if (!Number.isFinite(quantity) || quantity <= 0 || value.source !== 'USDA_FDC_portion') return null;
  return {
    quantity,
    unit: cleanText(value.unit, 20),
    label: cleanText(value.label, 80),
    source: 'USDA_FDC_portion',
    approximate: true,
    ...(includeProvenance ? {
      source_fdc_id: Number.isInteger(value.source_fdc_id) ? value.source_fdc_id : null,
      source_portion_description: cleanText(value.source_portion_description, 160),
      relative_error: Number.isFinite(relativeError) ? relativeError : null,
    } : {}),
  };
}

function normalizeReviewDecision(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    decision_id: cleanText(value.decision_id, 160),
    review_id: cleanText(value.review_id, 180),
    recipe_id: cleanText(value.recipe_id, 100) || null,
    decision: cleanText(value.decision, 80),
    note: cleanText(value.note, 1000),
    recorded_at: cleanText(value.recorded_at, 80),
    patient_visible: false,
    clinical_approval: false,
  };
}

function normalizePublicationSummary(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    publication_id: cleanText(value.publication_id, 160),
    review_id: cleanText(value.review_id, 180),
    recipe_id: cleanText(value.recipe_id, 100),
    recipe_title: cleanText(value.recipe?.title, 180),
    published_at: cleanText(value.published_at, 80),
    patient_visible: value.patient_visible === true,
    clinical_approval: value.clinical_approval === true,
  };
}

function normalizeEvaluation(fileName, snapshot, latestDecision, latestPublication) {
  const evaluation = snapshot?.evaluation || {};
  const reviewId = fileName.replace(/\.json$/i, '');
  const review = {
    review_id: reviewId,
    research_id: cleanText(snapshot?.research_id, 120),
    source: cleanText(snapshot?.source, 120),
    evaluated_at: cleanText(snapshot?.evaluated_at, 80),
    generation: {
      attempt: Number.isFinite(snapshot?.generation?.attempt) ? snapshot.generation.attempt : null,
      model: cleanText(snapshot?.generation?.model, 120),
    },
    status: cleanText(evaluation.status, 120),
    mode: cleanText(evaluation.mode, 120),
    calculation_authority: cleanText(evaluation.calculation_authority, 160),
    patient_visible: false,
    clinical_approval: false,
    summary: {
      expected_recipes: Number(evaluation?.summary?.expected_recipes || 0),
      received_recipes: Number(evaluation?.summary?.received_recipes || 0),
      evaluated_recipes: Number(evaluation?.summary?.evaluated_recipes || 0),
      passing_recipes: Number(evaluation?.summary?.passing_recipes || 0),
      hard_fail_count: Number(evaluation?.summary?.hard_fail_count || 0),
      reference_profiles_available: Number(evaluation?.summary?.reference_profiles_available || 0),
    },
    global_issues: cleanIssueArray(evaluation.global_issues, 40),
    revision_feedback: cleanIssueArray(evaluation.revision_feedback, 40),
    malnutrition_screening: cleanMalnutritionScreening(snapshot?.malnutrition_screening),
    latest_decision: normalizeReviewDecision(latestDecision),
    latest_publication: normalizePublicationSummary(latestPublication),
    recipes: Array.isArray(evaluation.recipes)
      ? evaluation.recipes.slice(0, 12).map((item) => ({
        recipe: {
          recipe_id: cleanText(item?.recipe?.recipe_id, 100),
          title: cleanText(item?.recipe?.title, 180),
          meal_type: cleanText(item?.recipe?.meal_type, 80),
          servings: Number.isFinite(item?.recipe?.servings) ? item.recipe.servings : null,
          ingredients: Array.isArray(item?.recipe?.ingredients)
            ? item.recipe.ingredients.slice(0, 30).map((ingredient) => ({
              canonical_name: cleanText(ingredient?.canonical_name, 160),
              display_name: cleanText(ingredient?.display_name, 160),
              preparation_state: cleanText(ingredient?.preparation_state, 160),
              fdc_id: Number.isInteger(ingredient?.fdc_id) ? ingredient.fdc_id : null,
              grams: Number.isFinite(ingredient?.grams) ? ingredient.grams : null,
              household_measure: cleanHouseholdMeasure(ingredient?.household_measure),
            }))
            : [],
          steps: cleanStringArray(item?.recipe?.steps, 30, 600),
          rationale: cleanText(item?.recipe?.rationale, 1000),
          dietitian_review_notes: cleanStringArray(item?.recipe?.dietitian_review_notes, 30, 500),
        },
        nutrition: {
          servings: Number.isFinite(item?.nutrition?.servings) ? item.nutrition.servings : null,
          per_serving: cleanNutrients(item?.nutrition?.per_serving),
          totals: cleanNutrients(item?.nutrition?.totals),
        },
        target_checks: cleanTargetChecks(item?.target_checks),
        hard_fails: cleanIssueArray(item?.hard_fails, 40),
        soft_flags: cleanIssueArray(item?.soft_flags, 40),
        passes: item?.passes === true,
      }))
      : [],
  };
  review.lifecycle = deriveReviewLifecycle(review);
  review.bucket = lifecycleBucket(review.lifecycle);
  return review;
}

async function readJsonFiles(directory) {
  let names = [];
  try {
    names = (await readdir(directory)).filter((name) => name.endsWith('.json'));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }

  const rows = [];
  for (const name of names) {
    try {
      const path = join(directory, name);
      const [raw, metadata] = await Promise.all([readFile(path, 'utf8'), stat(path)]);
      rows.push({ name, metadata, value: JSON.parse(raw) });
    } catch {
      // Preserve malformed audit files but do not expose them through the UI.
    }
  }
  return rows;
}

async function loadReviewQueue(limit = 12) {
  const [evaluations, decisions, publications] = await Promise.all([
    readJsonFiles(recipeEvaluationLogDir),
    readJsonFiles(dietitianReviewLogDir),
    readJsonFiles(patientPublicationLogDir),
  ]);
  const latestDecisionByReview = new Map();
  decisions
    .sort((a, b) => a.metadata.mtimeMs - b.metadata.mtimeMs)
    .forEach((entry) => latestDecisionByReview.set(entry.value?.review_id, entry.value));
  const latestPublicationByReview = new Map();
  publications
    .sort((a, b) => a.metadata.mtimeMs - b.metadata.mtimeMs)
    .forEach((entry) => latestPublicationByReview.set(entry.value?.review_id, entry.value));

  return evaluations
    .map((entry) => ({
      review: normalizeEvaluation(
      entry.name,
      entry.value,
      latestDecisionByReview.get(entry.name.replace(/\.json$/i, '')),
      latestPublicationByReview.get(entry.name.replace(/\.json$/i, '')),
      ),
      mtimeMs: entry.metadata.mtimeMs,
    }))
    .sort(compareReviewQueueRows)
    .slice(0, limit)
    .map((entry) => entry.review);
}

function reviewSummary(review) {
  return {
    review_id: review.review_id,
    research_id: review.research_id,
    evaluated_at: review.evaluated_at,
    status: review.status,
    lifecycle: review.lifecycle,
    bucket: review.bucket,
    patient_visible: false,
    clinical_approval: false,
    generation: review.generation,
    summary: review.summary,
    malnutrition_screening: {
      status: review.malnutrition_screening.status,
      risk: review.malnutrition_screening.risk,
      review_priority: review.malnutrition_screening.review_priority,
      patient_visible: false,
    },
    recipe_titles: review.recipes.map((item) => item.recipe.title),
    latest_decision: review.latest_decision,
    latest_publication: review.latest_publication,
  };
}

function isLoopbackRequest(request) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress);
}

function securityHeaders(contentType) {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  };
}

function parseCookies(request) {
  return Object.fromEntries(
    String(request.headers.cookie || '')
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.includes('='))
      .map((part) => {
        const separator = part.indexOf('=');
        return [part.slice(0, separator), decodeURIComponent(part.slice(separator + 1))];
      }),
  );
}

function sameOriginRequest(request) {
  const origin = String(request.headers.origin || '');
  return origin === `http://localhost:${port}` || origin === `http://127.0.0.1:${port}`;
}

async function latestReviewerCredential() {
  const events = await readJsonFiles(reviewerAuthEventDir);
  return events
    .filter((entry) => entry.value?.event_type === 'reviewer_password_configured')
    .sort((a, b) => b.metadata.mtimeMs - a.metadata.mtimeMs)[0]?.value || null;
}

async function passwordDigest(password, salt) {
  return scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 });
}

function passwordPolicyMessage(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    return 'Password must contain 12 to 128 characters.';
  }
  const classes = [/[a-z]/.test(password), /[A-Z]/.test(password), /\d/.test(password), /[^A-Za-z0-9]/.test(password)];
  return classes.filter(Boolean).length >= 3
    ? ''
    : 'Password must use at least three of: lowercase, uppercase, number, symbol.';
}

function sessionFromRequest(request) {
  const token = parseCookies(request)[REVIEW_SESSION_COOKIE];
  const session = token ? reviewSessions.get(token) : null;
  if (!session) return null;
  if (session.expires_at <= Date.now()) {
    reviewSessions.delete(token);
    return null;
  }
  session.expires_at = Date.now() + REVIEW_SESSION_TTL_MS;
  return { token, ...session };
}

function createReviewSession(response) {
  const token = randomBytes(32).toString('base64url');
  const csrfToken = randomBytes(32).toString('base64url');
  reviewSessions.set(token, {
    csrf_token: csrfToken,
    expires_at: Date.now() + REVIEW_SESSION_TTL_MS,
  });
  response.setHeader(
    'Set-Cookie',
    `${REVIEW_SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(REVIEW_SESSION_TTL_MS / 1000)}`,
  );
  return csrfToken;
}

function clearReviewSession(request, response) {
  const session = sessionFromRequest(request);
  if (session) reviewSessions.delete(session.token);
  response.setHeader(
    'Set-Cookie',
    `${REVIEW_SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
  );
}

async function requireReviewAuth(request, response, requireCsrf = false) {
  if (!isLoopbackRequest(request)) {
    sendJson(response, 403, { status: 'error', message: 'Local access only.' });
    return null;
  }
  const session = sessionFromRequest(request);
  if (!session) {
    sendJson(response, 401, { status: 'authentication_required', message: 'Reviewer login required.' });
    return null;
  }
  if (
    requireCsrf &&
    (!sameOriginRequest(request) || request.headers['x-csrf-token'] !== session.csrf_token)
  ) {
    sendJson(response, 403, { status: 'error', message: 'Invalid request origin or CSRF token.' });
    return null;
  }
  return session;
}

async function handleReviewAuthStatus(request, response) {
  if (!isLoopbackRequest(request)) {
    sendJson(response, 403, { status: 'error', message: 'Local access only.' });
    return;
  }
  const [credential, session] = await Promise.all([
    latestReviewerCredential(),
    Promise.resolve(sessionFromRequest(request)),
  ]);
  sendJson(response, 200, {
    status: 'ok',
    configured: Boolean(credential),
    authenticated: Boolean(session),
    ...(session ? { csrf_token: session.csrf_token } : {}),
  });
}

async function handleReviewAuthSetup(request, response) {
  if (!isLoopbackRequest(request) || !sameOriginRequest(request)) {
    sendJson(response, 403, { status: 'error', message: 'Local setup only.' });
    return;
  }
  try {
    if (await latestReviewerCredential()) {
      sendJson(response, 409, { status: 'error', message: 'Reviewer authentication is already configured.' });
      return;
    }
    const body = await readJsonRequest(request);
    const policyMessage = passwordPolicyMessage(body.password);
    if (policyMessage) {
      sendJson(response, 400, { status: 'error', message: policyMessage });
      return;
    }
    const salt = randomBytes(24).toString('base64url');
    const digest = await passwordDigest(body.password, salt);
    const configuredAt = new Date().toISOString();
    const eventId = randomUUID();
    const record = {
      event_id: eventId,
      event_type: 'reviewer_password_configured',
      configured_at: configuredAt,
      algorithm: 'scrypt',
      parameters: { N: 16384, r: 8, p: 1, key_length: 64 },
      salt,
      password_hash: Buffer.from(digest).toString('base64url'),
    };
    await mkdir(reviewerAuthEventDir, { recursive: true });
    await writeFile(
      join(reviewerAuthEventDir, `${configuredAt.replace(/[:.]/g, '-')}-${eventId}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
      { flag: 'wx', mode: 0o600 },
    );
    loginFailures.clear();
    sendJson(response, 201, {
      status: 'configured',
      authenticated: true,
      csrf_token: createReviewSession(response),
    });
  } catch (error) {
    sendJson(response, error instanceof SyntaxError ? 400 : 500, {
      status: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function handleReviewAuthLogin(request, response) {
  if (!isLoopbackRequest(request) || !sameOriginRequest(request)) {
    sendJson(response, 403, { status: 'error', message: 'Local login only.' });
    return;
  }
  try {
    const failure = loginFailures.get('loopback');
    if (failure?.locked_until > Date.now()) {
      sendJson(response, 429, { status: 'error', message: 'Too many attempts. Try again in a few minutes.' });
      return;
    }
    const credential = await latestReviewerCredential();
    if (!credential) {
      sendJson(response, 409, { status: 'setup_required', message: 'Reviewer authentication is not configured.' });
      return;
    }
    const body = await readJsonRequest(request);
    const actual = await passwordDigest(String(body.password || ''), credential.salt);
    const expected = Buffer.from(credential.password_hash, 'base64url');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      const attempts = (failure?.attempts || 0) + 1;
      loginFailures.set('loopback', {
        attempts,
        locked_until: attempts >= 5 ? Date.now() + 5 * 60 * 1000 : 0,
      });
      sendJson(response, 401, { status: 'error', message: 'Invalid reviewer password.' });
      return;
    }
    loginFailures.delete('loopback');
    sendJson(response, 200, {
      status: 'authenticated',
      authenticated: true,
      csrf_token: createReviewSession(response),
    });
  } catch (error) {
    sendJson(response, 500, {
      status: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function handleReviewAuthLogout(request, response) {
  const session = await requireReviewAuth(request, response, true);
  if (!session) return;
  clearReviewSession(request, response);
  sendJson(response, 200, { status: 'signed_out' });
}

function toN8nPayload(input) {
  const sodiumTargetMgDay = sodiumTarget(input.sodiumLimit);
  const earlySatiety = input.earlySatiety === 'Often' || input.earlySatiety === 'Sometimes';
  const yes = (value) => value === 'Yes';

  return {
    research_id: input.researchId,
    form_completed_by: cleanText(input.completedBy, 40),
    language: cleanText(input.language, 40),
    cultural_food_pattern: cleanStringArray(input.cuisines, 20, 80),
    preferred_dishes: splitList(input.favoriteDishes),
    staple_foods: splitList(input.stapleFoods),
    preferred_proteins: cleanStringArray(input.preferredProteins, 20, 80),
    flavor_directions: cleanStringArray(input.flavorDirections, 20, 80),
    texture_preferences: cleanStringArray(input.texturePreferences, 20, 80),
    avoided_foods: splitList(input.avoidedFoods),
    allergies: splitList(input.allergies),
    sodium_limit_patient_reported: cleanText(input.sodiumLimit, 80),
    sodium_target_mg_day: sodiumTargetMgDay || undefined,
    fluid_restriction_patient_reported: cleanText(input.fluidRestriction, 80),
    potassium_instruction: cleanText(input.potassiumGuidance, 80),
    uses_salt_substitute: cleanText(input.saltSubstitute, 40),
    raw_seafood_intake: cleanText(input.rawSeafood, 40),
    ascites: yes(input.ascites),
    edema: yes(input.edema),
    diabetes: yes(input.diabetes),
    ckd: yes(input.ckd),
    hepatic_encephalopathy_history: cleanText(input.encephalopathyHistory, 80),
    chewing_swallowing_needs: cleanText(input.chewingSwallowing, 120),
    appetite: cleanText(input.appetite, 80),
    early_satiety: earlySatiety,
    early_satiety_frequency: cleanText(input.earlySatiety, 80),
    typical_meals_per_day: cleanText(input.mealsPerDay, 40),
    late_evening_snack_feasible: cleanText(input.eveningSnack, 40),
    spice_tolerance: cleanText(input.spiceTolerance, 40),
    spicy_food_discomfort: cleanText(input.spicyDiscomfort, 40),
    cooking_time_available: cleanText(input.cookingTime, 80),
    budget_level: cleanText(input.budgetLevel, 80),
    cooking_equipment: cleanStringArray(input.equipment, 20, 80),
    cooking_skill: cleanText(input.cookingSkill, 80),
    grocery_access: cleanText(input.groceryAccess, 500),
    pantry_items: splitList(input.pantryItems),
    biggest_barriers: cleanStringArray(input.biggestBarriers, 20, 160),
    patient_goals: cleanText(input.goals, 500),
    epicure_seed_ingredients: cleanStringArray(input.epicureSeedIngredients, 20, 120),
    patient_reported_safety_flags: cleanStringArray(input.safetyFlags, 20, 160),
    source: 'patient_intake_portal',
    submitted_at: new Date().toISOString(),
  };
}

async function readJsonRequest(request) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    totalBytes += chunk.length;
    if (totalBytes > 64 * 1024) throw new Error('Request body exceeds the 64 KB limit.');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function sendJson(response, status, body, extraHeaders = {}) {
  response.writeHead(status, {
    ...securityHeaders('application/json; charset=utf-8'),
    ...extraHeaders,
  });
  response.end(JSON.stringify(body));
}

async function handlePatientIntake(request, response) {
  try {
    const body = await readJsonRequest(request);
    const allowedFields = new Set([
      'researchId', 'completedBy', 'language', 'cuisines', 'favoriteDishes', 'stapleFoods',
      'preferredProteins', 'avoidedFoods', 'allergies', 'flavorDirections', 'texturePreferences',
      'sodiumLimit', 'fluidRestriction', 'potassiumGuidance', 'saltSubstitute', 'rawSeafood',
      'ascites', 'edema', 'diabetes', 'ckd', 'encephalopathyHistory', 'chewingSwallowing',
      'appetite', 'earlySatiety', 'mealsPerDay', 'eveningSnack', 'spiceTolerance',
      'spicyDiscomfort', 'cookingTime', 'budgetLevel', 'equipment', 'cookingSkill',
      'groceryAccess', 'pantryItems', 'biggestBarriers', 'goals', 'epicureSeedIngredients',
      'safetyFlags', 'malnutrition_screening_inputs',
    ]);
    const unknownFields = Object.keys(body).filter((key) => !allowedFields.has(key));
    if (unknownFields.length) {
      sendJson(response, 400, {
        status: 'error',
        message: `Patient intake rejects fields: ${unknownFields.join(', ')}.`,
      });
      return;
    }
    body.researchId = assertSyntheticResearchId(body.researchId);
    if (body.malnutrition_screening_inputs !== undefined) {
      body.malnutrition_screening_inputs = normalizeMalnutritionScreeningInputs(
        body.malnutrition_screening_inputs,
      );
    }
    const phiFinding = detectPotentialPhi(body);
    if (phiFinding) {
      sendJson(response, 400, {
        status: 'error',
        message: `Potential PHI detected (${phiFinding}). Use synthetic, deidentified data only.`,
      });
      return;
    }
    const payload = toN8nPayload(body);

    const n8nResponse = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const responseText = await n8nResponse.text();
    let responseBody = responseText;
    try {
      responseBody = responseText ? JSON.parse(responseText) : '';
    } catch {}

    if (!n8nResponse.ok) {
      sendJson(response, 502, {
        status: 'error',
        message: 'n8n webhook returned an error.',
        n8n_status: n8nResponse.status,
        n8n_response: responseBody,
      });
      return;
    }

    sendJson(response, 200, {
      status: 'ok',
      sent_to_n8n: true,
      research_id: payload.research_id,
      n8n_response: responseBody,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const inputError = error instanceof SyntaxError ||
      /research_id must|Potential PHI detected|Request body exceeds|malnutrition_screening_inputs/.test(message);
    sendJson(response, inputError ? 400 : 500, {
      status: 'error',
      message,
    });
  }
}

async function handlePatientPreference(request, response) {
  try {
    const preference = buildPreferenceRequest(await readJsonRequest(request));
    const fingerprint = preferenceFingerprint(preference);
    const submissions = await readJsonFiles(patientPreferenceLogDir);
    const reusable = submissions
      .filter((entry) => (
        entry.value?.fingerprint === fingerprint &&
        entry.value?.workflow_status === 'ready_for_dietitian_review' &&
        Date.now() - new Date(entry.value?.submitted_at || 0).getTime() < 15 * 60 * 1000
      ))
      .sort((a, b) => b.metadata.mtimeMs - a.metadata.mtimeMs)[0]?.value;
    if (reusable) {
      sendJson(response, 200, {
        status: 'submitted_for_dietitian_review',
        deduplicated: true,
        research_id: preference.research_id,
        workflow_status: reusable.workflow_status,
        patient_visible: false,
        patient_recipe_url: `/recipes?research_id=${encodeURIComponent(preference.research_id)}`,
      });
      return;
    }

    const n8nResponse = await fetch(preferenceWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(preference),
      signal: AbortSignal.timeout(180_000),
    });
    const responseText = await n8nResponse.text();
    let workflowResponse = {};
    try { workflowResponse = responseText ? JSON.parse(responseText) : {}; } catch {}
    if (!n8nResponse.ok) {
      sendJson(response, 502, {
        status: 'error',
        message: 'Recipe generation workflow returned an error.',
        workflow_status: n8nResponse.status,
      });
      return;
    }

    const submittedAt = new Date().toISOString();
    const submissionId = randomUUID();
    const submission = {
      submission_id: submissionId,
      research_id: preference.research_id,
      selected_candidate_ids: preference.selected_candidate_ids,
      fingerprint,
      submitted_at: submittedAt,
      workflow_status: cleanText(workflowResponse.status, 120) || 'requires_manual_review',
      validation_summary: workflowResponse.validation_summary || {},
      generation_attempts: Number(workflowResponse.generation_attempts || 0),
      patient_visible: false,
    };
    await mkdir(patientPreferenceLogDir, { recursive: true });
    await writeFile(
      join(patientPreferenceLogDir, `${submittedAt.replace(/[:.]/g, '-')}-${submissionId}.json`),
      `${JSON.stringify(submission, null, 2)}\n`,
      { flag: 'wx', mode: 0o600 },
    );
    sendJson(response, 200, {
      status: 'submitted_for_dietitian_review',
      deduplicated: false,
      research_id: preference.research_id,
      workflow_status: submission.workflow_status,
      validation_summary: submission.validation_summary,
      patient_visible: false,
      patient_recipe_url: `/recipes?research_id=${encodeURIComponent(preference.research_id)}`,
    });
  } catch (error) {
    sendJson(response, 400, {
      status: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function handleReviewList(request, response, requestUrl) {
  if (!await requireReviewAuth(request, response)) return;
  try {
    const requestedLimit = Number(requestUrl.searchParams.get('limit') || 12);
    const limit = Math.min(25, Math.max(1, Number.isInteger(requestedLimit) ? requestedLimit : 12));
    const reviews = await loadReviewQueue(limit);
    sendJson(response, 200, {
      status: 'ok',
      patient_visible: false,
      clinical_approval: false,
      reviews: reviews.map(reviewSummary),
    });
  } catch (error) {
    sendJson(response, 500, {
      status: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function handleReviewDetail(request, response, reviewId) {
  if (!await requireReviewAuth(request, response)) return;
  if (!/^[A-Za-z0-9_.:-]{1,180}$/.test(reviewId)) {
    sendJson(response, 400, { status: 'error', message: 'Invalid review ID.' });
    return;
  }
  try {
    const reviews = await loadReviewQueue(25);
    const review = reviews.find((item) => item.review_id === reviewId);
    if (!review) {
      sendJson(response, 404, { status: 'error', message: 'Review not found.' });
      return;
    }
    sendJson(response, 200, { status: 'ok', review });
  } catch (error) {
    sendJson(response, 500, {
      status: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function handleReviewDecision(request, response) {
  if (!await requireReviewAuth(request, response, true)) return;
  try {
    const body = await readJsonRequest(request);
    const reviewId = cleanText(body.review_id, 180);
    const recipeId = cleanText(body.recipe_id, 100) || null;
    const decision = cleanText(body.decision, 80);
    const note = cleanText(body.note, 1000);
    if (!/^[A-Za-z0-9_.:-]{1,180}$/.test(reviewId)) {
      sendJson(response, 400, { status: 'error', message: 'Invalid review ID.' });
      return;
    }
    if (!REVIEW_DECISIONS.has(decision)) {
      sendJson(response, 400, { status: 'error', message: 'Invalid review decision.' });
      return;
    }

    const reviews = await loadReviewQueue(25);
    const review = reviews.find((item) => item.review_id === reviewId);
    if (!review) {
      sendJson(response, 404, { status: 'error', message: 'Review not found.' });
      return;
    }
    if (recipeId && !review.recipes.some((item) => item.recipe.recipe_id === recipeId)) {
      sendJson(response, 400, { status: 'error', message: 'Recipe is not part of this review.' });
      return;
    }
    if ((decision === 'request_changes' || decision === 'reject_draft') && !note) {
      sendJson(response, 400, { status: 'error', message: 'A short note is required.' });
      return;
    }

    const recordedAt = new Date().toISOString();
    const decisionId = randomUUID();
    const record = {
      decision_id: decisionId,
      review_id: reviewId,
      recipe_id: recipeId,
      research_id: review.research_id,
      decision,
      note,
      recorded_at: recordedAt,
      scope: 'internal_draft_review_only',
      patient_visible: false,
      clinical_approval: false,
    };
    await mkdir(dietitianReviewLogDir, { recursive: true });
    const fileName = `${recordedAt.replace(/[:.]/g, '-')}-${decisionId}.json`;
    await writeFile(
      join(dietitianReviewLogDir, fileName),
      `${JSON.stringify(record, null, 2)}\n`,
      { flag: 'wx', mode: 0o600 },
    );
    sendJson(response, 201, {
      status: 'recorded_for_internal_review',
      decision: normalizeReviewDecision(record),
      lifecycle: decision === 'accept_draft_for_clinical_review'
        ? 'accepted_for_release'
        : decision === 'request_changes'
          ? 'changes_requested'
          : 'rejected',
    });
  } catch (error) {
    sendJson(response, 500, {
      status: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function handleReviewRelease(request, response) {
  if (!await requireReviewAuth(request, response, true)) return;
  try {
    const body = await readJsonRequest(request);
    const reviewId = cleanText(body.review_id, 180);
    if (!/^[A-Za-z0-9_.:-]{1,180}$/.test(reviewId)) {
      sendJson(response, 400, { status: 'error', message: 'Invalid review ID.' });
      return;
    }
    const reviews = await loadReviewQueue(25);
    const review = reviews.find((item) => item.review_id === reviewId);
    if (!review) {
      sendJson(response, 404, { status: 'error', message: 'Review not found.' });
      return;
    }
    if (review.latest_publication) {
      sendJson(response, 200, {
        status: 'already_published',
        publication: review.latest_publication,
        patient_recipe_url: `/recipes?research_id=${encodeURIComponent(review.research_id)}`,
      });
      return;
    }
    const publication = buildPublicationRecord(review, body);
    await mkdir(patientPublicationLogDir, { recursive: true });
    await writeFile(
      join(patientPublicationLogDir, `${publication.published_at.replace(/[:.]/g, '-')}-${publication.publication_id}.json`),
      `${JSON.stringify(publication, null, 2)}\n`,
      { flag: 'wx', mode: 0o600 },
    );
    sendJson(response, 201, {
      status: 'published_to_patient_preview',
      publication: normalizePublicationSummary(publication),
      patient_recipe_url: `/recipes?research_id=${encodeURIComponent(review.research_id)}`,
    });
  } catch (error) {
    sendJson(response, 400, {
      status: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function handlePatientRecipeStatus(response, researchId) {
  if (!researchId || !/^[A-Za-z0-9._:-]{1,128}$/.test(researchId)) {
    sendJson(response, 400, { status: 'error', message: 'Invalid research ID.' });
    return;
  }
  try {
    const [publications, submissions] = await Promise.all([
      readJsonFiles(patientPublicationLogDir),
      readJsonFiles(patientPreferenceLogDir),
    ]);
    const published = publications
      .filter((entry) => entry.value?.research_id === researchId)
      .sort((a, b) => b.metadata.mtimeMs - a.metadata.mtimeMs)
      .map((entry) => patientPublicationView(entry.value))
      .find(Boolean);
    if (published) {
      sendJson(response, 200, { status: 'published', recipe: published });
      return;
    }
    const latestSubmission = submissions
      .filter((entry) => entry.value?.research_id === researchId)
      .sort((a, b) => b.metadata.mtimeMs - a.metadata.mtimeMs)[0]?.value;
    sendJson(response, 200, latestSubmission
      ? {
        status: 'pending_review',
        research_id: researchId,
        workflow_status: cleanText(latestSubmission.workflow_status, 120),
        submitted_at: cleanText(latestSubmission.submitted_at, 80),
        poll_after_seconds: 10,
      }
      : { status: 'not_found', research_id: researchId });
  } catch (error) {
    sendJson(response, 500, {
      status: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function serveStatic(request, response, requestedPathname) {
  const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
  const pathname = requestedPathname || (url.pathname === '/' ? '/index.html' : url.pathname);
  const filePath = resolve(root, pathname.replace(/^\/+/, ''));
  const typeByExt = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
  };

  try {
    if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) {
      response.writeHead(403, securityHeaders('text/plain; charset=utf-8'));
      response.end('Forbidden');
      return;
    }
    const content = await readFile(filePath);
    response.writeHead(200, {
      ...securityHeaders(typeByExt[extname(filePath)] || 'application/octet-stream'),
    });
    response.end(request.method === 'HEAD' ? undefined : content);
  } catch (error) {
    console.error('Static file read failed', {
      pathname,
      code: error instanceof Error && 'code' in error ? error.code : 'unknown',
    });
    response.writeHead(404, securityHeaders('text/plain; charset=utf-8'));
    response.end('Not found');
  }
}

const server = createServer(async (request, response) => {
  const requestUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);

  if (request.method === 'GET' && requestUrl.pathname === '/api/public-config') {
    sendJson(response, 200, {
      must_screening_enabled: mustScreeningEnabled,
      must_permission_required: true,
    });
    return;
  }

  if (request.method === 'POST' && requestUrl.pathname === '/api/patient-intake') {
    await handlePatientIntake(request, response);
    return;
  }

  if (request.method === 'POST' && requestUrl.pathname === '/api/patient-preference') {
    await handlePatientPreference(request, response);
    return;
  }

  if (request.method === 'GET' && requestUrl.pathname === '/api/dietitian/auth/status') {
    await handleReviewAuthStatus(request, response);
    return;
  }

  if (request.method === 'POST' && requestUrl.pathname === '/api/dietitian/auth/setup') {
    await handleReviewAuthSetup(request, response);
    return;
  }

  if (request.method === 'POST' && requestUrl.pathname === '/api/dietitian/auth/login') {
    await handleReviewAuthLogin(request, response);
    return;
  }

  if (request.method === 'POST' && requestUrl.pathname === '/api/dietitian/auth/logout') {
    await handleReviewAuthLogout(request, response);
    return;
  }

  if (request.method === 'GET' && requestUrl.pathname === '/api/dietitian/reviews') {
    await handleReviewList(request, response, requestUrl);
    return;
  }

  const reviewDetailMatch = requestUrl.pathname.match(/^\/api\/dietitian\/reviews\/([A-Za-z0-9_.:-]+)$/);
  if (request.method === 'GET' && reviewDetailMatch) {
    await handleReviewDetail(request, response, reviewDetailMatch[1]);
    return;
  }

  if (request.method === 'POST' && requestUrl.pathname === '/api/dietitian/reviews/decision') {
    await handleReviewDecision(request, response);
    return;
  }


  if (request.method === 'POST' && requestUrl.pathname === '/api/dietitian/reviews/release') {
    await handleReviewRelease(request, response);
    return;
  }

  const patientRecipeMatch = requestUrl.pathname.match(/^\/api\/patient\/recipes\/([A-Za-z0-9_.:-]+)$/);
  if (request.method === 'GET' && patientRecipeMatch) {
    await handlePatientRecipeStatus(response, patientRecipeMatch[1]);
    return;
  }

  if (request.method === 'GET' || request.method === 'HEAD') {
    if ((requestUrl.pathname === '/review' || requestUrl.pathname === '/review.html') && !isLoopbackRequest(request)) {
      response.writeHead(403, securityHeaders('text/plain; charset=utf-8'));
      response.end('Local access only.');
      return;
    }
    const staticAlias = requestUrl.pathname === '/review'
      ? '/review.html'
      : requestUrl.pathname === '/recipes'
        ? '/recipes.html'
        : undefined;
    await serveStatic(request, response, staticAlias);
    return;
  }

  response.writeHead(405, {
    ...securityHeaders('text/plain; charset=utf-8'),
    Allow: 'GET, HEAD, POST',
  });
  response.end();
});

server.listen(port, host, () => {
  console.log(`Patient portal ready: http://localhost:${port}`);
  console.log(`Patient portal binding: ${host}:${port}`);
  console.log(`n8n webhook: ${webhookUrl}`);
  console.log(`n8n preference webhook: ${preferenceWebhookUrl}`);
});
