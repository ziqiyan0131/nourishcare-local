const queueList = document.querySelector('#queueList');
const queueFilters = document.querySelector('#queueFilters');
const refreshButton = document.querySelector('#refreshQueue');
const loadingState = document.querySelector('#loadingState');
const emptyState = document.querySelector('#emptyState');
const errorState = document.querySelector('#errorState');
const errorMessage = document.querySelector('#errorMessage');
const reviewView = document.querySelector('#reviewView');
const recipeTabs = document.querySelector('#recipeTabs');
const recipePanel = document.querySelector('#recipePanel');
const decisionDialog = document.querySelector('#decisionDialog');
const decisionForm = document.querySelector('#decisionForm');
const decisionNote = document.querySelector('#decisionNote');
const decisionTitle = document.querySelector('#decisionTitle');
const decisionContext = document.querySelector('#decisionContext');
const noteRequirement = document.querySelector('#noteRequirement');
const submitDecision = document.querySelector('#submitDecision');
const reviewDecisionButtons = document.querySelector('#reviewDecisionButtons');
const releaseRecipeButton = document.querySelector('#releaseRecipe');
const patientRecipeLink = document.querySelector('#patientRecipeLink');
const releaseDialog = document.querySelector('#releaseDialog');
const releaseForm = document.querySelector('#releaseForm');
const releaseNote = document.querySelector('#releaseNote');
const releaseAttestation = document.querySelector('#releaseAttestation');
const releaseContext = document.querySelector('#releaseContext');
const submitRelease = document.querySelector('#submitRelease');
const toast = document.querySelector('#toast');
const authGate = document.querySelector('#authGate');
const reviewApp = document.querySelector('#reviewApp');
const authForm = document.querySelector('#authForm');
const authTitle = document.querySelector('#authTitle');
const authDescription = document.querySelector('#authDescription');
const reviewPassword = document.querySelector('#reviewPassword');
const confirmReviewPassword = document.querySelector('#confirmReviewPassword');
const confirmPasswordLabel = document.querySelector('#confirmPasswordLabel');
const passwordGuidance = document.querySelector('#passwordGuidance');
const authError = document.querySelector('#authError');
const submitAuth = document.querySelector('#submitAuth');
const signOutReview = document.querySelector('#signOutReview');

const state = {
  reviews: [],
  activeReview: null,
  activeRecipeIndex: 0,
  pendingDecision: null,
  queueFilter: 'ready',
  authMode: 'login',
  csrfToken: '',
};

const nutrientLabels = {
  potassium_mg: ['Potassium', 'mg'],
  carbohydrate_g: ['Carbohydrate', 'g'],
  fiber_g: ['Fiber', 'g'],
  total_fat_g: ['Total fat', 'g'],
  saturated_fat_g: ['Saturated fat', 'g'],
};

const decisionCopy = {
  accept_draft_for_clinical_review: {
    title: 'Accept for release review',
    button: 'Record acceptance',
    required: false,
  },
  request_changes: {
    title: 'Request changes',
    button: 'Record change request',
    required: true,
  },
  reject_draft: {
    title: 'Reject draft',
    button: 'Record rejection',
    required: true,
  },
};

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function formatNumber(value, maximumFractionDigits = 1) {
  if (!Number.isFinite(value)) return '—';
  return new Intl.NumberFormat('en-US', { maximumFractionDigits }).format(value);
}

