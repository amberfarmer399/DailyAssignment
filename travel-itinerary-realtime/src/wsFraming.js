'use strict';

const crypto = require('node:crypto');

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * Computes RFC 6455 Sec-WebSocket-Accept header value for HTTP -> WebSocket upgrade.
 */
function computeAcceptKey(secWebSocketKey) {
  return crypto
    .createHash('sha1')
    .update(`${secWebSocketKey}${WS_MAGIC_GUID}`, 'utf8')
    .digest('base64');
}

/**
 * Encodes a UTF-8 string into an unmasked server-to-client RFC 6455 text frame (opcode 0x1).
 */
function encodeTextFrame(text) {
  const payload = Buffer.from(String(text), 'utf8');
  const len = payload.length;
  let header;

  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

/**
 * Decodes a single client-to-server RFC 6455 frame (handling 4-byte client masking key).
 */
function decodeFrame(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 2) {
    return null;
  }
  const opcode = buffer[0] & 0x0f;
  const isMasked = (buffer[1] & 0x80) !== 0;
  let payloadLen = buffer[1] & 0x7f;
  let offset = 2;

  if (payloadLen === 126) {
    if (buffer.length < 4) return null;
    payloadLen = buffer.readUInt16BE(2);
    offset = 4;
  } else if (payloadLen === 127) {
    if (buffer.length < 10) return null;
    payloadLen = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }

  let maskKey = null;
  if (isMasked) {
    if (buffer.length < offset + 4) return null;
    maskKey = buffer.subarray(offset, offset + 4);
    offset += 4;
  }

  if (buffer.length < offset + payloadLen) {
    return null;
  }

  const rawPayload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
  if (maskKey) {
    for (let i = 0; i < rawPayload.length; i += 1) {
      rawPayload[i] ^= maskKey[i % 4];
    }
  }

  return {
    opcode,
    payload: rawPayload.toString('utf8'),
    bytesConsumed: offset + payloadLen
  };
}

module.exports = {
  computeAcceptKey,
  encodeTextFrame,
  decodeFrame
};
