'use strict';

const express = require('express');
const { SafeUploadStorageService } = require('./uploadStorageService');
const { createUploadError } = require('./fileValidator');

function createUploadApp(options = {}) {
  const storageService = options.storageService || new SafeUploadStorageService(options);
  const app = express();
  app.use(express.json({ limit: '4mb' }));

  function extractActor(req) {
    const userId = req.headers['x-user-id'];
    const siteId = req.headers['x-user-site'];
    const role = req.headers['x-user-role'];
    if (!userId || !role) {
      return null;
    }
    return { userId, siteId, role };
  }

  app.post('/api/sites/:siteId/uploads', (req, res, next) => {
    try {
      const actor = extractActor(req);
      const { purpose, originalFilename, mimeType, contentBase64 } = req.body || {};
      if (typeof contentBase64 !== 'string') {
        throw createUploadError('INVALID_PAYLOAD', "Field 'contentBase64' is required.", 400);
      }
      const buffer = Buffer.from(contentBase64, 'base64');

      const record = storageService.uploadFile({
        actor,
        siteId: req.params.siteId,
        purpose,
        originalFilename,
        declaredMimeType: mimeType,
        buffer
      });

      return res.status(201).json({
        success: true,
        message: 'File validated, promoted to private storage, and indexed.',
        data: record
      });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/uploads/:fileId', (req, res, next) => {
    try {
      const actor = extractActor(req);
      const result = storageService.downloadFile({
        actor,
        fileId: req.params.fileId
      });

      for (const [header, value] of Object.entries(result.safeHeaders)) {
        res.setHeader(header, value);
      }
      return res.status(200).send(result.content);
    } catch (err) {
      return next(err);
    }
  });

  app.use((err, _req, res, _next) => {
    const status = err.status || 500;
    return res.status(status).json({
      success: false,
      error: {
        code: err.code || 'INTERNAL_STORAGE_ERROR',
        message: status >= 500 ? 'Storage operation failed safely.' : err.message
      }
    });
  });

  return { app, storageService };
}

module.exports = { createUploadApp };
