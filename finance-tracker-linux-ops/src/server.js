'use strict';

const http = require('node:http');
const { URL } = require('node:url');
const { FinanceTrackerService } = require('./financeService');

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      if (!raw) {
        return resolve({});
      }
      try {
        return resolve(JSON.parse(raw));
      } catch (_err) {
        const err = new Error('Malformed JSON request body.');
        err.code = 'INVALID_JSON';
        err.status = 400;
        return reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function createFinanceServer(options = {}) {
  const service = options.service || new FinanceTrackerService(options);

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    try {
      if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, {
          success: true,
          service: 'personal-finance-tracker',
          pid: process.pid,
          status: 'healthy'
        });
      }

      if (req.method === 'POST' && pathname === '/expenses') {
        const body = await readJsonBody(req);
        const result = service.recordExpense(body);
        return sendJson(res, 201, { success: true, data: result });
      }

      if (req.method === 'GET' && pathname === '/budgets/summary') {
        const month = parsedUrl.searchParams.get('month') || new Date().toISOString().slice(0, 7);
        const overview = service.getMonthlyOverview(month);
        return sendJson(res, 200, { success: true, data: overview });
      }

      return sendJson(res, 404, {
        success: false,
        error: { code: 'NOT_FOUND', message: `Route ${req.method} ${pathname} not found.` }
      });
    } catch (err) {
      return sendJson(res, err.status || 500, {
        success: false,
        error: {
          code: err.code || 'INTERNAL_ERROR',
          message: err.message
        }
      });
    }
  });

  return { server, service };
}

if (require.main === module) {
  const PORT = Number(process.env.PORT || 4090);
  const HOST = process.env.HOST || '127.0.0.1';
  const { server, service } = createFinanceServer();

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      const diagnostic = {
        level: 'FATAL',
        event: 'PORT_BIND_FAILED',
        errorCode: 'EADDRINUSE',
        host: HOST,
        port: PORT,
        pid: process.pid,
        remediation: `Port ${PORT} is already in use. Inspect with 'lsof -nP -iTCP:${PORT} -sTCP:LISTEN' or 'ss -tulpn | grep :${PORT}' and stop the conflicting PID.`
      };
      service.writeLog(service.appLogPath, diagnostic);
      process.stderr.write(JSON.stringify(diagnostic) + '\n');
      process.exit(98);
    }

    if (err.code === 'EACCES') {
      const diagnostic = {
        level: 'FATAL',
        event: 'PRIVILEGED_PORT_DENIED',
        errorCode: 'EACCES',
        host: HOST,
        port: PORT,
        pid: process.pid,
        remediation: `Permission denied binding to port ${PORT}. Use an unprivileged port (>= 1024) or grant CAP_NET_BIND_SERVICE.`
      };
      service.writeLog(service.appLogPath, diagnostic);
      process.stderr.write(JSON.stringify(diagnostic) + '\n');
      process.exit(13);
    }

    process.stderr.write(`Unexpected server error: ${err.message}\n`);
    process.exit(1);
  });

  server.listen(PORT, HOST, () => {
    const startup = {
      level: 'INFO',
      event: 'FINANCE_TRACKER_LISTENING',
      host: HOST,
      port: PORT,
      pid: process.pid
    };
    service.writeLog(service.appLogPath, startup);
    process.stdout.write(JSON.stringify(startup) + '\n');
  });
}

module.exports = { createFinanceServer };