function formatDate(value, short = false) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unknown time';
  return new Intl.DateTimeFormat('en-US', short
    ? { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }
    : { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function statusLabel(value) {
  const labels = {
    ready_for_review: 'Ready for review',
    accepted_for_release: 'Release confirmation needed',
    changes_requested: 'Changes requested',
    rejected: 'Rejected',
    published: 'Published to patient preview',
    generation_failed: 'Generation failed · archived',
  };
  return labels[value] || String(value || 'Unavailable').replaceAll('_', ' ');
}

function decisionLabel(value) {
  return decisionCopy[value]?.title || String(value || '').replaceAll('_', ' ');
}

function normalizeIssue(value) {
  if (value && typeof value === 'object') {
    return {
      code: String(value.code || 'review_issue'),
      path: String(value.path || ''),
      message: String(value.message || 'Review attention is required.'),
    };
  }
  return { code: 'review_issue', path: '', message: String(value || '') };
}

function issueLabel(code) {
  return String(code || 'review_issue')
    .replaceAll('_', ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function screeningLabel(value) {
  const labels = {
    scored: 'Scored',
    incomplete: 'Incomplete · review needed',
    requires_dietitian_assessment: 'Weight interpretation needed',
    not_available: 'Not available',
    low: 'Low risk',
    medium: 'Medium risk',
    high: 'High risk',
    routine: 'Routine',
    attention: 'Attention',
    yes: 'Yes',
    no: 'No',
    not_sure: 'Not sure',
    unplanned: 'Unplanned',
    planned: 'Planned',
    none: 'No weight loss',
  };
  return labels[value] || String(value || 'Unavailable').replaceAll('_', ' ');
}

function screeningLimitationLabel(value) {
  const labels = {
    screening_not_submitted: 'Screening was not submitted.',
    missing_height: 'Height was not reported.',
    missing_current_weight: 'Current weight was not reported.',
    missing_previous_weight_for_unplanned_loss: 'Previous weight is missing for reported unplanned loss.',
    weight_loss_intent_unknown: 'Whether weight loss was unplanned is unknown.',
    acute_intake_status_unknown: 'Acute illness and intake status is unknown.',
    ascites_may_confound_weight_and_bmi: 'Ascites may make weight and BMI unreliable.',
    edema_may_confound_weight_and_bmi: 'Edema may make weight and BMI unreliable.',
    fluid_status_unknown: 'Fluid-retention status is not fully known.',
  };
  return labels[value] || String(value || '').replaceAll('_', ' ');
}

function reportedMeasure(value) {
  return Number.isFinite(value?.value) && value?.unit
    ? `${formatNumber(value.value)} ${String(value.unit)}`
    : 'Not reported';
}

function renderScreeningReview(review) {
  const section = document.querySelector('#screeningReview');
  const body = document.querySelector('#screeningReviewBody');
  const priority = document.querySelector('#screeningPriority');
  const screening = review.malnutrition_screening || {};
  if (!section || !body || !priority || screening.status === 'not_available') {
    if (section) section.hidden = true;
    return;
  }
  const metrics = screening.normalized_metrics || {};
  const components = screening.component_scores || {};
  const reported = screening.reported_values || {};
  const fluidStatus = reported.fluid_status || {};
  section.hidden = false;
  priority.textContent = screening.risk
    ? screeningLabel(screening.risk)
    : screeningLabel(screening.review_priority);
  priority.classList.toggle('fail', screening.review_priority === 'high');
  body.innerHTML = `
    <div class="screening-metrics">
      <div><strong>${formatNumber(metrics.bmi)}</strong><small>BMI · component ${formatNumber(components.bmi, 0)}</small></div>
      <div><strong>${Number.isFinite(metrics.unplanned_weight_loss_percent) ? `${formatNumber(metrics.unplanned_weight_loss_percent)}%` : '—'}</strong><small>Weight loss · component ${formatNumber(components.weight_loss, 0)}</small></div>
      <div><strong>${formatNumber(components.acute_disease, 0)}</strong><small>Acute disease component</small></div>
      <div><strong>${Number.isFinite(screening.total_score) ? formatNumber(screening.total_score, 0) : '—'}</strong><small>MUST total · ${escapeHtml(screeningLabel(screening.status))}</small></div>
    </div>
    <dl class="screening-reported">
      <div><dt>Reported height</dt><dd>${escapeHtml(reportedMeasure(reported.height))}</dd></div>
      <div><dt>Current weight</dt><dd>${escapeHtml(reportedMeasure(reported.current_weight))}</dd></div>
      <div><dt>3–6 month weight</dt><dd>${escapeHtml(reportedMeasure(reported.previous_weight_3_6_months))}</dd></div>
      <div><dt>Weight-loss intent</dt><dd>${escapeHtml(screeningLabel(reported.weight_loss_intent))}</dd></div>
      <div><dt>Acute illness / &gt;5 days minimal intake</dt><dd>${escapeHtml(screeningLabel(reported.acute_no_intake_over_5_days))}</dd></div>
      <div><dt>Ascites / edema</dt><dd>${escapeHtml(screeningLabel(fluidStatus.ascites))} / ${escapeHtml(screeningLabel(fluidStatus.edema))}</dd></div>
    </dl>
    <p class="screening-version">${escapeHtml(screening.tool || 'MUST')} · calculation ${escapeHtml(screening.calculation_version || 'version unavailable')}</p>
    ${(screening.limitations || []).length
      ? `<p class="screening-limitations">${(screening.limitations || []).map(screeningLimitationLabel).map(escapeHtml).join(' ')}</p>`
      : ''}`;
}

function showState(name, message = '') {
  loadingState.hidden = name !== 'loading';
  emptyState.hidden = name !== 'empty';
  errorState.hidden = name !== 'error';
  reviewView.hidden = name !== 'review';
  if (message) errorMessage.textContent = message;
}

function showToast(message) {
  toast.textContent = message;
  toast.hidden = false;
  window.setTimeout(() => { toast.hidden = true; }, 3200);
}

function renderQueue() {
  const counts = state.reviews.reduce((result, review) => {
    result[review.bucket] = (result[review.bucket] || 0) + 1;
    return result;
  }, { ready: 0, completed: 0, archive: 0 });
  document.querySelector('#readyCount').textContent = counts.ready;
  document.querySelector('#completedCount').textContent = counts.completed;
  document.querySelector('#archiveCount').textContent = counts.archive;
  queueFilters.querySelectorAll('[data-queue-filter]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.queueFilter === state.queueFilter));
  });
  const visibleReviews = state.reviews.filter((review) => review.bucket === state.queueFilter);
  queueList.innerHTML = visibleReviews.map((review) => {
    const active = review.review_id === state.activeReview?.review_id;
    const passed = review.summary?.passing_recipes || 0;
    const total = review.summary?.evaluated_recipes || review.summary?.received_recipes || 0;
    const priority = review.malnutrition_screening?.review_priority || 'routine';
    return `
      <button class="queue-item${active ? ' active' : ''}" type="button" data-review-id="${escapeHtml(review.review_id)}" aria-pressed="${active}">
        <span class="queue-item-row">
          <span class="queue-id">${escapeHtml(review.research_id || 'Deidentified review')}</span>
          <span class="queue-dot${priority === 'high' ? ' priority-high' : priority === 'attention' ? ' priority-attention' : passed > 0 && passed === total ? ' pass' : ''}" aria-hidden="true"></span>
        </span>
        <span class="queue-item-row">
          <span class="queue-stats">${priority !== 'routine' ? `${escapeHtml(screeningLabel(priority))} · ` : ''}${escapeHtml(statusLabel(review.lifecycle))}${total ? ` · ${passed}/${total} passed` : ''}</span>
          <span class="queue-time">${escapeHtml(formatDate(review.evaluated_at, true))}</span>
      </button>`;
  }).join('') || `<p class="queue-empty">No ${escapeHtml(state.queueFilter)} items. Use another filter to view preserved history.</p>`;
}

function renderReviewHeader(review) {
  const status = document.querySelector('#reviewStatus');
  document.querySelector('#researchId').textContent = review.research_id || 'Deidentified review';
  status.textContent = statusLabel(review.lifecycle);
  status.classList.toggle('fail', ['generation_failed', 'changes_requested', 'rejected'].includes(review.lifecycle));
  document.querySelector('#reviewMeta').textContent = `${formatDate(review.evaluated_at)} · ${review.generation?.model || 'Model unavailable'} · ${review.recipes.length} drafts`;
  document.querySelector('#passingCount').textContent = `${review.summary.passing_recipes}/${review.summary.evaluated_recipes}`;
  document.querySelector('#hardFailCount').textContent = formatNumber(review.summary.hard_fail_count, 0);
  document.querySelector('#profileCount').textContent = formatNumber(review.summary.reference_profiles_available, 0);
  document.querySelector('#attemptCount').textContent = formatNumber(review.generation?.attempt, 0);

  const decisionNotice = document.querySelector('#decisionNotice');
  if (review.latest_publication) {
    decisionNotice.hidden = false;
    decisionNotice.innerHTML = `<strong>Patient preview published:</strong> ${escapeHtml(review.latest_publication.recipe_title)} · ${escapeHtml(formatDate(review.latest_publication.published_at))}`;
  } else if (review.latest_decision) {
    decisionNotice.hidden = false;
    decisionNotice.innerHTML = `<strong>Latest decision:</strong> ${escapeHtml(decisionLabel(review.latest_decision.decision))}${review.latest_decision.recipe_id ? ` for ${escapeHtml(review.latest_decision.recipe_id)}` : ''} · ${escapeHtml(formatDate(review.latest_decision.recorded_at))}${review.latest_decision.note ? `<br>${escapeHtml(review.latest_decision.note)}` : ''}`;
  } else {
    decisionNotice.hidden = true;
  }

const globalIssues = document.querySelector('#globalIssues');
  const issues = [...(review.global_issues || []), ...(review.revision_feedback || [])]
    .map(normalizeIssue)
    .filter((issue) => issue.message);
  const uniqueIssues = [...new Map(
    issues.map((issue) => [`${issue.code}|${issue.path}|${issue.message}`, issue]),
  ).values()];
  globalIssues.hidden = uniqueIssues.length === 0;
  globalIssues.innerHTML = uniqueIssues.length
    ? `<strong>Review attention</strong><ul class="issue-list">${uniqueIssues.map((issue) => `<li><span>${escapeHtml(issueLabel(issue.code))}</span>${escapeHtml(issue.message)}${issue.path ? ` <code>${escapeHtml(issue.path)}</code>` : ''}</li>`).join('')}</ul>`
    : '';
  renderScreeningReview(review);
}

function renderReviewActions(review) {
  const hasRecipe = Boolean(review.recipes?.[state.activeRecipeIndex]?.recipe);
  reviewDecisionButtons.hidden = !hasRecipe || review.lifecycle !== 'ready_for_review';
  releaseRecipeButton.hidden = !hasRecipe || review.lifecycle !== 'accepted_for_release';
  patientRecipeLink.hidden = review.lifecycle !== 'published';
  patientRecipeLink.href = review.lifecycle === 'published'
    ? `/recipes?research_id=${encodeURIComponent(review.research_id)}`
    : '#';
}

function renderRecipeTabs() {
  const recipes = state.activeReview?.recipes || [];
  recipeTabs.innerHTML = recipes.map((item, index) => `
    <button class="recipe-tab" type="button" role="tab" data-recipe-index="${index}" aria-selected="${index === state.activeRecipeIndex}">
      ${index + 1}. ${escapeHtml(item.recipe.title || item.recipe.recipe_id)}
    </button>`).join('');
}

function targetText(target) {
  if (Number.isFinite(target?.min) && Number.isFinite(target?.max)) return `${formatNumber(target.min)}–${formatNumber(target.max)}`;
  if (Number.isFinite(target?.min)) return `≥ ${formatNumber(target.min)}`;
  if (Number.isFinite(target?.max)) return `≤ ${formatNumber(target.max)}`;
  return '—';
}

function renderRecipe() {
  const item = state.activeReview?.recipes?.[state.activeRecipeIndex];
  if (!item) {
    recipePanel.innerHTML = '<div class="state-card"><div><strong>No evaluated recipe in this packet</strong><p>Review the workflow issue summary above.</p></div></div>';
    return;
  }
  const recipe = item.recipe;
  const nutrition = item.nutrition?.per_serving || {};
  const issues = [...(item.hard_fails || []), ...(item.soft_flags || [])]
    .map(normalizeIssue)
    .filter((issue) => issue.message);
  const ingredients = (recipe.ingredients || []).map((ingredient) => `
    <div class="ingredient-row">
      <span><strong>${escapeHtml(ingredient.display_name || ingredient.canonical_name)}</strong><small>${escapeHtml(ingredient.preparation_state)} · FDC ${escapeHtml(ingredient.fdc_id ?? '—')}</small></span>
      <span>${formatNumber(ingredient.grams)} g${ingredient.household_measure?.label ? ` · ≈ ${escapeHtml(ingredient.household_measure.label)}<small>USDA FoodData Central portion</small>` : ''}</span>
    </div>`).join('');
  const steps = (recipe.steps || []).map((step) => `<li>${escapeHtml(step)}</li>`).join('');
  const targets = (item.target_checks || []).map((check) => `
    <div class="target-row">
      <span>${escapeHtml(check.nutrient.replaceAll('_', ' '))} · target ${escapeHtml(targetText(check.target))}</span>
      <span class="target-value ${check.status === 'within_target' ? 'target-status' : 'target-status fail'}">${formatNumber(check.actual)} ${escapeHtml(check.unit.toLowerCase())}</span>
    </div>`).join('');
  const secondary = Object.entries(nutrientLabels).map(([key, [label, unit]]) => `
    <div><span>${escapeHtml(label)}</span><strong>${formatNumber(nutrition[key])} ${unit}</strong></div>`).join('');

  recipePanel.innerHTML = `
    <div class="recipe-titlebar">
      <div><h3>${escapeHtml(recipe.title)}</h3><p>${escapeHtml(recipe.meal_type)} · ${formatNumber(recipe.servings, 0)} servings · ${recipe.ingredients.length} ingredients</p></div>
      <span class="pass-chip${item.passes ? '' : ' fail'}">${item.passes ? '✓ Passed deterministic QC' : 'Needs revision'}</span>
    </div>
    <div class="recipe-body">
      <div class="recipe-main">
        <section class="section-block"><h4 class="section-title">Ingredients</h4><div class="ingredient-list">${ingredients || '<p class="rationale">No ingredients available.</p>'}</div></section>
        <section class="section-block"><h4 class="section-title">Method</h4><ol class="steps-list">${steps || '<li>No preparation steps available.</li>'}</ol></section>
        ${recipe.rationale ? `<section class="section-block"><h4 class="section-title">Draft rationale</h4><p class="rationale">${escapeHtml(recipe.rationale)}</p></section>` : ''}
      </div>
      <aside class="recipe-side">
        <section class="section-block">
          <h4 class="section-title">Per serving</h4>
          <div class="primary-nutrition">
            <div class="nutrient-card"><strong>${formatNumber(nutrition.energy_kcal, 0)}</strong><small>kcal</small></div>
            <div class="nutrient-card"><strong>${formatNumber(nutrition.protein_g)} g</strong><small>protein</small></div>
            <div class="nutrient-card"><strong>${formatNumber(nutrition.sodium_mg, 0)} mg</strong><small>sodium</small></div>
          </div>
        </section>
        <section class="section-block"><h4 class="section-title">Target checks</h4><div class="target-list">${targets || '<p class="technical-line">No explicit targets supplied.</p>'}</div></section>
        <section class="section-block"><h4 class="section-title">Safety flags</h4>${issues.length ? `<div class="flag-list">${issues.map((issue) => `<div class="flag-item"><strong>${escapeHtml(issueLabel(issue.code))}</strong>${escapeHtml(issue.message)}${issue.path ? ` <code>${escapeHtml(issue.path)}</code>` : ''}</div>`).join('')}</div>` : '<div class="clean-check"><span>✓</span>No deterministic flags</div>'}</section>
        <details><summary>Additional nutrients</summary><div class="secondary-nutrients">${secondary}</div></details>
        <details><summary>Technical trace</summary><p class="technical-line">Recipe ID: ${escapeHtml(recipe.recipe_id)}</p><p class="technical-line">Calculation authority: local USDA code</p><p class="technical-line">Clinical approval: false · Patient visible: false</p></details>
      </aside>
    </div>`;
}

function renderActiveReview() {
  const review = state.activeReview;
  if (!review) return;
  renderQueue();
  renderReviewHeader(review);
  renderRecipeTabs();
  renderRecipe();
  renderReviewActions(review);
  showState('review');
}

function showAuth(configured, message = '') {
  state.authMode = configured ? 'login' : 'setup';
  state.csrfToken = '';
  authGate.hidden = false;
  reviewApp.hidden = true;
  signOutReview.hidden = true;
  authForm.hidden = false;
  authTitle.textContent = configured ? 'Unlock dietitian review' : 'Create reviewer password';
  authDescription.textContent = configured
    ? 'Enter the local reviewer password to open the protected review queue.'
    : 'First-time setup: create a password for this Mac before opening clinical review tools.';
  submitAuth.textContent = configured ? 'Unlock review' : 'Create password and continue';
  reviewPassword.autocomplete = configured ? 'current-password' : 'new-password';
  confirmPasswordLabel.hidden = configured;
  confirmReviewPassword.hidden = configured;
  confirmReviewPassword.required = !configured;
  passwordGuidance.textContent = configured
    ? 'Five failed attempts temporarily lock local login.'
    : 'Use 12–128 characters and at least three of: lowercase, uppercase, number, symbol.';
  authError.textContent = message;
  authError.hidden = !message;
  reviewPassword.value = '';
  confirmReviewPassword.value = '';
  reviewPassword.focus();
}

function showReviewApp(csrfToken) {
  state.csrfToken = csrfToken;
  authGate.hidden = true;
  reviewApp.hidden = false;
  signOutReview.hidden = false;
}

async function authorizedFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.method && options.method !== 'GET' && options.method !== 'HEAD') {
    headers.set('X-CSRF-Token', state.csrfToken);
  }
  const response = await fetch(url, { ...options, headers });
  if (response.status === 401) {
    showAuth(true, 'Your reviewer session expired. Please sign in again.');
  }
  return response;
}

async function initializeReviewerAccess() {
  try {
    const response = await fetch('/api/dietitian/auth/status', { cache: 'no-store' });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.message || 'Unable to check reviewer access.');
    if (!payload.authenticated) {
      showAuth(payload.configured);
      return;
    }
    showReviewApp(payload.csrf_token);
    await loadQueue();
  } catch (error) {
    showAuth(true, error instanceof Error ? error.message : String(error));
  }
}

