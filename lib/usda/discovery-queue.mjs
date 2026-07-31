import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export function normalizeDiscoveryIngredient(value) {
  const ingredient = String(value || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  if (!ingredient || !/^[A-Za-z][A-Za-z0-9 ,.'()/-]*$/.test(ingredient)) return null;
  return ingredient.toLowerCase();
}

export async function enqueueDiscoveryIngredient(queueDir, ingredient, source = 'flavor_card_shadow') {
  const normalized = normalizeDiscoveryIngredient(ingredient);
  if (!queueDir || !normalized) return null;
  await mkdir(queueDir, { recursive: true });
  const createdAt = new Date().toISOString();
  const filename = `${createdAt.replace(/[:.]/g, '-')}-${randomUUID()}.json`;
  const event = {
    schema_version: '1.0.0',
    event_type: 'ingredient_reference_discovery_requested',
    created_at: createdAt,
    ingredient: normalized,
    ingredient_key: normalized,
    source: String(source || 'flavor_card_shadow').slice(0, 80),
  };
  const path = join(queueDir, filename);
  await writeFile(path, `${JSON.stringify(event, null, 2)}\n`, { flag: 'wx' });
  return { path, event };
}
