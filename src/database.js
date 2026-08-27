'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

function json(value) {
  return JSON.stringify(value);
}

function parseJson(value) {
  return JSON.parse(value);
}

class ImportRepository {
  constructor(databasePath) {
    if (databasePath !== ':memory:') fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    this.db = new Database(databasePath);
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    if (databasePath !== ':memory:') this.db.pragma('journal_mode = WAL');
    this.migrate();
    this.prepareStatements();
  }

  migrate() {
    const migrationPath = path.join(__dirname, '..', 'migrations', '001_initial.sql');
    this.db.exec(fs.readFileSync(migrationPath, 'utf8'));
    this.db.pragma('user_version = 1');
  }

  prepareStatements() {
    this.statements = {
      insertImport: this.db.prepare(`
        INSERT OR IGNORE INTO imports (
          id, content_hash, original_filename, document_type, status, detected_encoding,
          raw_bytes, voucher_count, ledger_entry_count, inventory_entry_count,
          warning_count, error_count, warnings_json, errors_json, tally_response_json, created_at
        ) VALUES (
          @id, @contentHash, @originalFilename, @documentType, @status, @detectedEncoding,
          @rawBytes, @vouchers, @ledgerEntries, @inventoryEntries,
          @warnings, @errors, @warningsJson, @errorsJson, @tallyResponseJson, @createdAt
        )
      `),
      importByHash: this.db.prepare('SELECT * FROM imports WHERE content_hash = ?'),
      importById: this.db.prepare('SELECT * FROM imports WHERE id = ?'),
      insertVoucher: this.db.prepare(`
        INSERT INTO vouchers (
          import_id, source_index, vchtype, action, voucher_date, voucher_type,
          voucher_number, party_ledger_name, narration, warnings_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertLedger: this.db.prepare(`
        INSERT INTO ledger_entries (
          import_id, voucher_index, source_position, source_tag,
          ledger_name, is_deemed_positive, amount
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `),
      insertBill: this.db.prepare(`
        INSERT INTO bill_allocations (
          ledger_entry_id, source_position, allocation_name, bill_type, amount
        ) VALUES (?, ?, ?, ?, ?)
      `),
      insertBank: this.db.prepare(`
        INSERT INTO bank_allocations (
          ledger_entry_id, source_position, allocation_date, allocation_name,
          transaction_type, amount
        ) VALUES (?, ?, ?, ?, ?, ?)
      `),
      insertInventory: this.db.prepare(`
        INSERT INTO inventory_entries (
          import_id, voucher_index, source_position, source_tag, stock_item_name,
          is_deemed_positive, actual_qty, billed_qty, rate, amount
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertBatch: this.db.prepare(`
        INSERT INTO batch_allocations (
          inventory_entry_id, source_position, godown_name, batch_name,
          actual_qty, billed_qty, amount
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `),
      insertAccounting: this.db.prepare(`
        INSERT INTO accounting_allocations (
          inventory_entry_id, source_position, ledger_name, is_deemed_positive, amount
        ) VALUES (?, ?, ?, ?, ?)
      `),
      insertRate: this.db.prepare(`
        INSERT INTO rate_details (
          ledger_entry_id, inventory_entry_id, accounting_allocation_id,
          source_position, duty_head, rate
        ) VALUES (?, ?, ?, ?, ?, ?)
      `),
      vouchers: this.db.prepare('SELECT * FROM vouchers WHERE import_id = ? ORDER BY source_index'),
      ledgers: this.db.prepare('SELECT * FROM ledger_entries WHERE import_id = ? ORDER BY voucher_index, source_position'),
      bills: this.db.prepare(`
        SELECT b.* FROM bill_allocations b
        JOIN ledger_entries l ON l.id = b.ledger_entry_id
        WHERE l.import_id = ? ORDER BY b.ledger_entry_id, b.source_position
      `),
      banks: this.db.prepare(`
        SELECT b.* FROM bank_allocations b
        JOIN ledger_entries l ON l.id = b.ledger_entry_id
        WHERE l.import_id = ? ORDER BY b.ledger_entry_id, b.source_position
      `),
      inventories: this.db.prepare('SELECT * FROM inventory_entries WHERE import_id = ? ORDER BY voucher_index, source_position'),
      batches: this.db.prepare(`
        SELECT b.* FROM batch_allocations b
        JOIN inventory_entries i ON i.id = b.inventory_entry_id
        WHERE i.import_id = ? ORDER BY b.inventory_entry_id, b.source_position
      `),
      accountings: this.db.prepare(`
        SELECT a.* FROM accounting_allocations a
        JOIN inventory_entries i ON i.id = a.inventory_entry_id
        WHERE i.import_id = ? ORDER BY a.inventory_entry_id, a.source_position
      `),
      rates: this.db.prepare(`
        SELECT r.* FROM rate_details r
        LEFT JOIN ledger_entries l ON l.id = r.ledger_entry_id
        LEFT JOIN inventory_entries i ON i.id = r.inventory_entry_id
        LEFT JOIN accounting_allocations a ON a.id = r.accounting_allocation_id
        LEFT JOIN inventory_entries ai ON ai.id = a.inventory_entry_id
        WHERE l.import_id = ? OR i.import_id = ? OR ai.import_id = ?
        ORDER BY r.source_position
      `)
    };

    this.persistTransaction = this.db.transaction((record) => {
      const result = this.statements.insertImport.run({
        id: record.id,
        contentHash: record.contentHash,
        originalFilename: record.originalFilename,
        documentType: record.normalized.documentType,
        status: 'completed',
        detectedEncoding: record.detectedEncoding,
        rawBytes: record.rawBytes,
        ...record.normalized.summary,
        warningsJson: json(record.normalized.warnings),
        errorsJson: json(record.normalized.errors),
        tallyResponseJson: record.normalized.tallyResponse ? json(record.normalized.tallyResponse) : null,
        createdAt: record.createdAt
      });

      if (result.changes === 0) {
        return { row: this.statements.importByHash.get(record.contentHash), duplicate: true };
      }

      for (const voucher of record.normalized.vouchers) {
        this.insertVoucherTree(record.id, voucher);
      }
      return { row: this.statements.importById.get(record.id), duplicate: false };
    });
  }

  insertRates(rates, owner) {
    rates.forEach((rate, index) => {
      this.statements.insertRate.run(
        owner.ledgerEntryId ?? null,
        owner.inventoryEntryId ?? null,
        owner.accountingAllocationId ?? null,
        index,
        rate.dutyHead,
        rate.rate
      );
    });
  }

  insertVoucherTree(importId, voucher) {
    this.statements.insertVoucher.run(
      importId, voucher.sourceIndex, voucher.attributes.VCHTYPE, voucher.attributes.ACTION,
      voucher.date, voucher.voucherType, voucher.voucherNumber, voucher.partyLedgerName,
      voucher.narration, json(voucher.warnings)
    );

    voucher.ledgerEntries.forEach((ledger, ledgerIndex) => {
      const ledgerId = Number(this.statements.insertLedger.run(
        importId, voucher.sourceIndex, ledgerIndex, ledger.sourceTag,
        ledger.ledgerName, ledger.isDeemedPositive, ledger.amount
      ).lastInsertRowid);
      ledger.billAllocations.forEach((bill, index) => this.statements.insertBill.run(
        ledgerId, index, bill.name, bill.billType, bill.amount
      ));
      ledger.bankAllocations.forEach((bank, index) => this.statements.insertBank.run(
        ledgerId, index, bank.date, bank.name, bank.transactionType, bank.amount
      ));
      this.insertRates(ledger.rateDetails, { ledgerEntryId: ledgerId });
    });

    voucher.inventoryEntries.forEach((inventory, inventoryIndex) => {
      const inventoryId = Number(this.statements.insertInventory.run(
        importId, voucher.sourceIndex, inventoryIndex, inventory.sourceTag,
        inventory.stockItemName, inventory.isDeemedPositive, inventory.actualQty,
        inventory.billedQty, inventory.rate, inventory.amount
      ).lastInsertRowid);
      inventory.batchAllocations.forEach((batch, index) => this.statements.insertBatch.run(
        inventoryId, index, batch.godownName, batch.batchName,
        batch.actualQty, batch.billedQty, batch.amount
      ));
      inventory.accountingAllocations.forEach((allocation, index) => {
        const accountingId = Number(this.statements.insertAccounting.run(
          inventoryId, index, allocation.ledgerName, allocation.isDeemedPositive, allocation.amount
        ).lastInsertRowid);
        this.insertRates(allocation.rateDetails, { accountingAllocationId: accountingId });
      });
      this.insertRates(inventory.rateDetails, { inventoryEntryId: inventoryId });
    });
  }

  saveImport(record) {
    return this.persistTransaction(record);
  }

  getImport(id) {
    const row = this.statements.importById.get(id);
    return row ? this.toDetails(row) : null;
  }

  toDetails(row) {
    const details = {
      importId: row.id,
      documentType: row.document_type,
      status: row.status,
      contentHash: row.content_hash,
      detectedEncoding: row.detected_encoding,
      summary: {
        vouchers: row.voucher_count,
        ledgerEntries: row.ledger_entry_count,
        inventoryEntries: row.inventory_entry_count,
        warnings: row.warning_count,
        errors: row.error_count
      },
      warnings: parseJson(row.warnings_json),
      errors: parseJson(row.errors_json)
    };
    if (row.tally_response_json) details.tallyResponse = parseJson(row.tally_response_json);
    return details;
  }

  getUploadResult(row, duplicate) {
    const details = this.toDetails(row);
    return {
      importId: details.importId,
      documentType: details.documentType,
      status: details.status,
      duplicate,
      summary: details.summary
    };
  }

  getVouchers(importId) {
    if (!this.statements.importById.get(importId)) return null;
    const voucherRows = this.statements.vouchers.all(importId);
    const ledgerRows = this.statements.ledgers.all(importId);
    const inventoryRows = this.statements.inventories.all(importId);
    const billRows = this.statements.bills.all(importId);
    const bankRows = this.statements.banks.all(importId);
    const batchRows = this.statements.batches.all(importId);
    const accountingRows = this.statements.accountings.all(importId);
    const rateRows = this.statements.rates.all(importId, importId, importId);

    const by = (rows, key, value) => rows.filter((row) => row[key] === value);
    const mapRates = (ownerKey, ownerId) => by(rateRows, ownerKey, ownerId).map((rate) => ({
      dutyHead: rate.duty_head,
      rate: rate.rate
    }));

    const items = voucherRows.map((voucher) => ({
      source: {
        importId,
        contentHash: this.statements.importById.get(importId).content_hash,
        voucherIndex: voucher.source_index
      },
      attributes: {
        VCHTYPE: voucher.vchtype,
        ACTION: voucher.action
      },
      date: voucher.voucher_date,
      voucherType: voucher.voucher_type,
      voucherNumber: voucher.voucher_number,
      partyLedgerName: voucher.party_ledger_name,
      narration: voucher.narration,
      ledgerEntries: ledgerRows.filter((ledger) => ledger.voucher_index === voucher.source_index).map((ledger) => ({
        sourceTag: ledger.source_tag,
        ledgerName: ledger.ledger_name,
        isDeemedPositive: ledger.is_deemed_positive,
        amount: ledger.amount,
        billAllocations: by(billRows, 'ledger_entry_id', ledger.id).map((bill) => ({
          name: bill.allocation_name,
          billType: bill.bill_type,
          amount: bill.amount
        })),
        bankAllocations: by(bankRows, 'ledger_entry_id', ledger.id).map((bank) => ({
          date: bank.allocation_date,
          name: bank.allocation_name,
          transactionType: bank.transaction_type,
          amount: bank.amount
        })),
        rateDetails: mapRates('ledger_entry_id', ledger.id)
      })),
      inventoryEntries: inventoryRows.filter((inventory) => inventory.voucher_index === voucher.source_index).map((inventory) => ({
        sourceTag: inventory.source_tag,
        stockItemName: inventory.stock_item_name,
        isDeemedPositive: inventory.is_deemed_positive,
        actualQty: inventory.actual_qty,
        billedQty: inventory.billed_qty,
        rate: inventory.rate,
        amount: inventory.amount,
        batchAllocations: by(batchRows, 'inventory_entry_id', inventory.id).map((batch) => ({
          godownName: batch.godown_name,
          batchName: batch.batch_name,
          actualQty: batch.actual_qty,
          billedQty: batch.billed_qty,
          amount: batch.amount
        })),
        accountingAllocations: by(accountingRows, 'inventory_entry_id', inventory.id).map((allocation) => ({
          ledgerName: allocation.ledger_name,
          isDeemedPositive: allocation.is_deemed_positive,
          amount: allocation.amount,
          rateDetails: mapRates('accounting_allocation_id', allocation.id)
        })),
        rateDetails: mapRates('inventory_entry_id', inventory.id)
      })),
      warnings: parseJson(voucher.warnings_json)
    }));
    return { items, count: items.length };
  }

  close() {
    this.db.close();
  }
}

module.exports = { ImportRepository };

