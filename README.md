# Reliable Tally XML Ingestion

A Node.js service that accepts the two required Tally XML shapes, stores the exact uploaded bytes, and exposes vouchers without flattening parent-child relationships or coercing financial values.

## Requirements and setup

- Node.js 20 or newer
- npm

Install dependencies and start the service:

```bash
npm install
npm start
```

The server listens on `http://localhost:3000` and creates `data/tally.sqlite` automatically. `npm start` is the one-command startup after dependency installation.

Configuration:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `DATABASE_PATH` | `data/tally.sqlite` | SQLite database file |
| `MAX_UPLOAD_BYTES` | `10485760` | Maximum uploaded file size |

Run the schema migration explicitly if desired; startup also applies the idempotent migration:

```bash
npm run migrate
```

Run all tests with one command:

```bash
npm test
```

## API examples

Health check:

```bash
curl http://localhost:3000/health
```

Import XML (the multipart field name must be `file`):

```bash
curl -i -F "file=@fixtures/01_receipt_with_allocations.xml;type=application/xml" \
  http://localhost:3000/api/tally/imports
```

Use the returned `importId` to read details and vouchers:

```bash
curl http://localhost:3000/api/tally/imports/IMPORT_ID
curl http://localhost:3000/api/tally/imports/IMPORT_ID/vouchers
```

A first accepted upload returns `201`. Uploading the exact same bytes again, even under another filename, returns the original import with `200` and `"duplicate": true`. A `RESPONSE` document can be accepted with `201` and `status: "completed"` while its independent `tallyResponse.businessStatus` is `"failed"`.

Errors use a stable, non-sensitive shape:

```json
{
  "error": {
    "code": "invalid_xml",
    "message": "The uploaded file is not well-formed XML"
  }
}
```

## Design

### XML ownership and lossless values

The SAX parser first builds a small element tree for the required core implementation. Normalization then reads only direct children from each supported owner. It never performs descendant-wide tag searches. `ALLLEDGERENTRIES.LIST` and `LEDGERENTRIES.LIST` are visited in source order and retain their exact `sourceTag`; every required repeated `.LIST` remains an array.

Money, dates, quantities, rates, and boolean-like values are stored and returned as source strings. In particular, `ISDEEMEDPOSITIVE` never changes the sign of `AMOUNT`, and equal child rows are never merged.

Decoding supports UTF-8, UTF-8 BOM, UTF-16LE BOM, and UTF-16BE BOM. Illegal XML 1.0 character references are replaced with U+FFFD to permit recovery, and the import records a warning. The content hash and retained raw bytes always refer to the exact pre-decoding upload.

Unknown children under supported paths are not exposed as normalized fields. They produce a path-bearing warning, while the exact raw upload remains available internally for investigation.

### Persistence and idempotency

SQLite is a good fit for a self-contained take-home service. The model is relational for the relationships reviewers need to inspect:

- imports → vouchers
- vouchers → ledger and inventory entries
- ledger entries → bill and bank allocations
- inventory entries → batch and accounting allocations
- ledger, inventory, or accounting owners → rate details

Every repeated row stores a zero-based `source_position`. Warnings, errors, and the small Tally response diagnostic are JSON because they are variable diagnostic metadata rather than accounting relationships. The original bytes are stored as a BLOB on the import.

SHA-256 is calculated over the exact uploaded bytes. `imports.content_hash` has a database `UNIQUE` constraint, and `INSERT OR IGNORE` plus all child inserts run in one transaction. The constraint—not an application check-then-insert—selects the winner for concurrent identical requests, so only one voucher tree can be committed. WAL mode and a busy timeout support separate SQLite connections.

The schema is in [`migrations/001_initial.sql`](migrations/001_initial.sql).

### Security and operational behavior

Implemented controls:

- Configurable upload limit enforced while multipart content is read.
- DTD and entity declarations are rejected before parsing; the parser does not resolve external entities.
- XML content is treated only as data and is never executed.
- Raw accounting XML is not logged or exposed through the API.
- API errors omit stack traces, raw content, and filesystem paths.
- SQLite foreign keys and transactions prevent partial relationship trees.

