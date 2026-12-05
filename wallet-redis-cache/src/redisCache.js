'use strict';

const net = require('node:net');

const CACHE_KEY_PREFIX = 'wallet:v1:summary';
const DEFAULT_SUMMARY_TTL_SECONDS = Number(process.env.REDIS_SUMMARY_TTL_SECONDS || 60);

function walletSummaryCacheKey(walletId) {
  return `${CACHE_KEY_PREFIX}:${walletId}`;
}

/**
 * Redis-compatible in-memory store mirroring GET, SET EX, DEL, and TTL semantics
 * (including injectable outages for testing cache-miss graceful fallback).
 */
class InMemoryRedisClient {
  constructor(options = {}) {
    this.store = new Map();
    this.now = options.now || (() => Date.now());
    this.unavailable = false;
  }

  setUnavailable(isDown) {
    this.unavailable = Boolean(isDown);
  }

  _assertAvailable() {
    if (this.unavailable) {
      const err = new Error('ECONNREFUSED: Redis cache server unreachable');
      err.code = 'REDIS_UNAVAILABLE';
      throw err;
    }
  }

  async get(key) {
    this._assertAvailable();
    const record = this.store.get(key);
    if (!record) {
      return null;
    }
    if (record.expiresAtMs !== null && this.now() >= record.expiresAtMs) {
      this.store.delete(key);
      return null;
    }
    return record.value;
  }

  async set(key, value, ttlSeconds = DEFAULT_SUMMARY_TTL_SECONDS) {
    this._assertAvailable();
    const expiresAtMs = ttlSeconds > 0 ? this.now() + ttlSeconds * 1000 : null;
    this.store.set(key, { value: String(value), expiresAtMs });
    return 'OK';
  }

  async del(...keys) {
    this._assertAvailable();
    let removed = 0;
    for (const key of keys) {
      if (this.store.delete(key)) {
        removed += 1;
      }
    }
    return removed;
  }

  async ttl(key) {
    this._assertAvailable();
    const record = this.store.get(key);
    if (!record) {
      return -2;
    }
    if (record.expiresAtMs === null) {
      return -1;
    }
    const remaining = Math.ceil((record.expiresAtMs - this.now()) / 1000);
    if (remaining <= 0) {
      this.store.delete(key);
      return -2;
    }
    return remaining;
  }
}

/**
 * Lightweight zero-dependency RESP2 TCP client for connecting to a live Redis instance
 * (e.g. `docker compose up -d` running `redis:7-alpine` on 127.0.0.1:6379).
 */
class RespRedisClient {
  constructor(options = {}) {
    this.host = options.host || process.env.REDIS_HOST || '127.0.0.1';
    this.port = Number(options.port || process.env.REDIS_PORT || 6379);
    this.timeoutMs = options.timeoutMs || 1500;
  }

  _encodeCommand(args) {
    let cmd = `*${args.length}\r\n`;
    for (const arg of args) {
      const str = String(arg);
      cmd += `$${Buffer.byteLength(str)}\r\n${str}\r\n`;
    }
    return cmd;
  }

  _send(args) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      let buffer = '';
      socket.setTimeout(this.timeoutMs);

      socket.on('connect', () => {
        socket.write(this._encodeCommand(args));
      });

      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (buffer.startsWith('+') || buffer.startsWith(':') || buffer.startsWith('-')) {
          if (buffer.includes('\r\n')) {
            socket.end();
          }
        } else if (buffer.startsWith('$-1\r\n')) {
          socket.end();
        } else if (buffer.startsWith('$')) {
          const headerEnd = buffer.indexOf('\r\n');
          if (headerEnd !== -1) {
            const len = Number(buffer.slice(1, headerEnd));
            const totalExpected = headerEnd + 2 + len + 2;
            if (Buffer.byteLength(buffer, 'utf8') >= totalExpected) {
              socket.end();
            }
          }
        }
      });

      socket.on('end', () => {
        if (buffer.startsWith('-')) {
          return reject(new Error(buffer.slice(1).trim()));
        }
        if (buffer.startsWith('+')) {
          return resolve(buffer.slice(1).trim());
        }
        if (buffer.startsWith(':')) {
          return resolve(Number(buffer.slice(1).trim()));
        }
        if (buffer.startsWith('$-1')) {
          return resolve(null);
        }
        if (buffer.startsWith('$')) {
          const headerEnd = buffer.indexOf('\r\n');
          const len = Number(buffer.slice(1, headerEnd));
          return resolve(buffer.slice(headerEnd + 2, headerEnd + 2 + len));
        }
        return resolve(null);
      });

      socket.on('timeout', () => {
        socket.destroy(new Error('Redis command timeout'));
      });

      socket.on('error', reject);
    });
  }

  get(key) {
    return this._send(['GET', key]);
  }

  set(key, value, ttlSeconds = DEFAULT_SUMMARY_TTL_SECONDS) {
    return this._send(['SET', key, String(value), 'EX', String(ttlSeconds)]);
  }

  del(...keys) {
    return this._send(['DEL', ...keys]);
  }
}

module.exports = {
  CACHE_KEY_PREFIX,
  DEFAULT_SUMMARY_TTL_SECONDS,
  walletSummaryCacheKey,
  InMemoryRedisClient,
  RespRedisClient
};
