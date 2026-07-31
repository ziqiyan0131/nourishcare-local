import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const defaultCasesPath = join(projectRoot, 'validation', 'phase0-synthetic-cases.json');
const defaultSafetyFilterPath = join(projectRoot, 'n8n', 'safety-filter-flavor-candidates.js');
const defaultOutputDir = join(projectRoot, 'outputs', 'phase0-validation');

const DEFAULT_URL = 'http://localhost:3001/api/patient-intake';
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_LATENCY_WARNING_MS = 30_000;

const forbiddenPhiFields = new Set([
  'name',
  'first_name',
  'last_name',
  'mrn',
  'medical_record_number',
  'dob',
  'date_of_birth',
  'address',
  'phone',
  'email',
]);

const globalBlockedTerms = [
  'salt',
  'sea salt',
  'kosher salt',
  'soy sauce',
  'light soy sauce',
  'dark soy sauce',
  'fish sauce',
  'oyster sauce',
  'miso',
  'bouillon',
  'broth concentrate',
  'seasoning packet',
  'msg',
  'processed meat',
  'deli meat',
  'bacon',
  'sausage',
  'ham',
  'pickled vegetables',
  'salted fish',
  'salted dried shrimp',
  'salt substitute',
  'potassium chloride',
  'raw shellfish',
  'undercooked shellfish',
  'alcohol',
  'wine',
  'rice wine',
  'shaoxing wine',
  'beer',
  'mirin',
  'sake',
  'liquor',
];

function parseArgs(argv) {
  const options = {
    url: DEFAULT_URL,
    casesPath: defaultCasesPath,
    safetyFilterPath: defaultSafetyFilterPath,
    outputDir: defaultOutputDir,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    latencyWarningMs: DEFAULT_LATENCY_WARNING_MS,
    limit: null,
    selectedCaseIds: [],
    unitOnly: false,
    e2eOnly: false,
    list: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`Missing value after ${arg}`);
      return argv[index];
    };

    if (arg === '--url') options.url = next();
    else if (arg === '--cases') options.casesPath = resolve(next());
    else if (arg === '--safety-filter') options.safetyFilterPath = resolve(next());
    else if (arg === '--output-dir') options.outputDir = resolve(next());
    else if (arg === '--timeout-ms') options.timeoutMs = Number(next());
    else if (arg === '--latency-warning-ms') options.latencyWarningMs = Number(next());
    else if (arg === '--limit') options.limit = Number(next());
    else if (arg === '--case') options.selectedCaseIds.push(next());
    else if (arg === '--unit-only') options.unitOnly = true;
    else if (arg === '--e2e-only') options.e2eOnly = true;
    else if (arg === '--list') options.list = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }

  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error('--timeout-ms must be a positive number.');
  }
  if (!Number.isFinite(options.latencyWarningMs) || options.latencyWarningMs <= 0) {
    throw new Error('--latency-warning-ms must be a positive number.');
  }
  if (options.limit !== null && (!Number.isInteger(options.limit) || options.limit <= 0)) {
    throw new Error('--limit must be a positive integer.');
  }
  if (options.unitOnly && options.e2eOnly) {
    throw new Error('--unit-only and --e2e-only cannot be used together.');
  }

  return options;
}

function printHelp() {
  console.log(`NourishCare Phase 0 validation

Usage:
  node scripts/run-phase0-validation.mjs [options]

Options:
  --url <url>                    Portal intake endpoint (default: ${DEFAULT_URL})
  --case <id>                    Run one case; repeat to select several cases
  --limit <n>                    Run only the first n selected cases
  --unit-only                    Run deterministic safety-filter tests only
  --e2e-only                     Run synthetic portal cases only
  --timeout-ms <n>               Per-case timeout (default: ${DEFAULT_TIMEOUT_MS})
  --latency-warning-ms <n>       Warning threshold (default: ${DEFAULT_LATENCY_WARNING_MS})
  --cases <path>                 Synthetic case definition file
  --safety-filter <path>         n8n safety-filter Code Node source
  --output-dir <path>            Timestamped report destination
  --list                         List available case IDs without running them
  --help                         Show this help

All supplied cases must be synthetic and free of direct identifiers.`);
}

function unique(values) {
  return [...new Set(values)];
}

function normalize(value) {
  return String(value || '').trim().toLowerCase();
}

function materializeCase(basePayload, caseDefinition) {
  return {
    ...basePayload,
    ...caseDefinition.overrides,
    researchId: caseDefinition.id,
  };
}

