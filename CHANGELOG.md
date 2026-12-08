# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project intends to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

No versioned release has been tagged yet; everything below is unreleased and developed on `main`.

## [Unreleased]

### Changed

- Moved from Remix 2 to React Router 7 with `@shopify/shopify-app-react-router`. URLs are
  unchanged; Node 22 is now the minimum. CSV uploads go through a capped body reader, since React
  Router 7 has no multipart upload handlers, and an unreadable upload no longer reports as too large.

### Added

- Product browser with collection, vendor, tag, status, and title filters (AND-combined),
  cursor pagination past 250 products, and per-shop saved filters.
- Edit set builder - price set / adjust-percent / adjust-amount, status, tag add/remove, and
  metafield set - validated on the server.
- Staged before/after preview as a hard write gate: no code path writes product data except the
  worker processing a job that reached `queued` from `staged` via the explicit apply intent.
- Tracked apply jobs run by a DB-backed in-process worker: cost-aware throttling from GraphQL
  `extensions.cost`, per-item outcomes (applied / failed / skipped-stale / skipped-unchanged),
  captured before-values, live progress polling, and crash-safe resume.
- CSV export via `bulkOperationRunQuery`, completed by the `bulk_operations/finish` webhook with
  a 15-second polling fallback, converted to CSV with a spreadsheet formula-injection guard, and
  served through an authenticated shop-scoped download route.
- CSV import with precise `row N, column X` validation, a dry-run preview through the same gate,
  a duplicate-file (SHA-256 hash) warning, and idempotent re-apply (unchanged rows skipped).
- Job history (shop-scoped, newest first) with per-item outcome filtering, and undo of the most
  recent applied edit or import job computed from stored before-values.
- Operational hardening: cancel queued and running jobs, expire stale draft/staged jobs after 24
  hours, and delete export files after 7 days.
- Repository tooling: MIT license, CI workflow (typecheck, lint, test, build), Dependabot,
  security policy, contributing guide, code of conduct, issue and pull-request templates, and a
  CSV parse throughput benchmark.

### Fixed

- Undo now reverses writes that landed on an item before a later write for the same product
  failed (for example a price change followed by a rejected status change). They were named in
  the item's message but left out of undo, and a job whose only writes were of that kind could not
  be undone at all.
- A product read that still fails after retries now fails that item instead of the whole job, so
  later items are still applied and the job stays undoable.
- A CSV import row whose variant is not on its product marks the product invalid at staging,
  instead of previewing the change from $0.00 and then skipping the whole product at apply.

- Re-importing an exported CSV no longer rewrites tags that start with a formula trigger
  character: import now removes the quote that the export's formula guard adds.
- Webhooks are subscribed only in `shopify.app.toml`; the duplicate per-shop registration in
  `afterAuth`, which could deliver each event twice, is gone.

### Security

- Cleared 24 of 25 Dependabot alerts (`vite` 5 → 6, `vitest` 2 → 3, transitive `tar`, `esbuild`,
  and `estree-util-value-to-estree` pins via `overrides`). The one remaining alert
  (`turbo-stream`, DoS-only, authenticated routes only) was cleared by the move to React Router 7.
