import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { Duplex } from 'node:stream';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function computeWebSocketAcceptKey(secWebSocketKey: string): string {
  return createHash('sha1').update(`${secWebSocketKey.trim()}${WS_GUID}`, 'utf8').digest('base64');
}

export function encodeWsFrame(opcode: number, payload: Buffer, masked = false): Buffer {
  const len = payload.length;
  const maskBit = masked ? 0x80 : 0x00;

  let headerLen = 2;
  if (len >= 126 && len <= 65535) {
    headerLen = 4;
  } else if (len > 65535) {
    headerLen = 10;
  }

  const maskKey = masked ? randomBytes(4) : null;
  const out = Buffer.allocUnsafe(headerLen + (maskKey ? 4 : 0) + len);
  out[0] = 0x80 | (opcode & 0x0f);

  let offset = 2;
  if (len < 126) {
    out[1] = maskBit | len;
  } else if (len <= 65535) {
    out[1] = maskBit | 126;
    out.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    out[1] = maskBit | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (maskKey) {
    maskKey.copy(out, offset);
    offset += 4;
    for (let i = 0; i < len; i++) {
      const pByte = payload[i] ?? 0;
      const mByte = maskKey[i % 4] ?? 0;
      out[offset + i] = pByte ^ mByte;
    }
  } else {
    payload.copy(out, offset);
  }

  return out;
}

export function encodeWsTextFrame(text: string): Buffer {
  return encodeWsFrame(0x01, Buffer.from(text, 'utf8'), false);
}

export function encodeMaskedClientTextFrame(text: string): Buffer {
  return encodeWsFrame(0x01, Buffer.from(text, 'utf8'), true);
}

export interface DecodedWsFrame {
  readonly opcode: number;
  readonly payload: Buffer;
}

export function decodeWsFrames(
  buffer: Buffer,
  maxPayloadBytes = 65_536,
): { frames: DecodedWsFrame[]; remaining: Buffer } {
  const frames: DecodedWsFrame[] = [];
  let cursor = 0;

  while (cursor + 2 <= buffer.length) {
    const b0 = buffer[cursor] ?? 0;
    const b1 = buffer[cursor + 1] ?? 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let headerSize = 2;

    if (payloadLen === 126) {
      if (cursor + 4 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor + 2);
      headerSize = 4;
    } else if (payloadLen === 127) {
      if (cursor + 10 > buffer.length) break;
      const bigLen = buffer.readBigUInt64BE(cursor + 2);
      if (bigLen > BigInt(maxPayloadBytes)) {
        throw new Error('WebSocket frame exceeds maximum allowed payload size');
      }
      payloadLen = Number(bigLen);
      headerSize = 10;
    }

    if (payloadLen > maxPayloadBytes) {
      throw new Error('WebSocket frame exceeds maximum allowed payload size');
    }

    const maskLen = masked ? 4 : 0;
    const totalLen = headerSize + maskLen + payloadLen;
    if (cursor + totalLen > buffer.length) {
      break;
    }

    const payloadStart = cursor + headerSize + maskLen;
    const rawSlice = buffer.subarray(payloadStart, payloadStart + payloadLen);
    const payload = Buffer.allocUnsafe(payloadLen);

    if (masked) {
      const maskStart = cursor + headerSize;
      for (let i = 0; i < payloadLen; i++) {
        const bVal = rawSlice[i] ?? 0;
        const mVal = buffer[maskStart + (i % 4)] ?? 0;
        payload[i] = bVal ^ mVal;
      }
    } else {
      rawSlice.copy(payload);
    }

    frames.push({ opcode, payload });
    cursor += totalLen;
  }

  return {
    frames,
    remaining: buffer.subarray(cursor),
  };
}

export interface LiveWsClientHandle {
  readonly receivedMessages: unknown[];
  sendJson(payload: Record<string, unknown>): void;
  waitForMessageCount(count: number, timeoutMs?: number): Promise<unknown[]>;
  close(): Promise<void>;
}

/**
 * Lightweight RFC 6455 Node HTTP upgrade WebSocket client for testing and internal tooling
 * without relying on browser DOM globals.
 */
export async function connectLiveWebSocketClient(params: {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}): Promise<
  | { readonly ok: true; readonly client: LiveWsClientHandle }
  | { readonly ok: false; readonly statusCode: number; readonly body: string }
> {
  const parsed = new URL(params.url);
  const wsKey = randomBytes(16).toString('base64');

  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: parsed.hostname,
      port: Number(parsed.port),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': wsKey,
        ...(params.headers ?? {}),
      },
    });

    req.once('error', reject);

    req.once('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.once('end', () => {
        resolve({
          ok: false,
          statusCode: res.statusCode ?? 500,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });

    req.once('upgrade', (_res, socket: Duplex, head: Buffer) => {
      const receivedMessages: unknown[] = [];
      const waiters: Array<() => void> = [];
      const carryBox: { buf: Buffer } = {
        buf: head.length > 0 ? Buffer.from(head) : Buffer.alloc(0),
      };

      const notifyWaiters = (): void => {
        for (const fn of waiters) {
          fn();
        }
      };

      const processIncoming = (chunk: Buffer): void => {
        carryBox.buf = carryBox.buf.length > 0 ? Buffer.concat([carryBox.buf, chunk]) : chunk;
        const decoded = decodeWsFrames(carryBox.buf);
        carryBox.buf = decoded.remaining;
        for (const frame of decoded.frames) {
          if (frame.opcode === 0x01) {
            try {
              receivedMessages.push(JSON.parse(frame.payload.toString('utf8')));
              notifyWaiters();
            } catch {
              // Ignore malformed JSON frames
            }
          } else if (frame.opcode === 0x09) {
            socket.write(encodeWsFrame(0x0a, frame.payload, true));
          } else if (frame.opcode === 0x08) {
            socket.end();
          }
        }
      };

      if (carryBox.buf.length > 0) {
        const initial = carryBox.buf;
        carryBox.buf = Buffer.alloc(0);
        processIncoming(initial);
      }

      socket.on('data', (chunk: Buffer) => processIncoming(chunk));

      const client: LiveWsClientHandle = {
        receivedMessages,
        sendJson(payload: Record<string, unknown>): void {
          socket.write(encodeMaskedClientTextFrame(JSON.stringify(payload)));
        },
        async waitForMessageCount(count: number, timeoutMs = 2000): Promise<unknown[]> {
          if (receivedMessages.length >= count) {
            return [...receivedMessages];
          }
          return new Promise<unknown[]>((resWait, rejWait) => {
            const timer = setTimeout(() => {
              rejWait(
                new Error(
                  `Timed out waiting for ${count} WebSocket messages (got ${receivedMessages.length})`,
                ),
              );
            }, timeoutMs);

            const check = (): void => {
              if (receivedMessages.length >= count) {
                clearTimeout(timer);
                resWait([...receivedMessages]);
              }
            };
            waiters.push(check);
          });
        },
        async close(): Promise<void> {
          if (socket.destroyed) return;
          await new Promise<void>((done) => {
            socket.once('close', () => done());
            socket.write(encodeWsFrame(0x08, Buffer.alloc(0), true));
            socket.end();
          });
        },
      };

      resolve({ ok: true, client });
    });

    req.end();
  });
}