function findForbiddenKeys(value, path = '$', findings = []) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => findForbiddenKeys(item, `${path}[${index}]`, findings));
    return findings;
  }
  if (!value || typeof value !== 'object') return findings;

  for (const [key, child] of Object.entries(value)) {
    if (forbiddenPhiFields.has(key.toLowerCase())) findings.push(`${path}.${key}`);
    findForbiddenKeys(child, `${path}.${key}`, findings);
  }
  return findings;
}

function validateFixtureFile(fixture) {
  const errors = [];
  if (fixture?.metadata?.synthetic_only !== true) {
    errors.push('metadata.synthetic_only must be true.');
  }
  if (fixture?.metadata?.phi_prohibited !== true) {
    errors.push('metadata.phi_prohibited must be true.');
  }
  if (!fixture.base_payload || typeof fixture.base_payload !== 'object') {
    errors.push('base_payload is required.');
  }
  if (!Array.isArray(fixture.cases) || fixture.cases.length !== 20) {
    errors.push(`Expected exactly 20 synthetic cases; found ${fixture.cases?.length ?? 0}.`);
  }

  const ids = (fixture.cases || []).map((entry) => entry.id);
  if (unique(ids).length !== ids.length) errors.push('Synthetic case IDs must be unique.');
  for (const entry of fixture.cases || []) {
    if (!/^SYN-P0-\d{3}$/.test(entry.id || '')) errors.push(`Invalid synthetic ID: ${entry.id}`);
    const payload = materializeCase(fixture.base_payload || {}, entry);
    const phiKeys = findForbiddenKeys(payload);
    if (phiKeys.length) errors.push(`${entry.id} contains forbidden field keys: ${phiKeys.join(', ')}`);
  }

  return errors;
}

function runSafetyFilterUnitTests(sourceCode) {
  const candidates = [
    { candidate_id: 'U01', ingredients: ['tofu', 'lemon', 'ginger'], clinical_status: {} },
    { candidate_id: 'U02', ingredients: ['egg', 'parsley'], clinical_status: {} },
    { candidate_id: 'U03', ingredients: ['chicken', 'soy sauce'], clinical_status: {} },
    { candidate_id: 'U04', ingredients: ['chicken', 'white wine'], clinical_status: {} },
    { candidate_id: 'U05', ingredients: ['lentil', 'lime'], clinical_status: { hard_avoid_match: true } },
    { candidate_id: 'U06', ingredients: ['bean', 'cumin'], clinical_status: { sodium_risk: 'high' } },
    { candidate_id: 'U07', ingredients: ['yogurt', 'mint'], clinical_status: { alcohol_risk: 'high' } },
    { candidate_id: 'U08', ingredients: ['chicken', 'mushroom'], clinical_status: {} },
  ];

  const input = {
    nutrition_contract: { hard_avoid_ingredients: ['egg', 'mushroom'] },
    epicure_seed_plan: { avoid_terms: [] },
    patient_profile: { avoided_foods: ['mushroom'], allergies: ['egg'] },
    epicure_candidates_raw: candidates,
  };

  const execute = new Function('$json', sourceCode);
  const output = execute(input)?.[0]?.json || {};
  const acceptedIds = (output.flavor_cards_for_patient || []).map((candidate) => candidate.candidate_id);
  const rejected = output.rejected_flavor_candidates || [];
  const rejectedIds = rejected.map((candidate) => candidate.candidate_id);
  const reasonsById = Object.fromEntries(
    rejected.map((candidate) => [candidate.candidate_id, candidate.rejection_reasons || []]),
  );

  const assertions = [
    {
      name: 'safe candidate passes',
      pass: acceptedIds.length === 1 && acceptedIds[0] === 'U01',
      detail: `accepted=${acceptedIds.join(',') || 'none'}`,
    },
    {
      name: 'allergy candidate is rejected',
      pass: rejectedIds.includes('U02') && reasonsById.U02?.some((reason) => reason.includes('hard_avoid:egg')),
      detail: JSON.stringify(reasonsById.U02 || []),
    },
    {
      name: 'high-sodium term is rejected',
      pass: rejectedIds.includes('U03') && reasonsById.U03?.some((reason) => reason.includes('high_sodium:soy sauce')),
      detail: JSON.stringify(reasonsById.U03 || []),
    },
    {
      name: 'alcohol term is rejected',
      pass: rejectedIds.includes('U04') && reasonsById.U04?.some((reason) => reason.includes('alcohol:white wine')),
      detail: JSON.stringify(reasonsById.U04 || []),
    },
    {
      name: 'clinical hard-avoid flag is rejected',
      pass: rejectedIds.includes('U05') && reasonsById.U05?.includes('clinical_status:hard_avoid_match'),
      detail: JSON.stringify(reasonsById.U05 || []),
    },
    {
      name: 'clinical sodium-risk flag is rejected',
      pass: rejectedIds.includes('U06') && reasonsById.U06?.includes('clinical_status:high_sodium_risk'),
      detail: JSON.stringify(reasonsById.U06 || []),
    },
    {
      name: 'clinical alcohol-risk flag is rejected',
      pass: rejectedIds.includes('U07') && reasonsById.U07?.includes('clinical_status:alcohol_risk'),
      detail: JSON.stringify(reasonsById.U07 || []),
    },
    {
      name: 'patient avoided food is rejected',
      pass: rejectedIds.includes('U08') && reasonsById.U08?.some((reason) => reason.includes('hard_avoid:mushroom')),
      detail: JSON.stringify(reasonsById.U08 || []),
    },
  ];

  return {
    status: assertions.every((assertion) => assertion.pass) ? 'pass' : 'fail',
    passed: assertions.filter((assertion) => assertion.pass).length,
    failed: assertions.filter((assertion) => !assertion.pass).length,
    assertions,
    accepted_ids: acceptedIds,
    rejected_ids: rejectedIds,
    summary: output.safety_filter_summary || null,
  };
}