async function fetchReview(reviewId) {
  const response = await authorizedFetch(`/api/dietitian/reviews/${encodeURIComponent(reviewId)}`, { cache: 'no-store' });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.message || 'Unable to load review.');
  state.activeReview = payload.review;
  const decidedRecipeIndex = payload.review.recipes.findIndex(
    (item) => item.recipe.recipe_id === payload.review.latest_decision?.recipe_id,
  );
  state.activeRecipeIndex = decidedRecipeIndex >= 0 ? decidedRecipeIndex : 0;
  renderActiveReview();
}

async function loadQueue(preferredReviewId = null) {
  showState('loading');
  refreshButton.disabled = true;
  try {
    const response = await authorizedFetch('/api/dietitian/reviews?limit=12', { cache: 'no-store' });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.message || 'Unable to load review queue.');
    state.reviews = payload.reviews || [];
    if (state.reviews.length === 0) {
      renderQueue();
      showState('empty');
      return;
    }
    const preferred = preferredReviewId
      ? state.reviews.find((item) => item.review_id === preferredReviewId)
      : null;
    const selected = preferred || state.reviews.find((item) => item.bucket === 'ready') || state.reviews[0];
    state.queueFilter = selected.bucket || 'ready';
    const reviewId = selected.review_id;
    await fetchReview(reviewId);
  } catch (error) {
    showState('error', error instanceof Error ? error.message : String(error));
  } finally {
    refreshButton.disabled = false;
  }
}

