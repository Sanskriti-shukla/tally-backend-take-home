'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
const { AppError } = require('./errors');
const { decodeAndParse } = require('./xml');
const { normalizeDocument } = require('./normalize');
const { ImportRepository } = require('./database');

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function createApp(options = {}) {
  const databasePath = options.databasePath || process.env.DATABASE_PATH ||
    path.join(__dirname, '..', 'data', 'tally.sqlite');
  const maxUploadBytes = positiveInteger(
    options.maxUploadBytes ?? process.env.MAX_UPLOAD_BYTES,
    10 * 1024 * 1024
  );
  const repository = options.repository || new ImportRepository(databasePath);
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxUploadBytes, files: 1, fields: 0 }
  });
  const app = express();
  app.disable('x-powered-by');

  app.get('/health', (_request, response) => {
    response.status(200).json({ status: 'ok' });
  });

  app.post('/api/tally/imports', upload.single('file'), (request, response, next) => {
    try {
      if (!request.file) {
        throw new AppError(400, 'file_required', "A multipart file field named 'file' is required");
      }
      const rawBytes = request.file.buffer;
      const contentHash = crypto.createHash('sha256').update(rawBytes).digest('hex');
      const parsed = decodeAndParse(rawBytes);
      const normalized = normalizeDocument(parsed.root, parsed.warnings);
      const saved = repository.saveImport({
        id: crypto.randomUUID(),
        contentHash,
        originalFilename: path.basename(request.file.originalname || 'upload.xml'),
        detectedEncoding: parsed.detectedEncoding,
        rawBytes,
        normalized,
        createdAt: new Date().toISOString()
      });
      response.status(saved.duplicate ? 200 : 201).json(
        repository.getUploadResult(saved.row, saved.duplicate)
      );
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/tally/imports/:importId', (request, response) => {
    const details = repository.getImport(request.params.importId);
    if (!details) {
      return response.status(404).json({
        error: { code: 'import_not_found', message: 'No import exists with that id' }
      });
    }
    return response.json(details);
  });

  app.get('/api/tally/imports/:importId/vouchers', (request, response) => {
    const vouchers = repository.getVouchers(request.params.importId);
    if (!vouchers) {
      return response.status(404).json({
        error: { code: 'import_not_found', message: 'No import exists with that id' }
      });
    }
    return response.json(vouchers);
  });

  app.use((_request, response) => {
    response.status(404).json({ error: { code: 'not_found', message: 'Route not found' } });
  });

  app.use((error, _request, response, _next) => {
    if (error instanceof multer.MulterError) {
      const isTooLarge = error.code === 'LIMIT_FILE_SIZE';
      return response.status(isTooLarge ? 413 : 400).json({
        error: {
          code: isTooLarge ? 'upload_too_large' : 'invalid_multipart',
          message: isTooLarge
            ? `Upload exceeds the configured ${maxUploadBytes}-byte limit`
            : 'The multipart upload is invalid or uses an unexpected field'
        }
      });
    }
    if (error instanceof AppError) {
      return response.status(error.status).json({
        error: { code: error.code, message: error.message }
      });
    }
    // Deliberately avoid returning or logging raw XML, stack traces, or local paths.
    console.error('Unhandled request error', { name: error.name, message: error.message });
    return response.status(500).json({
      error: { code: 'internal_error', message: 'The request could not be completed' }
    });
  });

  return { app, repository, maxUploadBytes };
}

module.exports = { createApp };

