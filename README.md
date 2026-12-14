# AccessWeave

**Free assistance and resource discovery.**

AccessWeave helps people find practical help: healthcare and dental care, prescription assistance, benefits, food and utility help, housing, transportation, employment support, equipment funding, legal rights resources, and open-source assistive technology.

No account is required. No diagnosis is requested. Location is optional.

Live site: https://accessweave.org

---

## What changed (2026-12)

This repository used to be a **free website accessibility checker** (a WCAG-oriented scanner with saved reports, monitors and Stripe billing). The portfolio project consolidated website-scanning into [SiteSerf](https://siteserf.com), where the same functionality now lives inside a full website-intelligence product. AccessWeave has been repositioned as the **resource-discovery** product.

- The complete checker remains preserved on the git branch `archive/accessibility-checker` (and in history).
- The scanning implementation was not copied here again; SiteSerf's v2 engine already supersedes it (more checks, crawl-wide analysis, monitoring, reports, billing).
- The old scan/monitor/billing tables are intentionally left in the D1 database. Nothing is dropped, so no historical data is destroyed.
- The old Stripe and cron configuration was removed from `wrangler.jsonc` on this branch. No billing is active.

## What the site does

- **Resource directory** of national programs and official directories, each with source and verification status.
- **Rules-based finder:** describe a need in ordinary words; it matches concepts such as dental, grip, transport, benefits, hearing or housing. It runs entirely in the browser with no AI API and no server-side search history.
- **Assistive technology directory:** free/open-source tools such as screen readers, AAC, text-to-speech and speech recognition.
- **DIY and open-source library:** project hubs for assistive technology, with clear safety and licensing warnings.
- **Correction reports:** every listing has a form that stores a report in D1 for review.

## Architecture

```
data/               Listing data (resources, DIY projects, assistive tech)
  resources.json    Services and assistance programs
  diy.json          Open-source / maker project hubs
  technology.json   Free and low-cost assistive technology
  categories.json   Directory categories
  states.json       US states and DC
scripts/build.mjs   Zero-dependency static site generator -> public/
public/             Generated site, CSS and the finder/report client
src/index.js        Cloudflare Worker: static assets + POST /api/report
migrations/         D1 migrations (0004 adds resource_reports)
tests/              node:test suites for the API and the data
```

The site is pre-rendered. There is no framework, no runtime database query for browsing, and no third-party script. The Worker handles only `/api/health`, `/api/report`, and otherwise serves `public/` through the `ASSETS` binding.

## Verification policy

Every listing has a `source` and a `verification` block:

| Level | Meaning |
|---|---|
| `official` | Based on the program's own government/nonprofit page. `checkedAt` means the URL responded on that date, not that every detail was reconfirmed. |
| `directory` | Listed by an official directory; individual services are not independently confirmed. |
| `community` | Visitor/community submission, unverified. |
| `experimental` | A DIY or open-source design that is not clinically validated equipment. |

The UI never claims a clinic is accepting patients, that funding is available, or that anyone qualifies. Those can only be confirmed by the program.

## Privacy and security

- No accounts, no ad trackers, no analytics, no sale of data.
- Finder searches stay in the browser.
- Correction reports store only the listing, problem type, description, optional email and timestamp. Please do not include medical details.
- The report endpoint validates input, caps body size, rate-limits by IP (5/hour via the `rate_limits` table), and stores data in D1.
- Security headers and a strict CSP are set in `public/_headers`; API responses set their own headers.

## Development

```bash
npm install          # only needed for Wrangler; the build itself has no dependencies
npm run build        # regenerate public/
npm test             # data + API tests
npm run check        # build then test
npm run dev          # wrangler dev
npm run deploy       # wrangler deploy (not run in this workspace)
```

Apply the new migration before deploying the API change:

```bash
wrangler d1 migrations apply accessweave --remote
```

## Limitations / next steps

- Location search is currently state-based. ZIP-to-state lookup and distance/map search are deliberately deferred to avoid a paid geocoding API and third-party location tracking.
- The listing set focuses on national US programs; state and local programs need a maintained intake process before they are added.
- Community submissions are not yet accepted; the correction form is the intake path.
- Every listing should be rechecked on a schedule. A future cron job could flag stale `checkedAt` dates, but that would reintroduce recurring work and is not enabled.
