const lookupForm = document.querySelector('#lookupForm');
const researchIdInput = document.querySelector('#researchId');
const statusCard = document.querySelector('#statusCard');
const recipeView = document.querySelector('#recipeView');
let pollTimer = null;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;',
  }[character]));
}

function number(value, digits = 1) {
  return Number.isFinite(value)
    ? new Intl.NumberFormat('en-US', { maximumFractionDigits: digits }).format(value)
    : '—';
}

function ingredientAmount(ingredient) {
  const grams = `${number(ingredient.grams)} g`;
  return ingredient.household_measure?.label
    ? `≈ ${escapeHtml(ingredient.household_measure.label)} (${grams})`
    : grams;
}

function showStatus(title, message, icon = '…') {
  recipeView.hidden = true;
  statusCard.hidden = false;
  statusCard.innerHTML = `<span class="status-icon">${escapeHtml(icon)}</span><div><strong>${escapeHtml(title)}</strong><p>${escapeHtml(message)}</p></div>`;
}

function renderRecipe(publication) {
  if (pollTimer) window.clearTimeout(pollTimer);
  statusCard.hidden = true;
  recipeView.hidden = false;
  const recipe = publication.recipe || {};
  const nutrition = publication.nutrition_per_serving || {};
  recipeView.innerHTML = `
    <header class="recipe-header">
      <p class="eyebrow">Released by your care-team reviewer</p>
      <h2>${escapeHtml(recipe.title)}</h2>
      <p>${escapeHtml(recipe.meal_type)} · ${number(recipe.servings, 0)} servings · version ${number(publication.version, 0)}</p>
      <p class="care-note"><strong>Care-team note:</strong> ${escapeHtml(publication.release_note)}</p>
    </header>
    <section class="nutrition-strip" aria-label="Nutrition per serving">
      <div><strong>${number(nutrition.energy_kcal, 0)}</strong><small>kcal per serving</small></div>
      <div><strong>${number(nutrition.protein_g)} g</strong><small>protein per serving</small></div>
      <div><strong>${number(nutrition.sodium_mg, 0)} mg</strong><small>sodium per serving</small></div>
    </section>
    <div class="recipe-content">
      <section><h3>Ingredients</h3><ul class="ingredient-list">${(recipe.ingredients || []).map((ingredient) => `<li><span>${escapeHtml(ingredient.display_name)}${ingredient.preparation_state ? `<small>${escapeHtml(ingredient.preparation_state)}</small>` : ''}</span><strong>${ingredientAmount(ingredient)}</strong></li>`).join('')}</ul></section>
      <section><h3>Method</h3><ol class="steps-list">${(recipe.steps || []).map((step) => `<li>${escapeHtml(step)}</li>`).join('')}</ol></section>
    </div>
    <p class="disclaimer">Use this local prototype recipe only with the guidance of your care team. Contact them if your fluid, sodium, potassium, allergy, or other nutrition instructions have changed.</p>`;
}

async function checkStatus(researchId, allowPolling = true) {
  if (pollTimer) window.clearTimeout(pollTimer);
  showStatus('Checking your recipe', 'Looking for the latest care-team reviewed version.');
  try {
    const response = await fetch(`/api/patient/recipes/${encodeURIComponent(researchId)}`, { cache: 'no-store' });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.message || 'Recipe status is unavailable.');
    if (payload.status === 'published') {
      renderRecipe(payload.recipe);
      return;
    }
    if (payload.status === 'pending_review') {
      showStatus('Care-team review in progress', 'Your recipe drafts are being reviewed. This page will check again automatically.', '✓');
      if (allowPolling) pollTimer = window.setTimeout(() => checkStatus(researchId, true), Number(payload.poll_after_seconds || 10) * 1000);
      return;
    }
    showStatus('No recipe request found', 'Check the patient or study ID, or submit your Flavor Card choices first.', '—');
  } catch (error) {
    showStatus('Could not check right now', error instanceof Error ? error.message : String(error), '!');
  }
}

lookupForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const researchId = researchIdInput.value.trim();
  if (!researchId) return;
  window.history.replaceState({}, '', `/recipes?research_id=${encodeURIComponent(researchId)}`);
  checkStatus(researchId);
});

const initialResearchId = new URLSearchParams(window.location.search).get('research_id') || '';
if (initialResearchId) {
  researchIdInput.value = initialResearchId;
  checkStatus(initialResearchId);
}
