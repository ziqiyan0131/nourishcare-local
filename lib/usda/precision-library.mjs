export function selectMostCompletePrecisionLibrary(libraries) {
  if (!Array.isArray(libraries) || libraries.length === 0) {
    return { schema_version: '1.0.0', items: [] };
  }

  return libraries.reduce((best, candidate) => {
    const bestCount = Array.isArray(best?.items) ? best.items.length : 0;
    const candidateCount = Array.isArray(candidate?.items) ? candidate.items.length : 0;
    return candidateCount >= bestCount ? candidate : best;
  });
}
