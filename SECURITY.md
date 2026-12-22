# Security policy

## Supported versions

Only the latest release on `main` receives security fixes.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting
(Security tab, "Report a vulnerability") or email thealirazadev@gmail.com with the
steps to reproduce. You should get a reply within 72 hours.

## How importline handles sensitive data

- Uploads are streamed to a temporary file, so memory use does not depend on the size of the uploaded file (`lib/upload.ts`).
- Text fields in an upload are capped at 4 KB each and at 16 fields, part headers and anything before the first boundary at 8 KB, and nothing after the closing boundary is read (`lib/upload.ts`).
- The downloadable error report neutralizes spreadsheet formula injection: a cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading apostrophe before quoting (`lib/csv/cell.ts`, used by `app/api/imports/[id]/errors/csv/route.ts`).
- Every response refuses to be framed (`Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY`), so another site cannot overlay the app and turn the operator's clicks into same-origin requests that the API's cross-site check would let through (`next.config.ts`).
