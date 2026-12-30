import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const CHROME_EXT_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/i;

/**
 * Hardened, zero-dependency RFC 6455 WebSocket connection wrapper.
 * - O(N) chunk buffering
 * - Enforces frame and fragmented message size caps
 * - Enforces <= 123-byte UTF-8 close reason (RFC 6455 §5.5)
 */
export class MiniWebSocket extends EventEmitter {
  constructor(socket, head = Buffer.alloc(0)) {
    super();
    this.socket = socket;
    this.chunks = head.length ? [Buffer.from(head)] : [];
    this.bufferedBytes = head.length;
    this.expectedNeed = 2;
    this.closed = false;
    this.fragmentOpcode = null;
    this.fragmentChunks = [];
    this.fragmentBytes = 0;

    this.socket.setNoDelay(true);
    this.socket.on('data', (chunk) => this._onData(chunk));
    this.socket.on('close', () => this._markClosed(1006, 'Socket closed'));
    this.socket.on('end', () => this._markClosed(1000, 'Socket ended'));
    this.socket.on('error', (err) => {
      this.emit('error', err);
      this._markClosed(1006, err.message);
    });

    if (this.bufferedBytes > 0) {
      queueMicrotask(() => this._parseFrames());
    }
  }

  get readyState() {
    return this.closed ? 3 : 1;
  }

  sendText(text) {
    if (this.closed) return false;
    const payload = Buffer.from(String(text), 'utf8');
    return this._writeFrame(0x1, payload);
  }

  sendJSON(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  ping(payload = Buffer.alloc(0)) {
    if (this.closed) return false;
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
    return this._writeFrame(0x9, buf.subarray(0, 125));
  }

  pong(payload = Buffer.alloc(0)) {
    if (this.closed) return false;
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
    return this._writeFrame(0xA, buf.subarray(0, 125));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    let reasonBuf = Buffer.from(String(reason), 'utf8');
    if (reasonBuf.length > 123) {
      reasonBuf = reasonBuf.subarray(0, 123);
    }
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this._writeFrame(0x8, payload);
    } catch {
      // ignore
    }
    this._markClosed(code, reasonBuf.toString('utf8'));
    try {
      this.socket.end();
    } catch {
      // ignore
    }
  }

  destroy() {
    this._markClosed(1006, 'Destroyed');
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
  }

  _markClosed(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.chunks = [];
    this.bufferedBytes = 0;
    this.fragmentChunks = [];
    this.fragmentBytes = 0;
    this.emit('close', code, reason);
  }

