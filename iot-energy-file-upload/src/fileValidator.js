'use strict';

const crypto = require('node:crypto');

const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024; // 2 MiB hard cap per upload

const PURPOSE_RULES = Object.freeze({
  'telemetry-csv': {
    allowedMimeTypes: ['text/csv'],
    maxBytes: MAX_FILE_SIZE_BYTES
  },
  'alert-evidence': {
    allowedMimeTypes: ['image/png', 'image/jpeg', 'application/pdf'],
    maxBytes: MAX_FILE_SIZE_BYTES
  }
});

function createUploadError(code, message, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function hasMagicPrefix(buffer, bytes) {
  if (buffer.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (buffer[i] !== bytes[i]) return false;
  }
  return true;
}

/**
 * Inspects file magic bytes or strict CSV structure instead of trusting filename extensions.
 */
function inspectFileContent(buffer, declaredMimeType, purpose) {
  if (declaredMimeType === 'image/png') {
    const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (!hasMagicPrefix(buffer, pngSig)) {
      throw createUploadError(
        'SPOOFED_FILE_SIGNATURE',
        "File content does not match declared 'image/png' magic bytes.",
        415
      );
    }
    return { verifiedMimeType: 'image/png', verifiedExtension: 'png', parsedMetrics: null };
  }

  if (declaredMimeType === 'image/jpeg') {
    if (!hasMagicPrefix(buffer, [0xff, 0xd8, 0xff])) {
      throw createUploadError(
        'SPOOFED_FILE_SIGNATURE',
        "File content does not match declared 'image/jpeg' magic bytes.",
        415
      );
    }
    return { verifiedMimeType: 'image/jpeg', verifiedExtension: 'jpg', parsedMetrics: null };
  }

  if (declaredMimeType === 'application/pdf') {
    // %PDF-
    if (!hasMagicPrefix(buffer, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
      throw createUploadError(
        'SPOOFED_FILE_SIGNATURE',
        "File content does not match declared 'application/pdf' magic bytes.",
        415
      );
    }
    return { verifiedMimeType: 'application/pdf', verifiedExtension: 'pdf', parsedMetrics: null };
  }

  if (declaredMimeType === 'text/csv' && purpose === 'telemetry-csv') {
    // Reject binary payloads containing NUL bytes masquerading as CSV
    if (buffer.includes(0x00)) {
      throw createUploadError(
        'SPOOFED_FILE_SIGNATURE',
        'Binary NUL bytes detected in uploaded telemetry CSV.',
        415
      );
    }

    const text = buffer.toString('utf8').trim();
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) {
      throw createUploadError(
        'INVALID_CSV_SCHEMA',
        'Telemetry CSV must include header row and at least one sensor reading row.',
        400
      );
    }

    const header = lines[0].split(',').map((h) => h.trim());
    if (header[0] !== 'sensorId' || header[1] !== 'watts' || header[2] !== 'timestampIso') {
      throw createUploadError(
        'INVALID_CSV_SCHEMA',
        "Expected CSV header 'sensorId,watts,timestampIso'.",
        400
      );
    }

    let validRows = 0;
    let overloadRows = 0;
    for (let i = 1; i < lines.length; i += 1) {
      const cols = lines[i].split(',').map((c) => c.trim());
      const watts = Number(cols[1]);
      if (cols.length < 3 || !cols[0] || !Number.isFinite(watts) || watts < 0 || Number.isNaN(Date.parse(cols[2]))) {
        throw createUploadError(
          'INVALID_CSV_SCHEMA',
          `Invalid telemetry reading on CSV row ${i + 1}.`,
          400
        );
      }
      validRows += 1;
      if (watts > 5000) {
        overloadRows += 1;
      }
    }

    return {
      verifiedMimeType: 'text/csv',
      verifiedExtension: 'csv',
      parsedMetrics: { rowCount: validRows, overloadAlertCandidates: overloadRows }
    };
  }

  throw createUploadError(
    'UNSUPPORTED_MEDIA_TYPE',
    `Unsupported media type '${declaredMimeType}' for upload purpose '${purpose}'.`,
    415
  );
}

/**
 * Generates a strictly non-user-controlled object storage key using a random UUID.
 * User-supplied filenames are NEVER used in filesystem or bucket paths.
 */
function generateSafeObjectKey({ siteId, purpose, verifiedExtension, now = new Date() }) {
  if (!/^[a-z0-9-]{3,40}$/.test(siteId)) {
    throw createUploadError('INVALID_SITE_ID', "Invalid 'siteId' identifier.", 400);
  }
  const monthPrefix = now.toISOString().slice(0, 7); // YYYY-MM
  const uuid = crypto.randomUUID();
  return `${siteId}/${purpose}/${monthPrefix}/${uuid}.${verifiedExtension}`;
}

/**
 * Sanitizes original filename strictly for metadata display / Content-Disposition header.
 */
function sanitizeDisplayFilename(rawName, verifiedExtension) {
  const base = String(rawName || 'upload')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 64);

  const stem = base.replace(/\.[^.]+$/, '') || 'iot-file';
  return `${stem}.${verifiedExtension}`;
}

module.exports = {
  MAX_FILE_SIZE_BYTES,
  PURPOSE_RULES,
  createUploadError,
  inspectFileContent,
  generateSafeObjectKey,
  sanitizeDisplayFilename
};
