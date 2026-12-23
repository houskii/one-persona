/**
 * Minimal RFC 6455 server-side WebSocket implementation (zero dependencies).
 *
 * Only what `/api/v1/stream` needs: handshake (Sec-WebSocket-Accept), text
 * frame send, ping/pong, close handshake, and fragmented-message handling on
 * the client->server direction (messages are ignored except for close/ping).
 */
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const MAX_WS_MESSAGE_BYTES = 64 * 1024;

export interface WsConnection {
  readonly closed: boolean;
  send(text: string): void;
  close(code?: number, reason?: string): void;
  onClose(listener: () => void): void;
}

/** Compute the `Sec-WebSocket-Accept` header value for a key. */
export function computeWsAccept(key: string): string {
  return createHash("sha1").update(`${key}${WS_GUID}`, "utf8").digest("base64");
}

/**
 * Complete the WebSocket handshake on an already-authenticated socket.
 * Returns null (after rejecting) when the request is not a valid WS upgrade.
 */
export function acceptWebSocket(
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
  _opts: { maxMessageBytes?: number; path?: string } = {},
): WsConnection | null {
  const upgrade = (req.headers.upgrade ?? "").toLowerCase();
  const key = req.headers["sec-websocket-key"];
  const version = req.headers["sec-websocket-version"];
  if (upgrade !== "websocket" || typeof key !== "string" || !key || version !== "13") {
    return null;
  }
  const accept = computeWsAccept(key);
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      "\r\n",
  );
  if (head.length > 0) socket.unshift(head);

  let closed = false;
  const closeListeners: Array<() => void> = [];
  const fireClose = (): void => {
    if (closed) return;
    closed = true;
    for (const l of closeListeners) {
      try {
        l();
      } catch {
        /* ignore */
      }
    }
  };

  let buffer = Buffer.alloc(0);
  let fragmented = false;
  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const frame = decodeClientFrame(buffer);
      if (!frame) break;
      buffer = buffer.subarray(frame.consumed);
      if (frame.opcode === 0x8) {
        // Close frame -> echo close and destroy.
        const payload = frame.payload;
        sendRaw(socket, 0x8, payload.subarray(0, 2));
        socket.end();
        fireClose();
        return;
      }
      if (frame.opcode === 0x9) {
        // Ping -> Pong with same payload.
        sendRaw(socket, 0xa, frame.payload);
        continue;
      }
      if (frame.opcode === 0x0) {
        // Continuation frame: ignore content (we only push server->client).
        if (frame.fin) fragmented = false;
        continue;
      }
      if (frame.opcode === 0x1 || frame.opcode === 0x2) {
        if (!frame.fin) {
          fragmented = true;
        } else {
          fragmented = false;
        }
        // Client messages are not used by the stream protocol; ignore.
        continue;
      }
    }
  });
  socket.on("close", fireClose);
  socket.on("error", fireClose);
  socket.on("end", fireClose);
  void fragmented;

  return {
    get closed() {
      return closed;
    },
    send(text: string) {
      if (closed || socket.destroyed) return;
      sendRaw(socket, 0x1, Buffer.from(text, "utf8"));
    },
    close(code = 1000, reason = "") {
      if (closed || socket.destroyed) {
        fireClose();
        return;
      }
      const reasonBuf = Buffer.from(reason, "utf8");
      const payload = Buffer.alloc(2 + Math.min(reasonBuf.length, 123));
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2, 0, Math.min(reasonBuf.length, 123));
      sendRaw(socket, 0x8, payload);
      try {
        socket.end();
      } catch {
        /* ignore */
      }
      fireClose();
    },
    onClose(listener: () => void) {
      if (closed) listener();
      else closeListeners.push(listener);
    },
  };
}

function encodeServerFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendRaw(socket: Socket, opcode: number, payload: Buffer): void {
  if (socket.destroyed) return;
  try {
    socket.write(encodeServerFrame(opcode, payload));
  } catch {
    /* ignore */
  }
}

/** Decode one client frame from the buffer. Returns null if incomplete. */
function decodeClientFrame(buffer: Buffer): { fin: boolean; opcode: number; payload: Buffer; consumed: number } | null {
  if (buffer.length < 2) return null;
  const b0 = buffer[0]!;
  const b1 = buffer[1]!;
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buffer.length < 4) return null;
    len = buffer.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buffer.length < 10) return null;
    len = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }
  // Guard against oversized frames.
  if (len > MAX_WS_MESSAGE_BYTES) {
    // Consume the header + payload to avoid memory growth.
    const total = offset + len + (masked ? 4 : 0);
    return { fin, opcode, payload: Buffer.alloc(0), consumed: Math.min(total, buffer.length) };
  }
  const maskOffset = offset;
  const payloadOffset = masked ? maskOffset + 4 : maskOffset;
  const total = payloadOffset + len;
  if (buffer.length < total) return null;
  const payload = Buffer.alloc(len);
  if (masked) {
    const mask = buffer.subarray(maskOffset, maskOffset + 4);
    for (let i = 0; i < len; i += 1) payload[i] = buffer[payloadOffset + i]! ^ mask[i % 4]!;
  } else {
    buffer.copy(payload, 0, payloadOffset, total);
  }
  return { fin, opcode, payload, consumed: total };
}
