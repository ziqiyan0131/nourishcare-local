# NourishCare Liver Nutrition Portal

Patient-facing intake website for collecting food preferences, nutrition constraints, and home kitchen context.

## Open the Website

The site is installed as a local macOS background service and should be available at:

```text
http://localhost:3000
```

If you want to run it manually instead, from this project folder:

```bash
npm run portal
```

Then open:

```text
http://localhost:3000
```

Keep the Terminal window open while using the site. Press `Ctrl + C` to stop it.

## Dietitian recipe review

The compact internal review interface is available only from the local machine:

```text
http://localhost:3000/review
```

The first local visit asks the reviewer to create a password. Only a salted
`scrypt` hash is stored, under the append-only
`usda/reviewer-auth-events/` directory. Reviewer sessions are HttpOnly,
SameSite=Strict, expire after eight hours, and are cleared whenever the Portal
process restarts. Review mutations also require a same-origin CSRF token.

It reads controlled fields from append-only USDA recipe evaluation records and
shows three recipe drafts one at a time, with per-serving nutrition calculated by
local code. Additional nutrients and technical trace data stay collapsed by
default. Internal accept, change-request, and reject actions create new append-only
records under `usda/dietitian-review-logs/`. Accepting a draft moves it to a
separate release-confirmation step; it does not make the recipe patient-visible
by itself. A reviewer must then add a patient-facing note and explicitly attest
the release. Publications are append-only records under
`usda/patient-recipe-publications/`.

## Automated P0 recipe workflow

After a patient rates Flavor Cards, selecting **Generate recipe drafts** sends
only Like and Neutral cards to the local n8n preference webhook. n8n asks GPT to
draft recipes, local USDA code calculates nutrient totals, and deterministic
checks place the result in the local review queue.

The patient-facing publication/status page is:

```text
http://localhost:3000/recipes
```

The automatic chain stops at the clinical release gate. A patient can only see
a recipe after the review page records both an accepted draft and a separate
release attestation.

Patient preference requests cannot set clinical nutrition targets. Intake and
preference submission IDs must be visibly synthetic/deidentified, and obvious
email, phone, MRN, date-of-birth, and street-address patterns are rejected before
forwarding to n8n. These checks reduce accidental PHI entry but do not make this
prototype suitable for real patient data.

## Nutrition risk screening feature flag

The adult MUST screening section is hidden by default. Keep
`MUST_SCREENING_ENABLED=false` until BAPEN has granted the required permission to
reproduce/adapt the tool. After permission is documented, start the Portal with
`MUST_SCREENING_ENABLED=true` to show the attributed section and BAPEN link.

The Portal accepts the five screening inputs through the strict
`malnutrition_screening_inputs` object. Existing ascites and edema answers are
passed separately as weight-reliability context. Local deterministic code—not GPT
or Epicure—calculates the internal result. The score is never patient-visible and
does not change nutrition targets or block Flavor Card/recipe generation.

## Background Service

Installed LaunchAgent:

```text
~/Library/LaunchAgents/com.nourishcare.patient-portal.plist
```

The Portal server binds only to `127.0.0.1:3000`. The LaunchAgent uses
`RunAtLoad` and `KeepAlive`, so the local site returns after login and after an
unexpected process exit.

Check status:

```bash
launchctl print gui/501/com.nourishcare.patient-portal
```

Stop service:

```bash
launchctl bootout gui/501 ~/Library/LaunchAgents/com.nourishcare.patient-portal.plist
```

Start service:

```bash
launchctl bootstrap gui/501 ~/Library/LaunchAgents/com.nourishcare.patient-portal.plist
```

## Local n8n

The portal submits intake data to the local n8n workflow:

```text
http://localhost:5678
```

The active n8n container should publish `127.0.0.1:5678:5678`, use the persistent
`n8n_data` volume, and have restart policy `unless-stopped`. The pre-hardening
container is preserved in stopped state for rollback; do not delete it.

The current webhook is configured in:

```text
scripts/patient-portal-server.mjs
```

## Main Files

```text
patient-portal/index.html
patient-portal/review.html
patient-portal/review.css
patient-portal/review.js
scripts/patient-portal-server.mjs
```
