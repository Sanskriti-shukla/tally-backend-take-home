'use strict';

const { AppError } = require('./errors');

const childElements = (node, name) => node.children.filter((child) => child.name === name);
const firstChild = (node, name) => childElements(node, name)[0];
const text = (node) => node ? node.textParts.join('').trim() : null;
const scalar = (node, name) => text(firstChild(node, name));

function unknownWarnings(node, allowedNames, path) {
  const allowed = new Set(allowedNames);
  return node.children
    .filter((child) => !allowed.has(child.name))
    .map((child) => ({
      code: 'unknown_node_not_normalized',
      message: `${path}/${child.name} was retained in the raw source but was not normalized`,
      path: `${path}/${child.name}`
    }));
}

function normalizeRateDetails(parent, path, warnings) {
  return childElements(parent, 'RATEDETAILS.LIST').map((node, index) => {
    warnings.push(...unknownWarnings(node, ['GSTRATEDUTYHEAD', 'GSTRATE'], `${path}/RATEDETAILS.LIST[${index}]`));
    return {
      dutyHead: scalar(node, 'GSTRATEDUTYHEAD'),
      rate: scalar(node, 'GSTRATE')
    };
  });
}

function normalizeLedger(node, sourceTag, ledgerIndex, warnings) {
  const path = `VOUCHER/ledgerEntries[${ledgerIndex}]`;
  warnings.push(...unknownWarnings(node, [
    'LEDGERNAME', 'ISDEEMEDPOSITIVE', 'AMOUNT', 'BILLALLOCATIONS.LIST',
    'BANKALLOCATIONS.LIST', 'RATEDETAILS.LIST'
  ], path));

  const billAllocations = childElements(node, 'BILLALLOCATIONS.LIST').map((bill, index) => {
    warnings.push(...unknownWarnings(bill, ['NAME', 'BILLTYPE', 'AMOUNT'], `${path}/billAllocations[${index}]`));
    return {
      name: scalar(bill, 'NAME'),
      billType: scalar(bill, 'BILLTYPE'),
      amount: scalar(bill, 'AMOUNT')
    };
  });
  const bankAllocations = childElements(node, 'BANKALLOCATIONS.LIST').map((bank, index) => {
    warnings.push(...unknownWarnings(bank, ['DATE', 'NAME', 'TRANSACTIONTYPE', 'AMOUNT'], `${path}/bankAllocations[${index}]`));
    return {
      date: scalar(bank, 'DATE'),
      name: scalar(bank, 'NAME'),
      transactionType: scalar(bank, 'TRANSACTIONTYPE'),
      amount: scalar(bank, 'AMOUNT')
    };
  });

  return {
    sourceTag,
    ledgerName: scalar(node, 'LEDGERNAME'),
    isDeemedPositive: scalar(node, 'ISDEEMEDPOSITIVE'),
    amount: scalar(node, 'AMOUNT'),
    billAllocations,
    bankAllocations,
    rateDetails: normalizeRateDetails(node, path, warnings)
  };
}

function normalizeInventory(node, inventoryIndex, warnings) {
  const path = `VOUCHER/inventoryEntries[${inventoryIndex}]`;
  warnings.push(...unknownWarnings(node, [
    'STOCKITEMNAME', 'ISDEEMEDPOSITIVE', 'ACTUALQTY', 'BILLEDQTY', 'RATE', 'AMOUNT',
    'BATCHALLOCATIONS.LIST', 'ACCOUNTINGALLOCATIONS.LIST', 'RATEDETAILS.LIST'
  ], path));

  const batchAllocations = childElements(node, 'BATCHALLOCATIONS.LIST').map((batch, index) => {
    warnings.push(...unknownWarnings(batch, [
      'GODOWNNAME', 'BATCHNAME', 'ACTUALQTY', 'BILLEDQTY', 'AMOUNT'
    ], `${path}/batchAllocations[${index}]`));
    return {
      godownName: scalar(batch, 'GODOWNNAME'),
      batchName: scalar(batch, 'BATCHNAME'),
      actualQty: scalar(batch, 'ACTUALQTY'),
      billedQty: scalar(batch, 'BILLEDQTY'),
      amount: scalar(batch, 'AMOUNT')
    };
  });

  const accountingAllocations = childElements(node, 'ACCOUNTINGALLOCATIONS.LIST').map((allocation, index) => {
    const allocationPath = `${path}/accountingAllocations[${index}]`;
    warnings.push(...unknownWarnings(allocation, [
      'LEDGERNAME', 'ISDEEMEDPOSITIVE', 'AMOUNT', 'RATEDETAILS.LIST'
    ], allocationPath));
    return {
      ledgerName: scalar(allocation, 'LEDGERNAME'),
      isDeemedPositive: scalar(allocation, 'ISDEEMEDPOSITIVE'),
      amount: scalar(allocation, 'AMOUNT'),
      rateDetails: normalizeRateDetails(allocation, allocationPath, warnings)
    };
  });

  return {
    sourceTag: 'ALLINVENTORYENTRIES.LIST',
    stockItemName: scalar(node, 'STOCKITEMNAME'),
    isDeemedPositive: scalar(node, 'ISDEEMEDPOSITIVE'),
    actualQty: scalar(node, 'ACTUALQTY'),
    billedQty: scalar(node, 'BILLEDQTY'),
    rate: scalar(node, 'RATE'),
    amount: scalar(node, 'AMOUNT'),
    batchAllocations,
    accountingAllocations,
    rateDetails: normalizeRateDetails(node, path, warnings)
  };
}

