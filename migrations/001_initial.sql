CREATE TABLE IF NOT EXISTS imports (
  id TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL UNIQUE,
  original_filename TEXT NOT NULL,
  document_type TEXT NOT NULL CHECK (document_type IN ('voucherExport', 'tallyResponse')),
  status TEXT NOT NULL CHECK (status IN ('completed', 'partial', 'failed')),
  detected_encoding TEXT NOT NULL,
  raw_bytes BLOB NOT NULL,
  voucher_count INTEGER NOT NULL,
  ledger_entry_count INTEGER NOT NULL,
  inventory_entry_count INTEGER NOT NULL,
  warning_count INTEGER NOT NULL,
  error_count INTEGER NOT NULL,
  warnings_json TEXT NOT NULL,
  errors_json TEXT NOT NULL,
  tally_response_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vouchers (
  import_id TEXT NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
  source_index INTEGER NOT NULL,
  vchtype TEXT,
  action TEXT,
  voucher_date TEXT,
  voucher_type TEXT,
  voucher_number TEXT,
  party_ledger_name TEXT,
  narration TEXT,
  warnings_json TEXT NOT NULL,
  PRIMARY KEY (import_id, source_index)
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id TEXT NOT NULL,
  voucher_index INTEGER NOT NULL,
  source_position INTEGER NOT NULL,
  source_tag TEXT NOT NULL,
  ledger_name TEXT,
  is_deemed_positive TEXT,
  amount TEXT,
  FOREIGN KEY (import_id, voucher_index) REFERENCES vouchers(import_id, source_index) ON DELETE CASCADE,
  UNIQUE (import_id, voucher_index, source_position)
);

CREATE TABLE IF NOT EXISTS bill_allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_entry_id INTEGER NOT NULL REFERENCES ledger_entries(id) ON DELETE CASCADE,
  source_position INTEGER NOT NULL,
  allocation_name TEXT,
  bill_type TEXT,
  amount TEXT,
  UNIQUE (ledger_entry_id, source_position)
);

CREATE TABLE IF NOT EXISTS bank_allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_entry_id INTEGER NOT NULL REFERENCES ledger_entries(id) ON DELETE CASCADE,
  source_position INTEGER NOT NULL,
  allocation_date TEXT,
  allocation_name TEXT,
  transaction_type TEXT,
  amount TEXT,
  UNIQUE (ledger_entry_id, source_position)
);

CREATE TABLE IF NOT EXISTS inventory_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id TEXT NOT NULL,
  voucher_index INTEGER NOT NULL,
  source_position INTEGER NOT NULL,
  source_tag TEXT NOT NULL,
  stock_item_name TEXT,
  is_deemed_positive TEXT,
  actual_qty TEXT,
  billed_qty TEXT,
  rate TEXT,
  amount TEXT,
  FOREIGN KEY (import_id, voucher_index) REFERENCES vouchers(import_id, source_index) ON DELETE CASCADE,
  UNIQUE (import_id, voucher_index, source_position)
);

CREATE TABLE IF NOT EXISTS batch_allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inventory_entry_id INTEGER NOT NULL REFERENCES inventory_entries(id) ON DELETE CASCADE,
  source_position INTEGER NOT NULL,
  godown_name TEXT,
  batch_name TEXT,
  actual_qty TEXT,
  billed_qty TEXT,
  amount TEXT,
  UNIQUE (inventory_entry_id, source_position)
);

CREATE TABLE IF NOT EXISTS accounting_allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inventory_entry_id INTEGER NOT NULL REFERENCES inventory_entries(id) ON DELETE CASCADE,
  source_position INTEGER NOT NULL,
  ledger_name TEXT,
  is_deemed_positive TEXT,
  amount TEXT,
  UNIQUE (inventory_entry_id, source_position)
);

CREATE TABLE IF NOT EXISTS rate_details (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_entry_id INTEGER REFERENCES ledger_entries(id) ON DELETE CASCADE,
  inventory_entry_id INTEGER REFERENCES inventory_entries(id) ON DELETE CASCADE,
  accounting_allocation_id INTEGER REFERENCES accounting_allocations(id) ON DELETE CASCADE,
  source_position INTEGER NOT NULL,
  duty_head TEXT,
  rate TEXT,
  CHECK (
    (ledger_entry_id IS NOT NULL) +
    (inventory_entry_id IS NOT NULL) +
    (accounting_allocation_id IS NOT NULL) = 1
  )
);

CREATE INDEX IF NOT EXISTS idx_vouchers_import ON vouchers(import_id, source_index);
CREATE INDEX IF NOT EXISTS idx_ledger_voucher ON ledger_entries(import_id, voucher_index, source_position);
CREATE INDEX IF NOT EXISTS idx_inventory_voucher ON inventory_entries(import_id, voucher_index, source_position);

