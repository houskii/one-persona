/**
 * Minimal RFC 6455 server-side WebSocket implementation (zero dependencies).
 *
 * Only what `/api/v1/stream` needs: handshake (Sec-WebSocket-Accept), text
 * frame send, ping/pong, close handshake, and hardened client->server frame
 * parsing (messages are ignored except for close/ping).
 *
 * Framing invariants (RFC 6455 §5.1 / §5.2):
 *  - Every client->server frame MUST be masked (`MASK` bit set). An unmasked
 *    frame is a protocol error: send Close 1002 and destroy the socket.
 *  - Incoming data is never buffered unboundedly: the accumulated buffer is
 *    bounded by `maxMessageBytes + MAX_WS_FRAME_OVERHEAD` BEFORE any
 *    `Buffer.concat`, and a declared payload length above `maxMessageBytes`
 *    is rejected as soon as its header arrives (Close 1009 + destroy). We
 *    never partially consume an oversized frame (no stream desync).
 */
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const MAX_WS_MESSAGE_BYTES = 64 * 1024;
/** Max bytes of frame header + mask key (2 len + 8 extended len + 4 mask). */
export const MAX_WS_FRAME_OVERHEAD = 14;

/** Close codes used by the server for protocol violations (RFC 6455 §7.4.1). */
const CLOSE_PROTOCOL_ERROR = 1002;
const CLOSE_MESSAGE_TOO_BIG = 1009;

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

export type DecodedClientFrame =
  | { ok: true; fin: boolean; opcode: number; payload: Buffer; consumed: number }
  | { ok: false; code: number; reason: string; consumed: 0 };

export interface DecodeClientFrameOptions {
  /** Hard cap on a single frame's payload (default `MAX_WS_MESSAGE_BYTES`). */
  maxMessageBytes?: number;
}

/**
 * Decode one client frame from the buffer.
 *
 * - Returns `null` when the frame is incomplete (wait for more bytes).
 * - Returns `{ ok: false, code, reason }` for protocol violations; callers
 *   MUST close with `code` and destroy the socket.
 *
 * Validation happens in header-first order so an oversized frame is rejected
 * from its 2/4/10-byte header alone, without waiting for (or buffering) the
 * whole payload.
 */
export function decodeClientFrame(buffer: Buffer, opts: DecodeClientFrameOptions = {}): DecodedClientFrame | null {
  const max = opts.maxMessageBytes ?? MAX_WS_MESSAGE_BYTES;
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
    const big = buffer.readBigUInt64BE(2);
    if (big > BigInt(max)) return { ok: false, code: CLOSE_MESSAGE_TOO_BIG, reason: "message too big", consumed: 0 };
    len = Number(big);
    offset = 10;
  }
  // RFC 6455 §5.1: a client MUST mask every frame it sends.
  if (!masked) {
    return { ok: false, code: CLOSE_PROTOCOL_ERROR, reason: "client frames must be masked", consumed: 0 };
  }
  if (len > max) {
    // Reject from the header alone; never consume a partial oversized frame.
    return { ok: false, code: CLOSE_MESSAGE_TOO_BIG, reason: "message too big", consumed: 0 };
  }
  const maskOffset = offset;
  const payloadOffset = maskOffset + 4;
  const total = payloadOffset + len;
  if (buffer.length < total) return null;
  const payload = Buffer.alloc(len);
  const mask = buffer.subarray(maskOffset, maskOffset + 4);
  for (let i = 0; i < len; i += 1) payload[i] = buffer[payloadOffset + i]! ^ mask[i % 4]!;
  return { ok: true, fin, opcode, payload, consumed: total };
}

/**
 * Complete the WebSocket handshake on an already-authenticated socket.
 * Returns null (after rejecting) when the request is not a valid WS upgrade.
 */
export function acceptWebSocket(
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
  opts: { maxMessageBytes?: number; path?: string } = {},
): WsConnection | null {
  const maxMessageBytes = Math.max(1, opts.maxMessageBytes ?? MAX_WS_MESSAGE_BYTES);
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

  const hardCap = maxMessageBytes + MAX_WS_FRAME_OVERHEAD;
  /** Protocol violation: best-effort Close frame with `code`, then destroy. */
  const fail = (code: number, reason: string): void => {
    if (closed) return;
    const reasonBuf = Buffer.from(reason, "utf8");
    const payload = Buffer.alloc(2 + Math.min(reasonBuf.length, 123));
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2, 0, Math.min(reasonBuf.length, 123));
    sendRaw(socket, 0x8, payload);
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
    fireClose();
  };

  let buffer: Buffer = Buffer.alloc(0);
  let fragmented = false;
  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    // Hard buffer cap BEFORE concat: an attacker cannot grow memory by
    // dribbling bytes without ever completing a frame.
    if (buffer.length + chunk.length > hardCap) {
      buffer = Buffer.alloc(0);
      fail(CLOSE_MESSAGE_TOO_BIG, "message too big");
      return;
    }
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    for (;;) {
      if (closed) return;
      const frame = decodeClientFrame(buffer, { maxMessageBytes });
      if (!frame) break;
      if (!frame.ok) {
        buffer = Buffer.alloc(0);
        fail(frame.code, frame.reason);
        return;
      }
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
