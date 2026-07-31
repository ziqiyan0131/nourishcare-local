import { readFile } from 'node:fs/promises';

export async function loadIngredientLibrary(path) {
  const parsed = JSON.parse(await readFile(path, 'utf8'));
  if (!Array.isArray(parsed?.items)) throw new Error('Ingredient library must contain an items array.');
  return parsed;
}

function resolveIngredientByStatuses(library, { canonicalName, preparationState } = {}, statuses) {
  const name = String(canonicalName || '').trim().toLowerCase();
  const state = String(preparationState || '').trim().toLowerCase();
  if (!name) throw new Error('canonicalName is required.');

  const matches = library.items.filter((item) => {
    const itemName = String(item.canonical_name || '').trim().toLowerCase();
    const aliases = (item.aliases || []).map((alias) => String(alias).trim().toLowerCase());
    const itemState = String(item.preparation_state || '').trim().toLowerCase();
    return (itemName === name || aliases.includes(name)) && (!state || itemState === state);
  });

  const accepted = matches.filter(
    (item) => statuses.includes(item.review_status) && Number.isSafeInteger(Number(item.fdc_id)),
  );
  if (accepted.length === 1) return { status: `${statuses[0]}_match`, item: accepted[0] };
  if (accepted.length > 1) return { status: 'ambiguous', candidates: accepted };
  return { status: matches.length ? 'requires_review' : 'not_found', candidates: matches };
}

export function resolveApprovedIngredient(library, descriptor = {}) {
  const result = resolveIngredientByStatuses(library, descriptor, ['approved']);
  return result.status === 'approved_match' ? result : result;
}

export function resolvePrecisionVerifiedIngredient(library, descriptor = {}) {
  const state = String(descriptor?.preparationState || '').trim();
  if (!state) {
    const name = String(descriptor?.canonicalName || '').trim().toLowerCase();
    if (!name) throw new Error('canonicalName is required.');
    const candidates = library.items.filter((item) => {
      const itemName = String(item.canonical_name || '').trim().toLowerCase();
      const aliases = (item.aliases || []).map((alias) => String(alias).trim().toLowerCase());
      return (itemName === name || aliases.includes(name))
        && item.review_status === 'precision_verified';
    });
    return { status: 'requires_preparation_state', candidates };
  }
  return resolveIngredientByStatuses(library, descriptor, ['precision_verified']);
}
