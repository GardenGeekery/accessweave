# AccessWeave project report (2026-12-14)

**Repository:** `GardenGeekery/accessweave` (working checkout: `repos/accessweave/`)
**Branch:** `feature/resource-discovery`, from `main` at `cbeddf9`
**Preserved branch:** `archive/accessibility-checker` (same starting commit)
**Scope:** local only. Nothing was deployed or pushed. No D1 migration was applied to any remote database.

## What existed before

AccessWeave was a **free website accessibility checker**: a Cloudflare Worker serving a static SPA plus:

- SSRF-guarded single-page scanning and WCAG-oriented structural checks.
- Saved reports (`/r/<id>`, 90-day expiry) in D1.
- Monitors with email confirmation, manage tokens and change alerts.
- Stripe checkout, portal and webhooks with two plan tiers.
- Three test suites (scan, reports, billing).
- D1 tables `scans`, `monitors`, `subscriptions`, `rate_limits`.

That checker has been consolidated into SiteSerf, whose v2 engine supersedes it. The complete checker remains on `archive/accessibility-checker` and in git history.

## What it is now

A **free assistance and resource discovery platform** with 60 listings:

- **40 services/assistance listings** across 13 categories: healthcare and clinics, dental, vision/hearing, prescriptions and copays, mental health, benefits, food/utilities, housing, transportation, education/employment, equipment funding, legal rights, caregiving/aging.
- **7 DIY/open-source project hubs** (Makers Making Change, e-NABLE, TOM Global, Adafruit, GitHub AT topic, Hackaday, Instructables).
- **13 assistive-technology tools** (NVDA, VoiceOver, TalkBack, OptiKey, Cboard, Open Symbols, eSpeak NG, Piper, Dasher, Whisper, WebAIM, AbleGamers, SpecialEffect).

Core experiences:

- **Rules-based finder** (`/finder/`): plain-language matching with concept expansion, state and budget filters, urgency panel, grouped results, match reasons. Runs entirely in the browser; no AI API.
- **Directory** (`/resources/`): server-rendered cards with client-side search/category/state/cost filtering.
- **Detail pages**: key facts, services, who it helps, cost, eligibility, access steps, official link, source, verification badge, and a correction form.
- **Verification model**: `official`, `directory`, `community` or `experimental`, with an optional checked date. The UI states that a checked date means the source URL responded, not that every detail was reconfirmed.
- **Correction API**: `POST /api/report` validates and stores reports in D1, with a 5/hour/IP fixed-window limit; `GET /api/health` for health.

## Architecture

```
data/*.json          Listings, categories, states
scripts/build.mjs    Zero-dependency static generator -> public/
public/              Generated pages, CSS, browser app
src/index.js         Worker: assets + /api/health + /api/report
migrations/0004_...  resource_reports table (additive)
tests/               API + data/build tests
```

The Worker does not query for browsing; pages are pre-rendered and the finder uses a static JSON index. D1 is used only for correction reports and their rate limit.

## Database changes

`migrations/0004_resource_reports.sql` is additive only:

- `resource_reports` (id, resource_id, resource_name, problem, details, optional email, status, created_at).
- Indexes on resource and status.

Existing `scans`, `monitors`, `subscriptions` and `rate_limits` tables were **not dropped**. Historical data is preserved. No remote migration was run.

## Configuration changes (local branch only)

- Removed the six-hour cron trigger (no monitoring in this product).
- Removed `MAIL_FROM` (no mail sending from this branch).
- Kept the Worker name, custom domain route, `ASSETS` binding and D1 binding.
- Stripe/secrets are no longer referenced by code. No billing was activated.

## Security and privacy

- No accounts, no diagnosis collection, no search-history storage, no ad trackers, no sale of data.
- Finder input stays in the browser; location is optional (state only).
- `POST /api/report`: JSON content type required, 12 KB body cap, field validation, allowed problem values, email validation, parameterised D1 statements, 5/hour/IP limit.
- Security headers and a strict CSP in `public/_headers`; API responses set their own headers.
- The optional email is the only personal data stored, and only when the reporter chooses to provide it.

## Test results

```
npm run build -> 72 files (40 services, 7 DIY, 13 AT)
npm test      -> 13/13 pass
```

Coverage: provenance and unique IDs for every listing; category validity; no unverified availability claims; safety/platform fields; no placeholder text; every listing page exists; accessible landmarks and no inline scripts; internal links resolve; search index covers every listing exactly once; report validation; rate-limit behaviour; stored report; 429 after the limit; routing/fallbacks.

Browser verification (local static server):

- Home page loaded with no console errors.
- Finder: "I need dental work but I have very little money" returned 25 listings with dental resources first; "…open jars…gripping…" returned 4 listings led by Makers Making Change.
- Directory filtered to `category=dental` returned exactly the two dental listings.
- Detail page showed the official-source badge, source line, and correction form.
- Correction form validation and the network-failure message worked; the success path is covered by unit tests against a fake D1 (no local Worker/D1 was running during the browser pass).
- Layout harness at 390px and 320px: no horizontal overflow.

## What was removed on this branch

The checker frontend and Worker (preserved on the archive branch), the old Stripe module, the old scan/report/billing tests, and old public guide/confirm/monitor assets. Nothing was removed from `main` or from the remote.

## Remaining limitations

- Location is state-based plus text matching. ZIP-to-state lookup, distance and maps are deliberately deferred to avoid a paid geocoder or third-party location tracking.
- Listings are national US programs. Local clinics and state-specific programs need a maintained intake process.
- Verification dates indicate URL reachability, not real-time program status. Every listing needs periodic rechecking.
- No community submission flow yet; the correction form is the intake.
- The deploy requires applying `0004` first, and the new site replaces the checker at `accessweave.org`. That requires owner approval and a decision about a redirect to SiteSerf's checker.