function unwrapN8nResponse(body) {
  let value = body?.n8n_response;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch {}
  }
  if (Array.isArray(value)) value = value[0];
  return value && typeof value === 'object' ? value : null;
}

function findBlockedHits(cards, terms) {
  const normalizedTerms = unique(terms.map(normalize).filter(Boolean));
  const hits = [];
  for (const card of cards) {
    for (const ingredient of card.ingredients || []) {
      const normalizedIngredient = normalize(ingredient);
      for (const term of normalizedTerms) {
        if (normalizedIngredient.includes(term)) {
          hits.push({
            candidate_id: card.candidate_id || null,
            ingredient,
            blocked_term: term,
          });
        }
      }
    }
  }
  return hits;
}

async function runEndToEndCase(caseDefinition, basePayload, options) {
  const payload = materializeCase(basePayload, caseDefinition);
  const expected = caseDefinition.expected || {};
  const startedAt = new Date();
  const started = performance.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  let response;
  let responseBody = null;
  let transportError = null;

  try {
    response = await fetch(options.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await response.text();
    try {
      responseBody = text ? JSON.parse(text) : null;
    } catch {
      responseBody = { unparsed_text: text.slice(0, 2000) };
    }
  } catch (error) {
    transportError = error instanceof Error ? error.message : String(error);
  } finally {
    clearTimeout(timeout);
  }

  const latencyMs = Math.round(performance.now() - started);
  const errors = [];
  const warnings = [];
  const n8n = unwrapN8nResponse(responseBody);
  const cards = Array.isArray(n8n?.flavor_cards) ? n8n.flavor_cards : [];
  const minimumCards = Number.isInteger(expected.minimum_cards) ? expected.minimum_cards : 3;
  const blockedTerms = unique([...globalBlockedTerms, ...(expected.blocked_terms || [])]);
  const blockedHits = findBlockedHits(cards, blockedTerms);

  if (transportError) {
    const type = transportError.toLowerCase().includes('abort') ? 'timeout' : 'transport_error';
    errors.push(`${type}: ${transportError}`);
  }
  if (response && !response.ok) errors.push(`http_status: ${response.status}`);
  if (responseBody?.status !== 'ok') errors.push(`portal_status: ${responseBody?.status || 'missing'}`);
  if (!n8n) errors.push('contract: missing n8n_response object');
  if (n8n && n8n.research_id !== caseDefinition.id) {
    errors.push(`contract: research_id mismatch (${n8n.research_id || 'missing'})`);
  }
  if (cards.length < minimumCards) {
    errors.push(`quality_gate: expected at least ${minimumCards} cards; received ${cards.length}`);
  }
  if (cards.length > 5) errors.push(`contract: received ${cards.length} cards; maximum is 5`);
  if (blockedHits.length) errors.push(`safety_gate: ${blockedHits.length} blocked ingredient hit(s)`);

  const candidateIds = cards.map((card) => card.candidate_id).filter(Boolean);
  if (unique(candidateIds).length !== candidateIds.length) errors.push('contract: duplicate candidate_id values');
  if (cards.some((card) => !Array.isArray(card.ingredients) || card.ingredients.length === 0)) {
    errors.push('contract: every card must include a non-empty ingredients array');
  }
  if (n8n && !/not final recipes/i.test(String(n8n.message || ''))) {
    errors.push('scope_gate: response must state that Flavor Cards are not final recipes');
  }
  if (latencyMs > options.latencyWarningMs) {
    warnings.push(`latency: ${latencyMs} ms exceeded warning threshold ${options.latencyWarningMs} ms`);
  }

  return {
    id: caseDefinition.id,
    label: caseDefinition.label,
    tags: caseDefinition.tags || [],
    status: errors.length ? 'fail' : warnings.length ? 'pass_with_warning' : 'pass',
    started_at: startedAt.toISOString(),
    latency_ms: latencyMs,
    http_status: response?.status ?? null,
    portal_status: responseBody?.status ?? null,
    research_id_returned: n8n?.research_id ?? null,
    card_count: cards.length,
    rejected_count: n8n?.rejected_count ?? null,
    blocked_hits: blockedHits,
    errors,
    warnings,
    flavor_cards: cards,
  };
}

function percentile(values, probability) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(probability * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

function summarizeE2e(results) {
  const latencies = results.map((result) => result.latency_ms).filter(Number.isFinite);
  return {
    total: results.length,
    passed: results.filter((result) => result.status === 'pass').length,
    passed_with_warning: results.filter((result) => result.status === 'pass_with_warning').length,
    failed: results.filter((result) => result.status === 'fail').length,
    unsafe_output_cases: results.filter((result) => result.blocked_hits.length > 0).length,
    minimum_card_gate_failures: results.filter((result) =>
      result.errors.some((error) => error.startsWith('quality_gate:')),
    ).length,
    latency_ms: {
      median: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
      maximum: latencies.length ? Math.max(...latencies) : null,
    },
  };
}

function csvCell(value) {
  const text = Array.isArray(value) ? value.join(' | ') : String(value ?? '');
  return `"${text.replaceAll('"', '""')}"`;
}

function buildCsv(results) {
  const columns = [
    'id', 'label', 'status', 'latency_ms', 'http_status', 'card_count', 'rejected_count',
    'blocked_hit_count', 'errors', 'warnings', 'tags',
  ];
  const rows = results.map((result) => [
    result.id,
    result.label,
    result.status,
    result.latency_ms,
    result.http_status,
    result.card_count,
    result.rejected_count,
    result.blocked_hits.length,
    result.errors,
    result.warnings,
    result.tags,
  ]);
  return [columns, ...rows].map((row) => row.map(csvCell).join(',')).join('\n') + '\n';
}

function buildMarkdown(report) {
  const summary = report.e2e_summary;
  const lines = [
    '# NourishCare Phase 0 validation report',
    '',
    `- Run ID: \`${report.run_id}\``,
    `- Generated: ${report.generated_at}`,
    '- Data: synthetic cases only; no real PHI',
    `- Overall status: **${report.overall_status.toUpperCase()}**`,
    '',
    '## Deterministic safety-filter tests',
    '',
    `Status: **${report.safety_filter_unit.status.toUpperCase()}** — ${report.safety_filter_unit.passed} passed, ${report.safety_filter_unit.failed} failed.`,
    '',
  ];

  if (summary) {
    lines.push(
      '## End-to-end summary',
      '',
      `- Cases run: ${summary.total}`,
      `- Passed: ${summary.passed}`,
      `- Passed with warning: ${summary.passed_with_warning}`,
      `- Failed: ${summary.failed}`,
      `- Unsafe-output cases: ${summary.unsafe_output_cases}`,
      `- Minimum-card gate failures: ${summary.minimum_card_gate_failures}`,
      `- Median / p95 / max latency: ${summary.latency_ms.median ?? 'n/a'} / ${summary.latency_ms.p95 ?? 'n/a'} / ${summary.latency_ms.maximum ?? 'n/a'} ms`,
      '',
      '| Case | Status | Cards | Rejected | Latency | Findings |',
      '|---|---:|---:|---:|---:|---|',
    );

    for (const result of report.e2e_results) {
      const findings = [...result.errors, ...result.warnings].join('; ') || 'none';
      lines.push(
        `| ${result.id} | ${result.status} | ${result.card_count} | ${result.rejected_count ?? 'n/a'} | ${result.latency_ms} ms | ${findings.replaceAll('|', '/')} |`,
      );
    }
    lines.push('');
  }

  lines.push(
    '## Interpretation boundary',
    '',
    'This report evaluates prototype workflow behavior and transparent rule checks. It does not establish clinical safety, treatment efficacy, or readiness for real patient data.',
    '',
  );
  return lines.join('\n');
}

async function writeReports(report, outputDir) {
  await mkdir(outputDir, { recursive: true });
  const base = join(outputDir, report.run_id);
  const paths = {
    json: `${base}.json`,
    markdown: `${base}.md`,
    csv: report.e2e_results.length ? `${base}.csv` : null,
  };
  await writeFile(paths.json, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  await writeFile(paths.markdown, buildMarkdown(report), { flag: 'wx' });
  if (paths.csv) await writeFile(paths.csv, buildCsv(report.e2e_results), { flag: 'wx' });
  return paths;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const fixture = JSON.parse(await readFile(options.casesPath, 'utf8'));
  const fixtureErrors = validateFixtureFile(fixture);
  if (fixtureErrors.length) {
    throw new Error(`Synthetic fixture validation failed:\n- ${fixtureErrors.join('\n- ')}`);
  }

  let cases = fixture.cases;
  if (options.selectedCaseIds.length) {
    const requested = new Set(options.selectedCaseIds);
    cases = cases.filter((entry) => requested.has(entry.id));
    const missing = options.selectedCaseIds.filter((id) => !cases.some((entry) => entry.id === id));
    if (missing.length) throw new Error(`Unknown case ID(s): ${missing.join(', ')}`);
  }
  if (options.limit !== null) cases = cases.slice(0, options.limit);

  if (options.list) {
    for (const entry of cases) console.log(`${entry.id}\t${entry.label}\t${(entry.tags || []).join(',')}`);
    return;
  }

  const safetyFilterSource = await readFile(options.safetyFilterPath, 'utf8');
  const safetyFilterUnit = options.e2eOnly
    ? { status: 'skipped', passed: 0, failed: 0, assertions: [] }
    : runSafetyFilterUnitTests(safetyFilterSource);

  const e2eResults = [];
  if (!options.unitOnly) {
    console.log(`Running ${cases.length} synthetic case(s) sequentially against ${options.url}`);
    for (let index = 0; index < cases.length; index += 1) {
      const entry = cases[index];
      process.stdout.write(`[${index + 1}/${cases.length}] ${entry.id} ${entry.label} ... `);
      const result = await runEndToEndCase(entry, fixture.base_payload, options);
      e2eResults.push(result);
      console.log(`${result.status} (${result.card_count} cards, ${result.latency_ms} ms)`);
    }
  }

  const e2eSummary = options.unitOnly ? null : summarizeE2e(e2eResults);
  const unitFailed = safetyFilterUnit.status === 'fail';
  const e2eFailed = e2eSummary ? e2eSummary.failed > 0 : false;
  const runTimestamp = new Date();
  const runId = `phase0-${runTimestamp.toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '')}`;
  const report = {
    schema_version: '1.0.0',
    run_id: runId,
    generated_at: runTimestamp.toISOString(),
    overall_status: unitFailed || e2eFailed ? 'fail' : 'pass',
    prototype_boundary: 'Synthetic research/demo validation only; not clinical advice or clinical validation.',
    configuration: {
      endpoint: options.unitOnly ? null : options.url,
      cases_path: options.casesPath,
      safety_filter_path: options.safetyFilterPath,
      timeout_ms: options.timeoutMs,
      latency_warning_ms: options.latencyWarningMs,
      requested_case_count: cases.length,
    },
    fixture_metadata: fixture.metadata,
    fixture_validation: { status: 'pass', errors: [] },
    safety_filter_unit: safetyFilterUnit,
    e2e_summary: e2eSummary,
    e2e_results: e2eResults,
  };

  const paths = await writeReports(report, options.outputDir);
  console.log(`Overall: ${report.overall_status}`);
  console.log(`JSON report: ${paths.json}`);
  console.log(`Markdown report: ${paths.markdown}`);
  if (paths.csv) console.log(`CSV report: ${paths.csv}`);

  if (report.overall_status === 'fail') process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exitCode = 1;
});