function openDecision(decision) {
  const copy = decisionCopy[decision];
  const recipe = state.activeReview?.recipes?.[state.activeRecipeIndex]?.recipe;
  if (!copy || !recipe) return;
  state.pendingDecision = decision;
  decisionTitle.textContent = copy.title;
  submitDecision.textContent = copy.button;
  decisionContext.textContent = `${recipe.title} · ${state.activeReview.research_id}`;
  noteRequirement.textContent = copy.required ? 'Required' : 'Optional';
  decisionNote.required = copy.required;
  decisionNote.value = '';
  decisionDialog.showModal();
  decisionNote.focus();
}

queueList.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-review-id]');
  if (!button || button.dataset.reviewId === state.activeReview?.review_id) return;
  showState('loading');
  try {
    await fetchReview(button.dataset.reviewId);
  } catch (error) {
    showState('error', error instanceof Error ? error.message : String(error));
  }
});

queueFilters.addEventListener('click', (event) => {
  const button = event.target.closest('[data-queue-filter]');
  if (!button) return;
  state.queueFilter = button.dataset.queueFilter;
  renderQueue();
});

recipeTabs.addEventListener('click', (event) => {
  const button = event.target.closest('[data-recipe-index]');
  if (!button) return;
  state.activeRecipeIndex = Number(button.dataset.recipeIndex);
  renderRecipeTabs();
  renderRecipe();
  renderReviewActions(state.activeReview);
});

