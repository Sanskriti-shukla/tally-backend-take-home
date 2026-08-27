'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createApp } = require('../src/app');

const fixturePath = (name) => path.join(__dirname, '..', 'fixtures', name);

async function withService(callback, options = {}) {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'tally-import-test-'));
  const service = createApp({
    databasePath: path.join(temporaryDirectory, 'test.sqlite'),
    ...options
  });
  const server = await new Promise((resolve) => {
    const listening = service.app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    await callback({ ...service, baseUrl });
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    service.repository.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

async function upload(baseUrl, bytes, filename = 'input.xml') {
  const body = new FormData();
  body.append('file', new Blob([bytes], { type: 'application/xml' }), filename);
  const response = await fetch(`${baseUrl}/api/tally/imports`, { method: 'POST', body });
  return { response, body: await response.json() };
}

test('health endpoint reports a running service', async () => {
  await withService(async ({ baseUrl }) => {
    const response = await fetch(`${baseUrl}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok' });
  });
});

test('repeated ledger entries stay separate, ordered, signed, and relationally persisted', async () => {
  await withService(async ({ baseUrl, repository }) => {
    const bytes = fs.readFileSync(fixturePath('01_receipt_with_allocations.xml'));
    const imported = await upload(baseUrl, bytes, 'receipt.xml');
    assert.equal(imported.response.status, 201);
    assert.deepEqual(imported.body.summary, {
      vouchers: 1, ledgerEntries: 2, inventoryEntries: 0, warnings: 0, errors: 0
    });

    const response = await fetch(`${baseUrl}/api/tally/imports/${imported.body.importId}/vouchers`);
    const vouchers = await response.json();
    assert.equal(vouchers.count, 1);
    assert.deepEqual(vouchers.items[0].ledgerEntries.map((entry) => entry.ledgerName), [
      'Demo Bank', 'Demo Customer'
    ]);
    assert.deepEqual(vouchers.items[0].ledgerEntries.map((entry) => entry.amount), [
      '1250.00', '-1250.00'
    ]);
    assert.equal(vouchers.items[0].ledgerEntries[0].bankAllocations[0].amount, '1250.00');
    assert.equal(vouchers.items[0].ledgerEntries[1].billAllocations[0].amount, '-1250.00');
    assert.equal(repository.db.prepare('SELECT count(*) AS count FROM ledger_entries').get().count, 2);
    assert.equal(repository.db.prepare('SELECT length(raw_bytes) AS size FROM imports').get().size, bytes.length);
  });
});

test('ledger, bill, inventory, batch, accounting, and rate values keep their direct owners', async () => {
  await withService(async ({ baseUrl }) => {
    const imported = await upload(
      baseUrl,
      fs.readFileSync(fixturePath('02_sales_invoice_nested.xml')),
      'sales.xml'
    );
    const vouchersResponse = await fetch(`${baseUrl}/api/tally/imports/${imported.body.importId}/vouchers`);
    const voucher = (await vouchersResponse.json()).items[0];

    assert.equal(voucher.ledgerEntries[0].amount, '-118.00');
    assert.equal(voucher.ledgerEntries[0].billAllocations[0].amount, '-118.00');
    assert.deepEqual(voucher.ledgerEntries.slice(1).map((entry) => entry.sourceTag), [
      'LEDGERENTRIES.LIST', 'LEDGERENTRIES.LIST'
    ]);
    assert.deepEqual(voucher.ledgerEntries.slice(1).map((entry) => entry.rateDetails[0].dutyHead), [
      'CGST', 'SGST/UTGST'
    ]);

    const inventory = voucher.inventoryEntries[0];
    assert.equal(inventory.amount, '100.00');
    assert.equal(inventory.actualQty, '2 PCS');
    assert.equal(inventory.rate, '50.00/PCS');
    assert.equal(inventory.batchAllocations[0].amount, '100.00');
    assert.equal(inventory.accountingAllocations[0].amount, '100.00');
    assert.deepEqual(inventory.accountingAllocations[0].rateDetails, [
      { dutyHead: 'CGST', rate: '9' },
      { dutyHead: 'SGST/UTGST', rate: '9' }
    ]);
    assert.deepEqual(inventory.rateDetails, []);
  });
});

test('exact duplicate bytes under another filename return the stable original import', async () => {
  await withService(async ({ baseUrl, repository }) => {
    const original = fs.readFileSync(fixturePath('01_receipt_with_allocations.xml'));
    const duplicate = fs.readFileSync(fixturePath('06_duplicate_receipt.xml'));
    assert.deepEqual(original, duplicate);

    const first = await upload(baseUrl, original, 'first-name.xml');
    const second = await upload(baseUrl, duplicate, 'different-name.xml');
    assert.equal(first.response.status, 201);
    assert.equal(second.response.status, 200);
    assert.equal(first.body.importId, second.body.importId);
    assert.equal(second.body.duplicate, true);
    assert.equal(repository.db.prepare('SELECT count(*) AS count FROM imports').get().count, 1);
    assert.equal(repository.db.prepare('SELECT count(*) AS count FROM vouchers').get().count, 1);
  });
});

test('UTF-16 control-reference recovery and UTF-8 BOM detection are recorded correctly', async () => {
  await withService(async ({ baseUrl }) => {
    const utf16 = await upload(
      baseUrl,
      fs.readFileSync(fixturePath('04_utf16_invalid_control_ref.xml')),
      'journal.xml'
    );
    assert.equal(utf16.response.status, 201);
    const detailsResponse = await fetch(`${baseUrl}/api/tally/imports/${utf16.body.importId}`);
    const details = await detailsResponse.json();
    assert.equal(details.detectedEncoding, 'UTF-16LE');
    assert.equal(details.summary.warnings, 1);
    assert.equal(details.warnings[0].code, 'invalid_xml_character_reference_replaced');
    assert.match(details.contentHash, /^[a-f0-9]{64}$/);

    const vouchersResponse = await fetch(`${baseUrl}/api/tally/imports/${utf16.body.importId}/vouchers`);
    assert.match((await vouchersResponse.json()).items[0].narration, /\uFFFD/);

    const bomBytes = fs.readFileSync(fixturePath('07_utf8_bom_payment.xml'));
    const bom = await upload(baseUrl, bomBytes, 'bom.xml');
    const bomDetails = await (await fetch(`${baseUrl}/api/tally/imports/${bom.body.importId}`)).json();
    assert.equal(bomDetails.detectedEncoding, 'UTF-8');
    assert.equal(bomDetails.contentHash, crypto.createHash('sha256').update(bomBytes).digest('hex'));
  });
});

test('Tally business failure remains an accepted completed import with zero vouchers', async () => {
  await withService(async ({ baseUrl }) => {
    const imported = await upload(
      baseUrl,
      fs.readFileSync(fixturePath('03_tally_error_response.xml')),
      'response.xml'
    );
    assert.equal(imported.response.status, 201);
    assert.equal(imported.body.status, 'completed');
    assert.equal(imported.body.documentType, 'tallyResponse');
    assert.equal(imported.body.summary.errors, 1);

    const details = await (await fetch(`${baseUrl}/api/tally/imports/${imported.body.importId}`)).json();
    assert.equal(details.tallyResponse.businessStatus, 'failed');
    assert.equal(details.tallyResponse.counters.ERRORS, '1');
    assert.equal(details.tallyResponse.lineError, 'Demo ledger does not exist');
    const vouchers = await (await fetch(`${baseUrl}/api/tally/imports/${imported.body.importId}/vouchers`)).json();
    assert.deepEqual(vouchers, { items: [], count: 0 });
  });
});

test('empty collections and unknown children are safe and do not invent vouchers or fields', async () => {
  await withService(async ({ baseUrl }) => {
    const empty = await upload(
      baseUrl,
      fs.readFileSync(fixturePath('05_empty_collection.xml')),
      'empty.xml'
    );
    assert.equal(empty.response.status, 201);
    assert.equal(empty.body.summary.vouchers, 0);

    const unknownXml = Buffer.from(`<?xml version="1.0"?>
      <ENVELOPE><BODY><DATA><COLLECTION><VOUCHER VCHTYPE="Journal" ACTION="Create">
      <DATE>20260801</DATE><VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>
      <VOUCHERNUMBER>J-UNKNOWN</VOUCHERNUMBER><CUSTOMFIELD>private source value</CUSTOMFIELD>
      </VOUCHER></COLLECTION></DATA></BODY></ENVELOPE>`);
    const unknown = await upload(baseUrl, unknownXml, 'unknown.xml');
    assert.equal(unknown.response.status, 201);
    assert.equal(unknown.body.summary.vouchers, 1);
    assert.equal(unknown.body.summary.warnings, 1);
    const vouchers = await (await fetch(`${baseUrl}/api/tally/imports/${unknown.body.importId}/vouchers`)).json();
    assert.equal(vouchers.items[0].CUSTOMFIELD, undefined);
    assert.equal(vouchers.items[0].warnings[0].code, 'unknown_node_not_normalized');
  });
});

test('DTD declarations are rejected and upload limits return structured errors', async () => {
  await withService(async ({ baseUrl }) => {
    const unsafe = Buffer.from('<!DOCTYPE x [<!ENTITY secret SYSTEM "file:///etc/passwd">]><ENVELOPE/>');
    const rejected = await upload(baseUrl, unsafe, 'unsafe.xml');
    assert.equal(rejected.response.status, 422);
    assert.equal(rejected.body.error.code, 'unsafe_xml');
    assert.equal(JSON.stringify(rejected.body).includes('file:///etc/passwd'), false);
  });

  await withService(async ({ baseUrl }) => {
    const tooLarge = await upload(baseUrl, Buffer.alloc(33, 0x20), 'large.xml');
    assert.equal(tooLarge.response.status, 413);
    assert.equal(tooLarge.body.error.code, 'upload_too_large');
  }, { maxUploadBytes: 32 });
});