  _writeFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return false;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.allocUnsafe(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.allocUnsafe(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.allocUnsafe(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(header);
    if (len > 0) this.socket.write(payload);
    return true;
  }

  _flatten() {
    if (this.chunks.length === 0) return Buffer.alloc(0);
    if (this.chunks.length === 1) return this.chunks[0];
    const flat = Buffer.concat(this.chunks, this.bufferedBytes);
    this.chunks = [flat];
    return flat;
  }

  _consume(n) {
    const flat = this._flatten();
    if (n >= flat.length) {
      this.chunks = [];
      this.bufferedBytes = 0;
    } else {
      this.chunks = [flat.subarray(n)];
      this.bufferedBytes = flat.length - n;
    }
  }

  _onData(chunk) {
    if (this.closed) return;
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.length;
    if (this.bufferedBytes > MAX_MESSAGE_BYTES + 1024) {
      this.close(1009, 'Buffer limit exceeded');
      return;
    }
    // Skip O(N) flatten until enough bytes arrived for the pending frame
    if (this.bufferedBytes < this.expectedNeed) return;
    this._parseFrames();
  }

  _parseFrames() {
    while (this.bufferedBytes >= 2 && !this.closed) {
      this.expectedNeed = 2;
      const buf = this._flatten();
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      if (rsv !== 0) {
        this.close(1002, 'Non-zero RSV bits');
        return;
      }
      const opcode = b0 & 0x0F;
      const masked = (b1 & 0x80) !== 0;
      // RFC 6455 §5.1: client-to-server frames MUST be masked
      if (!masked) {
        this.close(1002, 'Unmasked client frame');
        return;
      }
      let payloadLen = b1 & 0x7F;
      let offset = 2;

      if (payloadLen === 126) {
        if (buf.length < offset + 2) {
          this.expectedNeed = offset + 2;
          return;
        }
        payloadLen = buf.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (buf.length < offset + 8) {
          this.expectedNeed = offset + 8;
          return;
        }
        const bigLen = buf.readBigUInt64BE(offset);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          this.close(1009, 'Frame too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      if (opcode >= 0x8 && (!fin || payloadLen > 125)) {
        this.close(1002, 'Invalid control frame');
        return;
      }

      const maskLen = 4;
      const totalFrameBytes = offset + maskLen + payloadLen;
      if (buf.length < totalFrameBytes) {
        this.expectedNeed = totalFrameBytes;
        return;
      }

      let maskKey = null;
      if (masked) {
        maskKey = buf.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
      this._consume(offset + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        this.close(code, reason);
        return;
      }

      if (opcode === 0x9) {
        this.pong(payload);
        continue;
      }

      if (opcode === 0xA) {
        this.emit('pong', payload);
        continue;
      }

      if (opcode === 0x0) {
        if (this.fragmentOpcode === null) {
          this.close(1002, 'Unexpected continuation frame');
          return;
        }
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > MAX_MESSAGE_BYTES) {
          this.close(1009, 'Fragmented message too large');
          return;
        }
        this.fragmentChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragmentChunks, this.fragmentBytes);
          const origOpcode = this.fragmentOpcode;
          this.fragmentOpcode = null;
          this.fragmentChunks = [];
          this.fragmentBytes = 0;
          this._emitMessage(origOpcode, full);
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragmentOpcode !== null) {
          this.close(1002, 'Expected continuation frame');
          return;
        }
        if (!fin) {
          this.fragmentOpcode = opcode;
          this.fragmentChunks = [payload];
          this.fragmentBytes = payload.length;
        } else {
          this._emitMessage(opcode, payload);
        }
      } else {
        this.close(1002, 'Unsupported opcode');
        return;
      }
    }
  }

  _emitMessage(opcode, payload) {
    if (opcode === 0x1) {
      this.emit('message', payload.toString('utf8'));
    } else {
      this.emit('binary', payload);
    }
  }
}

/**
 * Validate and upgrade an incoming HTTP request to a MiniWebSocket.
 * Uses strict allowlist: ONLY chrome-extension://<32-char-id> is allowed in normal mode.
 * Blocks http://, https://, Origin: null (sandboxed iframe CSWSH), and empty origin.
 */
export function acceptWebSocketUpgrade(req, socket, head, options = {}) {
  const origin = String(req.headers.origin || '').trim();
  const host = String(req.headers.host || '').trim().toLowerCase();
  const expectedPort = options.port ? String(options.port) : null;

  if (expectedPort && host !== `127.0.0.1:${expectedPort}` && host !== `localhost:${expectedPort}`) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const isValidExtOrigin = CHROME_EXT_ORIGIN_RE.test(origin);
  const isAllowedTestClient =
    Boolean(options.allowTestClient) &&
    origin === '' &&
    typeof options.testToken === 'string' &&
    req.headers['x-bridge-test-token'] === options.testToken;

  if (!isValidExtOrigin && !isAllowedTestClient) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  if (options.allowedExtensionId && isValidExtOrigin) {
    const extId = origin.slice('chrome-extension://'.length).toLowerCase();
    if (extId !== options.allowedExtensionId.toLowerCase()) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return null;
    }
  }

  const key = req.headers['sec-websocket-key'];
  if (!key || typeof key !== 'string') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = crypto
    .createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');

  const responseHeaders = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n',
  ];
  socket.write(responseHeaders.join('\r\n'));

  const ws = new MiniWebSocket(socket, head);
  ws.verifiedExtensionId = isValidExtOrigin ? origin.slice('chrome-extension://'.length) : 'test-client';
  return ws;
}
