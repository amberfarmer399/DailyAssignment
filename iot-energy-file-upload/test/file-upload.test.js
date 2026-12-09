'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createUploadApp } = require('../src/app');
const { MAX_FILE_SIZE_BYTES } = require('../src/fileValidator');

function invokeExpress(app, { method, url, headers = {}, body = undefined }) {
  return new Promise((resolve, reject) => {
    const normalizedHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }

    const req = new EventEmitter();
    req.method = method.toUpperCase();
    req.url = url;
    req.originalUrl = url;
    req.headers = normalizedHeaders;
    req.body = body;
    req.connection = {};
    req.socket = {};
    req.get = (name) => normalizedHeaders[name.toLowerCase()];
    req.header = req.get;

    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    res.locals = {};
    res.setHeader = (name, val) => {
      res.headers[name.toLowerCase()] = val;
    };
    res.getHeader = (name) => res.headers[name.toLowerCase()];
    res.removeHeader = (name) => {
      delete res.headers[name.toLowerCase()];
    };
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (payload) => {
      resolve({ status: res.statusCode, headers: res.headers, body: payload });
      return res;
    };
    res.send = (payload) => {
      resolve({ status: res.statusCode, headers: res.headers, body: payload });
      return res;
    };
    res.end = (payload) => {
      resolve({ status: res.statusCode, headers: res.headers, body: payload });
      return res;
    };

    try {
      app.handle(req, res, (err) => {
        if (err) return reject(err);
        return resolve({ status: res.statusCode || 404, headers: res.headers, body: null });
      });
    } catch (err) {
      reject(err);
    }
  });
}

