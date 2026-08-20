import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const files = await Promise.all([
  readFile(new URL('../patient-portal/index.html', import.meta.url), 'utf8'),
  readFile(new URL('../patient-portal/app.css', import.meta.url), 'utf8'),
  readFile(new URL('../patient-portal/review.html', import.meta.url), 'utf8'),
  readFile(new URL('../patient-portal/review.css', import.meta.url), 'utf8'),
  readFile(new URL('../patient-portal/review.js', import.meta.url), 'utf8'),
  readFile(new URL('../patient-portal/recipes.html', import.meta.url), 'utf8'),
  readFile(new URL('../patient-portal/recipes.js', import.meta.url), 'utf8'),
  readFile(new URL('../scripts/patient-portal-server.mjs', import.meta.url), 'utf8'),
]);
const [patientHtml, patientCss, html, css, js, recipesHtml, recipesJs, server] = files;

test('patient and review surfaces use the shared accessible clinical visual system', () => {
  assert.match(patientHtml, /href="\/app\.css"/);
  assert.match(patientHtml, /class="skip-link"/);
  assert.match(html, /class="skip-link"/);
  assert.match(recipesHtml, /class="skip-link"/);
  assert.match(patientCss, /--navy-950: #082f49/);
  assert.match(patientCss, /font-size: 16px/);
  assert.match(patientCss, /min-height: 48px/);
  assert.match(css, /2026 clinical workspace visual system/);
});

test('review page uses compact tabs and collapsed secondary detail', () => {
  assert.match(html, /id="recipeTabs"/);
  assert.match(html, /id="recipePanel"/);
  assert.match(js, /<details><summary>Additional nutrients/);
  assert.match(css, /grid-template-columns: 250px minmax\(0, 1fr\)/);
  assert.match(css, /@media \(max-width: 760px\)/);
});

test('review interface loads controlled local APIs', () => {
  assert.match(js, /authorizedFetch\('\/api\/dietitian\/reviews\?limit=12'/);
  assert.match(js, /authorizedFetch\(`\/api\/dietitian\/reviews\/\$\{encodeURIComponent\(reviewId\)\}`/);
  assert.match(server, /requestUrl\.pathname === '\/api\/dietitian\/reviews'/);
  assert.match(server, /handleReviewDetail/);
});

test('review access requires local password sessions and CSRF protection', () => {
  assert.match(html, /id="authForm"/);
  assert.match(html, /id="signOutReview"/);
  assert.match(js, /\/api\/dietitian\/auth\/status/);
  assert.match(js, /X-CSRF-Token/);
  assert.match(server, /REVIEW_SESSION_COOKIE/);
  assert.match(server, /timingSafeEqual/);
  assert.match(server, /SameSite=Strict/);
  assert.match(server, /requireReviewAuth\(request, response, true\)/);
});

test('clinical safety remains explicit in server and interface', () => {
  assert.match(html, /not patient visible/i);
  assert.match(html, /does not publish the recipe or grant clinical approval/i);
  assert.match(server, /patient_visible: false/);
  assert.match(server, /clinical_approval: false/);
  assert.match(server, /Local access only\./);
});

test('structured review issues remain readable and are deduplicated', () => {
  assert.match(server, /function cleanIssueArray/);
  assert.match(server, /message: cleanText\(item\.message/);
  assert.match(server, /hard_fails: cleanIssueArray/);
  assert.match(server, /soft_flags: cleanIssueArray/);
  assert.match(js, /function normalizeIssue/);
  assert.match(js, /const uniqueIssues =/);
  assert.match(js, /issueLabel\(issue\.code\)/);
  assert.doesNotMatch(js, /issues\.map\(escapeHtml\)/);
  assert.doesNotMatch(js, /escapeHtml\(issue\)/);
});

test('review decisions and patient releases are separate append-only actions', () => {
  assert.match(server, /flag: 'wx'/);
  assert.match(server, /internal_draft_review_only/);
  assert.match(html, /Accept for release review/);
  assert.match(html, /releaseAttestation/);
  assert.match(js, /\/api\/dietitian\/reviews\/release/);
  assert.doesNotMatch(html, />Approve</i);
});

test('queue defaults to actionable reviews and preserves completed history', () => {
  assert.match(html, /data-queue-filter="ready"/);
  assert.match(html, /data-queue-filter="completed"/);
  assert.match(html, /data-queue-filter="archive"/);
  assert.match(js, /item\.bucket === 'ready'/);
  assert.match(js, /generation_failed: 'Generation failed · archived'/);
});

test('patient card selection can trigger the automatic recipe workflow', () => {
  assert.match(patientHtml, /id="generateRecipesBtn"/);
  assert.match(patientHtml, /fetch\("\/api\/patient-preference"/);
  assert.match(server, /requestUrl\.pathname === '\/api\/patient-preference'/);
  assert.match(server, /preferenceWebhookUrl/);
  assert.doesNotMatch(patientHtml, /nutrition_targets:\s*\{\}/);
});

test('MUST screening is feature-gated, reviewer-only, and sourced transparently', () => {
  assert.match(patientHtml, /<section id="mustScreeningSection"[^>]* hidden>/);
  assert.match(patientHtml, /\/api\/public-config/);
  assert.match(server, /MUST_SCREENING_ENABLED/);
  assert.match(server, /must_screening_enabled/);
  assert.match(html, /id="screeningReview"/);
  assert.match(html, /Screening is not a diagnosis/);
  assert.doesNotMatch(recipesHtml, /MUST|malnutrition screening/i);
  assert.doesNotMatch(recipesJs, /malnutrition_screening|total_score|review_priority/);
});

test('trusted external resources are links only and use safe new-window attributes', () => {
  assert.match(patientHtml, /nutritioncaremanual\.org\/adult-nutrition-care/);
  assert.match(patientHtml, /fdc\.nal\.usda\.gov/);
  assert.match(patientHtml, /bapen\.org\.uk/);
  assert.match(patientHtml, /rel="noopener noreferrer"/);
  assert.match(patientHtml, /care team.+guidance always comes first/is);
  assert.match(html, /Open Nutrition Care Manual/);
  assert.match(html, /independent subscription/i);
});

test('each intake chip labels only its own checkbox', () => {
  const choiceGroups = Array.from(patientHtml.matchAll(
    /<fieldset class="full choice-fieldset">([\s\S]*?)<\/fieldset>/g,
  ));
  assert.equal(choiceGroups.length, 6);

  for (const [, groupHtml] of choiceGroups) {
    const checkboxCount = (groupHtml.match(/<input type="checkbox"/g) || []).length;
    const chipLabelCount = (groupHtml.match(/<label class="chip"><input type="checkbox"/g) || []).length;
    assert.ok(checkboxCount > 0);
    assert.equal(chipLabelCount, checkboxCount);
    assert.doesNotMatch(groupHtml, /<span class="chip">/);
  }
});

test('patient recipe page only reads the publication status endpoint', () => {
  assert.match(recipesHtml, /id="lookupForm"/);
  assert.match(recipesJs, /\/api\/patient\/recipes\//);
  assert.match(server, /handlePatientRecipeStatus/);
  assert.match(server, /patientPublicationView/);
});

test('portal binds to loopback and emits browser security headers', () => {
  assert.match(server, /const host = '127\.0\.0\.1'/);
  assert.match(server, /server\.listen\(port, host/);
  assert.match(server, /Content-Security-Policy/);
  assert.match(server, /X-Frame-Options/);
});
