'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  PURPOSE_RULES,
  createUploadError,
  inspectFileContent,
  generateSafeObjectKey,
  sanitizeDisplayFilename
} = require('./fileValidator');

class SafeUploadStorageService {
  constructor(options = {}) {
    const baseStorageDir = options.baseStorageDir || path.join(__dirname, '..', 'storage');
    // Storage Separation: Quarantine staging vs. Private Verified Object Store (both outside webroot)
    this.quarantineDir = path.join(baseStorageDir, 'quarantine');
    this.privateStoreDir = path.join(baseStorageDir, 'private-objects');
    this.simulateStorageFailure = Boolean(options.simulateStorageFailure);
    this.metadataStore = new Map(); // fileId -> metadata

    fs.mkdirSync(this.quarantineDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.privateStoreDir, { recursive: true, mode: 0o750 });
  }

  _assertUploadAccess(actor, siteId) {
    if (!actor || !actor.userId || !actor.role) {
      throw createUploadError('UNAUTHORIZED', 'Authenticated user context is required.', 401);
    }
    const isAdmin = actor.role === 'admin';
    if (!isAdmin && actor.siteId !== siteId) {
      throw createUploadError(
        'FORBIDDEN_SITE_ACCESS',
        `User '${actor.userId}' does not have access to IoT site '${siteId}'.`,
        403
      );
    }
    if (!['engineer', 'admin'].includes(actor.role)) {
      throw createUploadError(
        'FORBIDDEN_UPLOAD_ROLE',
        `Role '${actor.role}' is read-only. Engineer or admin role is required to upload files.`,
        403
      );
    }
  }

  _assertDownloadAccess(actor, record) {
    if (!actor || !actor.userId || !actor.role) {
      throw createUploadError('UNAUTHORIZED', 'Authenticated user context is required.', 401);
    }
    const isAdmin = actor.role === 'admin';
    if (!isAdmin && actor.siteId !== record.siteId) {
      throw createUploadError(
        'FORBIDDEN_SITE_ACCESS',
        `Access denied: file '${record.fileId}' belongs to site '${record.siteId}'.`,
        403
      );
    }
  }

  /**
   * Safe Upload Flow:
   * Access Check -> Purpose/Type/Size Validation -> Quarantine Stage (0600) ->
   * Magic-Byte & CSV Schema Inspection -> Atomic Promotion to Private Store (0640) ->
   * Cleanup on Failure (zero orphan files).
   */
  uploadFile({ actor, siteId, purpose, originalFilename, declaredMimeType, buffer }) {
    this._assertUploadAccess(actor, siteId);

    const rule = PURPOSE_RULES[purpose];
    if (!rule) {
      throw createUploadError(
        'INVALID_UPLOAD_PURPOSE',
        `Unsupported upload purpose '${purpose}'. Allowed: ${Object.keys(PURPOSE_RULES).join(', ')}.`,
        400
      );
    }

    if (!rule.allowedMimeTypes.includes(declaredMimeType)) {
      throw createUploadError(
        'UNSUPPORTED_MEDIA_TYPE',
        `MIME type '${declaredMimeType}' is not allowed for '${purpose}'.`,
        415
      );
    }

    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw createUploadError('EMPTY_FILE', 'Uploaded file cannot be empty (0 bytes).', 400);
    }

    if (buffer.length > rule.maxBytes) {
      throw createUploadError(
        'FILE_TOO_LARGE',
        `File size (${buffer.length} bytes) exceeds the ${rule.maxBytes}-byte (2 MiB) limit.`,
        413
      );
    }

    // Step 1: Stage raw upload into isolated quarantine directory (non-executable 0o600)
    const stagingName = `${crypto.randomUUID()}.part`;
    const quarantinePath = path.join(this.quarantineDir, stagingName);
    let promoted = false;

    try {
      fs.writeFileSync(quarantinePath, buffer, { mode: 0o600 });

      // Step 2: Inspect content / magic bytes & CSV schema on quarantined file
      const quarantinedBuffer = fs.readFileSync(quarantinePath);
      const inspection = inspectFileContent(quarantinedBuffer, declaredMimeType, purpose);

      // Step 3: Compute non-user-controlled object key & SHA-256 digest
      const objectKey = generateSafeObjectKey({
        siteId,
        purpose,
        verifiedExtension: inspection.verifiedExtension
      });
      const finalPath = path.join(this.privateStoreDir, objectKey);

      // Defense-in-depth path confinement check
      const resolvedPrivateRoot = path.resolve(this.privateStoreDir) + path.sep;
      const resolvedFinalPath = path.resolve(finalPath);
      if (!resolvedFinalPath.startsWith(resolvedPrivateRoot)) {
        throw createUploadError('PATH_CONFINEMENT_VIOLATION', 'Resolved path escaped private store.', 500);
      }

      if (this.simulateStorageFailure) {
        throw createUploadError(
          'STORAGE_PROMOTION_FAILED',
          'Simulated private object store write failure; quarantine file rolled back.',
          507
        );
      }

      // Step 4: Promote atomically from quarantine -> private verified store
      fs.mkdirSync(path.dirname(resolvedFinalPath), { recursive: true, mode: 0o750 });
      fs.renameSync(quarantinePath, resolvedFinalPath);
      fs.chmodSync(resolvedFinalPath, 0o640);
      promoted = true;

      const sha256 = crypto.createHash('sha256').update(quarantinedBuffer).digest('hex');
      const fileId = `fil-${crypto.randomUUID()}`;
      const record = {
        fileId,
        siteId,
        purpose,
        uploadedBy: actor.userId,
        displayFilename: sanitizeDisplayFilename(originalFilename, inspection.verifiedExtension),
        objectKey,
        mimeType: inspection.verifiedMimeType,
        sizeBytes: quarantinedBuffer.length,
        sha256,
        parsedMetrics: inspection.parsedMetrics,
        uploadedAtIso: new Date().toISOString()
      };

      this.metadataStore.set(fileId, record);
      return { ...record };
    } finally {
      // Step 5: Guaranteed failure cleanup — never leave rejected/partial files in quarantine
      if (!promoted && fs.existsSync(quarantinePath)) {
        fs.unlinkSync(quarantinePath);
      }
    }
  }

  downloadFile({ actor, fileId }) {
    const record = this.metadataStore.get(fileId);
    if (!record) {
      throw createUploadError('FILE_NOT_FOUND', `File '${fileId}' was not found.`, 404);
    }
    this._assertDownloadAccess(actor, record);

    const filePath = path.join(this.privateStoreDir, record.objectKey);
    if (!fs.existsSync(filePath)) {
      throw createUploadError('STORAGE_OBJECT_MISSING', 'Backing storage object is missing.', 500);
    }

    const content = fs.readFileSync(filePath);
    const actualHash = crypto.createHash('sha256').update(content).digest('hex');
    if (actualHash !== record.sha256) {
      throw createUploadError('INTEGRITY_CHECK_FAILED', 'Stored file failed SHA-256 integrity check.', 500);
    }

    return {
      record: { ...record },
      content,
      safeHeaders: {
        'Content-Type': record.mimeType,
        'Content-Disposition': `attachment; filename="${record.displayFilename}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store'
      }
    };
  }
}

module.exports = { SafeUploadStorageService };