For production I would also add authentication and tenant authorization, TLS at the edge, per-tenant rate and quota limits, malware scanning, encrypted object storage with retention policies, database encryption/managed secrets, audit events without financial payloads, metrics and alerting, request correlation IDs, dependency/container scanning, and isolated parser workers with CPU/time limits.

## 500 MB bounded-memory ingestion design

The core intentionally buffers uploads because its configured default limit is 10 MB. A production 500 MB path would differ as follows:

1. Stream the request to encrypted object storage (or a restricted temporary file) while incrementally computing SHA-256. Apply byte limits and backpressure during this copy; do not hold the multipart file or decoded XML in memory. A short HTTP request would finish after durable staging and enqueue a job, avoiding proxy/request timeouts.
2. Detect the BOM from the first bytes and feed an incremental decoder into a non-expanding SAX parser. Keep only the current voucher subtree. When `VOUCHER` closes, normalize and release it. For a `RESPONSE`, retain only its six direct scalar fields. Reject declarations before any entity expansion.
3. Insert vouchers in bounded transactions, for example 500–2,000 vouchers per chunk. Store a checkpoint containing the import id, raw object version, byte position where safely resumable, last completed source voucher index, and parser/version metadata. Because resuming XML at an arbitrary byte is unsafe, either replay from the beginning while skipping already committed indices or create validated chunk boundaries during staging.
4. Make rows unique by `(import_id, source_index)` and children by owner plus `source_position`, so replayed chunks are idempotent. Keep `content_hash` uniquely constrained. Mark the import completed only after the closing document boundary and final chunk commit.
5. Bound the job queue and worker concurrency so slow storage or database writes naturally backpressure parsing. Use separate staging, parse, and total-job deadlines rather than one long HTTP timeout. On cancellation or failure, retain the staged source and checkpoint for a limited investigation/retry window, then remove them through a lifecycle policy. Completed raw sources follow the accounting/audit retention policy rather than temporary-file cleanup.

This design trades a second pass on restart for simple, trustworthy XML resumption. For very large exports that restart frequently, the staging pass could additionally build a validated voucher-boundary index without interpreting voucher contents.

## Scope, assumptions, and status

Complete: all required core endpoints, both document roots, exact-byte hashing, atomic persistence, normalized relationship ownership, lossless string values, supplied encodings and sanitization, unknown-node warnings, empty collections, structured errors, raw retention, and automated behavioral/security tests.

Optional extensions attempted: none. The implementation does not claim per-voucher partial failure, streaming ingestion, the alternate `IMPORTRESULT` envelope, richer unknown-subtree storage, or a formal simultaneous-upload test. The atomic uniqueness mechanism is present, but concurrency is not claimed as an optional tested extension.

Sensible assumptions:

- Elements and attributes use the uppercase names in the supplied contract and are not namespace-normalized.
- Missing optional scalar fields return `null`; every documented collection always returns an array.
- `summary.errors` uses the non-negative `ERRORS` counter for a Tally response, or one when only a non-empty `LINEERROR` signals failure.
- The supplied `ENVELOPE/BODY/DATA/COLLECTION` core is required; other Tally envelope/report variants return `unsupported_document`.

Next work would be the staged streaming pipeline above, a simultaneous multi-connection/process idempotency test, migration version tracking for future schema changes, and tenant-aware object storage instead of keeping large raw sources in SQLite. Without streaming, the production risk is memory pressure on large inputs; the current upload limit contains that risk by rejecting them.

Approximate active implementation time: 1 hour (AI-assisted), within the six-hour limit.

AI disclosure: OpenAI Codex was used to inspect the provided contract and fixtures, scaffold the Node.js service, implement the parser/persistence/API, and write the tests and documentation. The resulting behavior was verified by running the full fixture-based test suite and direct normalization checks. A human submitter should review and be prepared to explain or modify each design decision before submission.

