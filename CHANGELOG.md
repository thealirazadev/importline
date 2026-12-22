# Changelog

## Unreleased

### Added

- The import detail page is available, and the mapping screen was fixed.
- Uploads are matched to saved mapping templates by header, and a templates API is documented.
- The import preview API shows what an import would change.
- Text, price, stock and URL values are normalized.
- Row validation computes a content hash for each row.
- Mapping can be saved with per-column overrides.
- Mapping templates are matched by header signature and prefill the mapping screen.
- A streaming validation job produces a row-level report.
- The error report can be downloaded as CSV.
- A status endpoint and progress polling track an import.
- The worker process runs with a janitor that cleans up stale jobs.
- A job queue claims jobs atomically and sends heartbeats.
- Imports can be listed and inspected through an API.
- The upload and history pages are available.
- The streamed CSV upload endpoint accepts files without loading them into memory.
- Encoding and delimiter are detected automatically.
- A catalog seed and catalogs API are available.

### Fixed

- Two simultaneous creates of one catalog name could both pass the name check, and the second
  answered 500 from the unique key. It now answers 400 `validation_failed`, as a taken name does.
- The mapping screen's column selects and the template name field had visible labels that were
  not tied to their controls, so a screen reader announced every select without its column name.
  Each label now points at its control.
- A price such as `0.125` was read as a thousands group and imported as 125.00. A first group
  of `0` is never a thousands group, so it is now read as a decimal and the row is reported with
  `price_precision`.
- A validation run whose job was reclaimed by the janitor (its heartbeat went stale) kept going
  alongside the worker that picked the job up again, so both wrote the row report and it could
  list a row twice. Validation now checks that it still holds its job, as apply does, and stops
  without writing once it does not.
- The API has no authentication, so a page from another site open in the operator's browser could
  post to it: upload a file or apply an import. Writes whose `Sec-Fetch-Site` header says another
  site started them are now refused with 403 `cross_site_request`.
- The dry run counted a row that only left the stock cell empty as would-update, while apply
  keeps the stored stock and counts it as a skip. The dry run now compares the fields an update
  would write, as apply does, so its counts match what apply then does.
- A header that names more than one column (two `Price` columns, or several blank headers) can
  no longer be mapped: rows are read by header name, so the values silently came from the last
  of those columns. The mapping is refused for that header, and templates do not pre-fill it.
- `image_url` now follows the documented text rules before it is checked: control characters
  (such as a NUL or a newline inside a quoted cell) are stripped instead of being stored, and the
  value must parse as an http or https URL with a host, so `http://exa mple.com/a.png` is
  reported as `url_invalid` instead of being imported.
- Upload memory is bounded for malformed requests too: a body with no opening boundary is
  refused after 8 KB, more than 16 form fields are refused, and nothing after the closing
  boundary is read. Before, each of these was held in memory in full.
- A row is no longer skipped as unchanged when it sets a value an earlier import left alone: the
  row hash now covers only mapped fields, and an empty stock cell hashes apart from `0`. Before,
  a file setting stock to 0 after one with an empty stock cell, or clearing a category after a
  file that did not map it, was skipped and left the old value. Products imported before this
  change may show as "would update" once on their next re-import; apply counts them as skips.
- An unexpected error inside a validation or apply job no longer leaves the import stuck in
  `validating` or `applying`: the validation fails and the apply pauses, with reason `job_failed`.
- A non-SQLite `DATABASE_URL` is rejected at startup with a clear message, and the docs no longer
  claim PostgreSQL support; the Prisma schema pins the sqlite provider.
- Formula-like values are neutralized before quoting in the CSV report, which streams.
- The API returns the documented error and status payloads.
- Validation enforces length caps and URL checks, and reports spreadsheet row numbers.
- Mapping accepts the documented header shape, returns 409 on conflicts, and returns the detail response.
- Validation jobs run instead of completing as no-ops.
- Next.js and sharp were upgraded, along with vulnerable transitive packages.
- Patched transitive packages in the Next.js and Prisma trees (postcss, effect, deepmerge-ts,
  cross-spawn) through overrides, without changing either major version.