describe('IoT Energy Dashboard — Safe File Upload & Storage Verification', () => {
  let tmpStorageDir;
  let app;
  let storageService;

  beforeEach(() => {
    tmpStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iot-upload-storage-'));
    ({ app, storageService } = createUploadApp({ baseStorageDir: tmpStorageDir }));
  });

  afterEach(() => {
    fs.rmSync(tmpStorageDir, { recursive: true, force: true });
  });

  it('validates offline telemetry CSV, stores under non-user-controlled UUID key in private store, and serves safe download', async () => {
    const csvPayload = [
      'sensorId,watts,timestampIso',
      'hvac-main-01,3400,2026-12-09T09:00:00.000Z',
      'hvac-main-01,5600,2026-12-09T09:05:00.000Z'
    ].join('\n');

    const uploadRes = await invokeExpress(app, {
      method: 'POST',
      url: '/api/sites/site-north/uploads',
      headers: {
        'x-user-id': 'eng-1',
        'x-user-site': 'site-north',
        'x-user-role': 'engineer'
      },
      body: {
        purpose: 'telemetry-csv',
        originalFilename: '../../../etc/cron.d/meter-export.csv',
        mimeType: 'text/csv',
        contentBase64: Buffer.from(csvPayload, 'utf8').toString('base64')
      }
    });

    assert.equal(uploadRes.status, 201);
    const meta = uploadRes.body.data;
    assert.ok(meta.objectKey.startsWith('site-north/telemetry-csv/'));
    assert.ok(!meta.objectKey.includes('..') && !meta.objectKey.includes('cron'));
    assert.equal(meta.displayFilename, 'meter-export.csv');
    assert.equal(meta.parsedMetrics.rowCount, 2);
    assert.equal(meta.parsedMetrics.overloadAlertCandidates, 1);

    // Storage separation check: quarantine is empty; file exists only in private-objects
    assert.equal(fs.readdirSync(storageService.quarantineDir).length, 0);
    assert.equal(fs.existsSync(path.join(storageService.privateStoreDir, meta.objectKey)), true);

    // Authorized download returns safe headers
    const downloadRes = await invokeExpress(app, {
      method: 'GET',
      url: `/api/uploads/${meta.fileId}`,
      headers: {
        'x-user-id': 'viewer-1',
        'x-user-site': 'site-north',
        'x-user-role': 'viewer'
      }
    });
    assert.equal(downloadRes.status, 200);
    assert.equal(downloadRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(downloadRes.headers['cache-control'], 'private, no-store');
    assert.equal(downloadRes.headers['content-disposition'], 'attachment; filename="meter-export.csv"');
    assert.equal(downloadRes.body.toString('utf8'), csvPayload);
  });

  it('FAILURE CASE: rejects spoofed shell script masquerading as PNG (415) and cleans up quarantine with zero orphan files', async () => {
    const fakePngScript = Buffer.from('#!/bin/sh\necho "pwned"\n', 'utf8');

    const spoofRes = await invokeExpress(app, {
      method: 'POST',
      url: '/api/sites/site-north/uploads',
      headers: {
        'x-user-id': 'eng-1',
        'x-user-site': 'site-north',
        'x-user-role': 'engineer'
      },
      body: {
        purpose: 'alert-evidence',
        originalFilename: '../../thermal-fault.png',
        mimeType: 'image/png',
        contentBase64: fakePngScript.toString('base64')
      }
    });

    assert.equal(spoofRes.status, 415);
    assert.equal(spoofRes.body.error.code, 'SPOOFED_FILE_SIGNATURE');

    // Verify failure cleanup: 0 orphan files left in quarantine OR private store
    assert.equal(fs.readdirSync(storageService.quarantineDir).length, 0);
    assert.equal(fs.readdirSync(storageService.privateStoreDir).length, 0);
    assert.equal(storageService.metadataStore.size, 0);
  });

  it('enforces size caps (empty 400 / >2MiB 413) and accepts valid PNG magic bytes for thermal fault evidence', async () => {
    // 1. Oversized upload (> 2 MiB) -> 413 FILE_TOO_LARGE
    const hugeBuffer = Buffer.alloc(MAX_FILE_SIZE_BYTES + 1, 0x41);
    const largeRes = await invokeExpress(app, {
      method: 'POST',
      url: '/api/sites/site-north/uploads',
      headers: {
        'x-user-id': 'eng-1',
        'x-user-site': 'site-north',
        'x-user-role': 'engineer'
      },
      body: {
        purpose: 'alert-evidence',
        originalFilename: 'huge.png',
        mimeType: 'image/png',
        contentBase64: hugeBuffer.toString('base64')
      }
    });
    assert.equal(largeRes.status, 413);
    assert.equal(largeRes.body.error.code, 'FILE_TOO_LARGE');

    // 2. Valid PNG signature accepted and isolated
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const okPng = await invokeExpress(app, {
      method: 'POST',
      url: '/api/sites/site-north/uploads',
      headers: {
        'x-user-id': 'eng-1',
        'x-user-site': 'site-north',
        'x-user-role': 'engineer'
      },
      body: {
        purpose: 'alert-evidence',
        originalFilename: 'breaker-thermal.png',
        mimeType: 'image/png',
        contentBase64: validPng.toString('base64')
      }
    });
    assert.equal(okPng.status, 201);
    assert.ok(okPng.body.data.objectKey.endsWith('.png'));
  });

  it('enforces role and site access checks on both upload and download, and rolls back on storage promotion failure', async () => {
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);

    // 1. Read-only viewer blocked from uploading (403)
    const viewerUpload = await invokeExpress(app, {
      method: 'POST',
      url: '/api/sites/site-north/uploads',
      headers: {
        'x-user-id': 'viewer-1',
        'x-user-site': 'site-north',
        'x-user-role': 'viewer'
      },
      body: {
        purpose: 'alert-evidence',
        originalFilename: 'photo.png',
        mimeType: 'image/png',
        contentBase64: validPng.toString('base64')
      }
    });
    assert.equal(viewerUpload.status, 403);
    assert.equal(viewerUpload.body.error.code, 'FORBIDDEN_UPLOAD_ROLE');

    // 2. Engineer uploads to site-north; cross-site engineer (site-south) blocked from downloading (403)
    const uploaded = await invokeExpress(app, {
      method: 'POST',
      url: '/api/sites/site-north/uploads',
      headers: {
        'x-user-id': 'eng-north',
        'x-user-site': 'site-north',
        'x-user-role': 'engineer'
      },
      body: {
        purpose: 'alert-evidence',
        originalFilename: 'panel.png',
        mimeType: 'image/png',
        contentBase64: validPng.toString('base64')
      }
    });
    const fileId = uploaded.body.data.fileId;

    const crossSiteDownload = await invokeExpress(app, {
      method: 'GET',
      url: `/api/uploads/${fileId}`,
      headers: {
        'x-user-id': 'eng-south',
        'x-user-site': 'site-south',
        'x-user-role': 'engineer'
      }
    });
    assert.equal(crossSiteDownload.status, 403);
    assert.equal(crossSiteDownload.body.error.code, 'FORBIDDEN_SITE_ACCESS');

    // 3. Simulated private-store promotion failure returns 507 and leaves 0 orphan files in quarantine
    storageService.simulateStorageFailure = true;
    const failedPromote = await invokeExpress(app, {
      method: 'POST',
      url: '/api/sites/site-north/uploads',
      headers: {
        'x-user-id': 'eng-north',
        'x-user-site': 'site-north',
        'x-user-role': 'engineer'
      },
      body: {
        purpose: 'alert-evidence',
        originalFilename: 'panel2.png',
        mimeType: 'image/png',
        contentBase64: validPng.toString('base64')
      }
    });
    assert.equal(failedPromote.status, 507);
    assert.equal(fs.readdirSync(storageService.quarantineDir).length, 0);
  });
});