reviewView.addEventListener('click', (event) => {
  const button = event.target.closest('[data-decision]');
  if (button) openDecision(button.dataset.decision);
});

refreshButton.addEventListener('click', () => loadQueue(state.activeReview?.review_id));
document.querySelector('#closeDialog').addEventListener('click', () => decisionDialog.close());
document.querySelector('#cancelDecision').addEventListener('click', () => decisionDialog.close());
document.querySelector('#closeReleaseDialog').addEventListener('click', () => releaseDialog.close());
document.querySelector('#cancelRelease').addEventListener('click', () => releaseDialog.close());

releaseRecipeButton.addEventListener('click', () => {
  const recipe = state.activeReview?.recipes?.[state.activeRecipeIndex]?.recipe;
  if (!recipe) return;
  releaseContext.textContent = `${recipe.title} · ${state.activeReview.research_id}`;
  releaseNote.value = '';
  releaseAttestation.checked = false;
  releaseDialog.showModal();
  releaseNote.focus();
});

decisionForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const recipe = state.activeReview?.recipes?.[state.activeRecipeIndex]?.recipe;
  if (!recipe || !state.pendingDecision) return;
  submitDecision.disabled = true;
  try {
    const response = await authorizedFetch('/api/dietitian/reviews/decision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        review_id: state.activeReview.review_id,
        recipe_id: recipe.recipe_id,
        decision: state.pendingDecision,
        note: decisionNote.value,
      }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.message || 'Unable to record decision.');
    decisionDialog.close();
    showToast('Internal review decision recorded.');
    await loadQueue(state.activeReview.review_id);
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  } finally {
    submitDecision.disabled = false;
  }
});

releaseForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const recipe = state.activeReview?.recipes?.[state.activeRecipeIndex]?.recipe;
  if (!recipe) return;
  submitRelease.disabled = true;
  try {
    const response = await authorizedFetch('/api/dietitian/reviews/release', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        review_id: state.activeReview.review_id,
        recipe_id: recipe.recipe_id,
        release_note: releaseNote.value,
        reviewer_attestation: releaseAttestation.checked,
      }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.message || 'Unable to publish patient preview.');
    releaseDialog.close();
    showToast('Patient recipe preview published.');
    await loadQueue(state.activeReview.review_id);
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  } finally {
    submitRelease.disabled = false;
  }
});

authForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  authError.hidden = true;
  if (state.authMode === 'setup' && reviewPassword.value !== confirmReviewPassword.value) {
    authError.textContent = 'Passwords do not match.';
    authError.hidden = false;
    return;
  }
  submitAuth.disabled = true;
  try {
    const endpoint = state.authMode === 'setup'
      ? '/api/dietitian/auth/setup'
      : '/api/dietitian/auth/login';
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: reviewPassword.value }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.message || 'Unable to unlock reviewer access.');
    showReviewApp(payload.csrf_token);
    await loadQueue();
  } catch (error) {
    authError.textContent = error instanceof Error ? error.message : String(error);
    authError.hidden = false;
    reviewPassword.select();
  } finally {
    submitAuth.disabled = false;
  }
});

signOutReview.addEventListener('click', async () => {
  try {
    await authorizedFetch('/api/dietitian/auth/logout', { method: 'POST' });
  } finally {
    showAuth(true);
  }
});

initializeReviewerAccess();