function normalizeVoucher(node, voucherIndex) {
  const warnings = unknownWarnings(node, [
    'DATE', 'VOUCHERTYPENAME', 'VOUCHERNUMBER', 'PARTYLEDGERNAME', 'NARRATION',
    'ALLLEDGERENTRIES.LIST', 'LEDGERENTRIES.LIST', 'ALLINVENTORYENTRIES.LIST'
  ], `VOUCHER[${voucherIndex}]`);

  for (const attributeName of Object.keys(node.attributes)) {
    if (attributeName !== 'VCHTYPE' && attributeName !== 'ACTION') {
      warnings.push({
        code: 'unknown_attribute_not_normalized',
        message: `VOUCHER[${voucherIndex}]/@${attributeName} was retained in the raw source but was not normalized`,
        path: `VOUCHER[${voucherIndex}]/@${attributeName}`
      });
    }
  }

  const ledgerEntries = [];
  const inventoryEntries = [];
  for (const child of node.children) {
    if (child.name === 'ALLLEDGERENTRIES.LIST' || child.name === 'LEDGERENTRIES.LIST') {
      ledgerEntries.push(normalizeLedger(child, child.name, ledgerEntries.length, warnings));
    } else if (child.name === 'ALLINVENTORYENTRIES.LIST') {
      inventoryEntries.push(normalizeInventory(child, inventoryEntries.length, warnings));
    }
  }

  return {
    sourceIndex: voucherIndex,
    attributes: {
      VCHTYPE: node.attributes.VCHTYPE ?? null,
      ACTION: node.attributes.ACTION ?? null
    },
    date: scalar(node, 'DATE'),
    voucherType: scalar(node, 'VOUCHERTYPENAME'),
    voucherNumber: scalar(node, 'VOUCHERNUMBER'),
    partyLedgerName: scalar(node, 'PARTYLEDGERNAME'),
    narration: scalar(node, 'NARRATION'),
    ledgerEntries,
    inventoryEntries,
    warnings
  };
}

function normalizeEnvelope(root, initialWarnings) {
  const warnings = [...initialWarnings];
  warnings.push(...unknownWarnings(root, ['HEADER', 'BODY'], 'ENVELOPE'));
  const voucherNodes = [];

  for (const body of childElements(root, 'BODY')) {
    warnings.push(...unknownWarnings(body, ['DATA'], 'ENVELOPE/BODY'));
    for (const data of childElements(body, 'DATA')) {
      warnings.push(...unknownWarnings(data, ['COLLECTION'], 'ENVELOPE/BODY/DATA'));
      for (const collection of childElements(data, 'COLLECTION')) {
        warnings.push(...unknownWarnings(collection, ['VOUCHER'], 'ENVELOPE/BODY/DATA/COLLECTION'));
        voucherNodes.push(...childElements(collection, 'VOUCHER'));
      }
    }
  }

  if (childElements(root, 'BODY').length === 0) {
    throw new AppError(422, 'unsupported_document', 'ENVELOPE must contain BODY/DATA/COLLECTION');
  }
  const hasCollection = childElements(root, 'BODY').some((body) =>
    childElements(body, 'DATA').some((data) => childElements(data, 'COLLECTION').length > 0));
  if (!hasCollection) {
    throw new AppError(422, 'unsupported_document', 'ENVELOPE must contain BODY/DATA/COLLECTION');
  }

  const vouchers = voucherNodes.map(normalizeVoucher);
  const voucherWarningCount = vouchers.reduce((sum, voucher) => sum + voucher.warnings.length, 0);
  return {
    documentType: 'voucherExport',
    vouchers,
    tallyResponse: null,
    warnings,
    errors: [],
    summary: {
      vouchers: vouchers.length,
      ledgerEntries: vouchers.reduce((sum, voucher) => sum + voucher.ledgerEntries.length, 0),
      inventoryEntries: vouchers.reduce((sum, voucher) => sum + voucher.inventoryEntries.length, 0),
      warnings: warnings.length + voucherWarningCount,
      errors: 0
    }
  };
}

function counterIsGreaterThanZero(value) {
  if (!/^\d+$/.test(value || '')) return false;
  return BigInt(value) > 0n;
}

function counterAsSummaryCount(value) {
  if (!/^\d+$/.test(value || '')) return 0;
  const parsed = BigInt(value);
  return parsed <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(parsed) : 1;
}

function normalizeResponse(root, initialWarnings) {
  const names = ['CREATED', 'ALTERED', 'DELETED', 'IGNORED', 'ERRORS'];
  const warnings = [
    ...initialWarnings,
    ...unknownWarnings(root, [...names, 'LINEERROR'], 'RESPONSE')
  ];
  const counters = Object.fromEntries(names.map((name) => [name, scalar(root, name) ?? '0']));
  const lineError = scalar(root, 'LINEERROR') ?? '';
  const failed = counterIsGreaterThanZero(counters.ERRORS) || lineError.length > 0;
  const errors = failed ? [{
    code: 'tally_business_error',
    message: lineError || `Tally reported ERRORS=${counters.ERRORS}`
  }] : [];
  const errorCount = Math.max(counterAsSummaryCount(counters.ERRORS), lineError ? 1 : 0);

  return {
    documentType: 'tallyResponse',
    vouchers: [],
    warnings,
    errors,
    tallyResponse: {
      businessStatus: failed ? 'failed' : 'succeeded',
      counters,
      lineError
    },
    summary: {
      vouchers: 0,
      ledgerEntries: 0,
      inventoryEntries: 0,
      warnings: warnings.length,
      errors: errorCount
    }
  };
}

function normalizeDocument(root, initialWarnings = []) {
  if (root.name === 'ENVELOPE') return normalizeEnvelope(root, initialWarnings);
  if (root.name === 'RESPONSE') return normalizeResponse(root, initialWarnings);
  throw new AppError(422, 'unsupported_document', 'Supported XML roots are ENVELOPE and RESPONSE');
}

module.exports = { normalizeDocument };

