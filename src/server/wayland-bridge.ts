import { promisify } from "node:util";
import zlib from "node:zlib";
import type { ShmFile, VsockConnection, VsockListener, WorkerKernel } from "unkernel/node";
import { WebSocket } from "ws";

const deflateRawAsync = promisify(zlib.deflateRaw);

/** The host vsock port `wlandr --link vsock:2:1023` dials when a Wayland client connects. */
export const WAYLAND_VSOCK_PORT = 1023;

// Multiplexed binary WebSocket frame opcodes shared with `src/web/wayland-view.ts`
export const WL_MSG_STREAM_DATA = 0x01; // [op:u8][connId:u32be][payload...]
export const WL_MSG_STREAM_OPEN = 0x02; // S->C [op:u8][connId:u32be]
export const WL_MSG_STREAM_CLOSE = 0x03; // S<->C [op:u8][connId:u32be]
export const WL_MSG_SHM_OPEN = 0x10; // C->S [op:u8][shmId:u32be]
export const WL_MSG_SHM_READ = 0x11; // C->S [op:u8][reqId:u32be][shmId:u32be][offset:u32be][len:u32be]
export const WL_MSG_SHM_READ_RES = 0x12; // S->C [op:u8][reqId:u32be][ok:u8][compressed:u8][payload...]
export const WL_MSG_SHM_CLOSE = 0x13; // C->S [op:u8][shmId:u32be]

const MAX_SHM_READ_BYTES = 32 * 1024 * 1024;
const COMPRESS_THRESHOLD_BYTES = 4096;

/**
 * Bridges a Server-Compute `WorkerKernel`'s Wayland relay (`vsock:1023`) and `/dev/kwshm`
 * buffer exports over a single authenticated WebSocket to the browser's `wland/client`
 * WebAssembly compositor.
 */
export function attachServerWaylandBridge(
  vm: WorkerKernel,
  ws: WebSocket,
  onActivity?: () => void,
  onListening?: () => void
): () => void {
  if (ws.readyState !== WebSocket.OPEN) return () => {};
  if (!vm.vsock || !vm.shm) {
    ws.close(1011, "VM does not have vsock/kwshm enabled for Wayland");
    return () => {};
  }

  let closed = false;
  let nextConnId = 1;
  let activeConnId = 0;
  let activeWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
  let activeConn: VsockConnection | null = null;
  let writeChain = Promise.resolve();
  const openShmFiles = new Map<number, ShmFile>();
  let lastTouchMs = 0;

  const touch = () => {
    const now = Date.now();
    if (now - lastTouchMs >= 10_000) {
      lastTouchMs = now;
      onActivity?.();
    }
  };

  const sendBin = (buf: Buffer) => {
    if (!closed && ws.readyState === WebSocket.OPEN) {
      ws.send(buf, { binary: true });
    }
  };

  const sendCtrl = (op: number, connId: number) => {
    const pkt = Buffer.allocUnsafe(5);
    pkt[0] = op;
    pkt.writeUInt32BE(connId >>> 0, 1);
    sendBin(pkt);
  };

  let listener: VsockListener;
  try {
    listener = vm.vsock.listen(WAYLAND_VSOCK_PORT);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    ws.close(1011, `Wayland port ${WAYLAND_VSOCK_PORT} unavailable: ${msg}`.slice(0, 120));
    return () => {};
  }

  const closeActiveConn = () => {
    const w = activeWriter;
    const c = activeConn;
    activeWriter = null;
    activeConn = null;
    try {
      w?.releaseLock();
    } catch {
      // ignore
    }
    try {
      c?.close();
    } catch {
      // ignore
    }
  };

  // Accept incoming wlandr relay connections sequentially (one active session at a time)
  void (async () => {
    try {
      for await (const conn of listener) {
        if (closed) {
          conn.close();
          break;
        }
        // Replace any stale relay connection cleanly
        if (activeConn) {
          const prevId = activeConnId;
          closeActiveConn();
          sendCtrl(WL_MSG_STREAM_CLOSE, prevId);
        }

        const connId = nextConnId++;
        activeConnId = connId;
        activeConn = conn;
        activeWriter = conn.writable.getWriter();
        writeChain = Promise.resolve();
        sendCtrl(WL_MSG_STREAM_OPEN, connId);
        touch();

        const reader = conn.readable.getReader();
        try {
          while (!closed) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              const pkt = Buffer.allocUnsafe(5 + value.byteLength);
              pkt[0] = WL_MSG_STREAM_DATA;
              pkt.writeUInt32BE(connId >>> 0, 1);
              Buffer.from(value.buffer, value.byteOffset, value.byteLength).copy(pkt, 5);
              sendBin(pkt);
              touch();
            }
          }
        } catch {
          // stream reset by guest relay
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // ignore
          }
          if (activeConn === conn) {
            closeActiveConn();
            sendCtrl(WL_MSG_STREAM_CLOSE, connId);
          }
        }
      }
    } catch {
      // listener closed
    }
  })();

  ws.on("message", (raw, isBinary) => {
    if (!isBinary || closed) return;
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
    if (buf.length < 5) return;
    const op = buf[0];
    touch();

    if (op === WL_MSG_STREAM_DATA) {
      const connId = buf.readUInt32BE(1);
      if (connId !== activeConnId || !activeWriter) return;
      const chunk = new Uint8Array(buf.subarray(5));
      const writer = activeWriter;
      writeChain = writeChain
        .then(() => (closed || activeWriter !== writer ? undefined : writer.write(chunk)))
        .catch(() => {
          if (activeWriter === writer) {
            closeActiveConn();
            sendCtrl(WL_MSG_STREAM_CLOSE, connId);
          }
        });
      return;
    }

    if (op === WL_MSG_STREAM_CLOSE) {
      const connId = buf.readUInt32BE(1);
      if (connId === activeConnId) {
        closeActiveConn();
      }
      return;
    }

    if (op === WL_MSG_SHM_OPEN) {
      const shmId = buf.readUInt32BE(1);
      if (!openShmFiles.has(shmId)) {
        void vm.shm!
          .openId(shmId)
          .then((file) => {
            if (closed || openShmFiles.has(shmId)) {
              try {
                file.close();
              } catch {
                // ignore
              }
              return;
            }
            openShmFiles.set(shmId, file);
          })
          .catch(() => {
            // handle may already be gone; subsequent read will return ok=0
          });
      }
      return;
    }

    if (op === WL_MSG_SHM_CLOSE) {
      const shmId = buf.readUInt32BE(1);
      const file = openShmFiles.get(shmId);
      if (file) {
        openShmFiles.delete(shmId);
        try {
          file.close();
        } catch {
          // ignore
        }
      }
      return;
    }

    if (op === WL_MSG_SHM_READ && buf.length >= 17) {
      const reqId = buf.readUInt32BE(1);
      const shmId = buf.readUInt32BE(5);
      const offset = buf.readUInt32BE(9);
      const length = buf.readUInt32BE(13);
      if (length > MAX_SHM_READ_BYTES) {
        const errPkt = Buffer.allocUnsafe(7);
        errPkt[0] = WL_MSG_SHM_READ_RES;
        errPkt.writeUInt32BE(reqId >>> 0, 1);
        errPkt[5] = 0;
        errPkt[6] = 0;
        sendBin(errPkt);
        return;
      }

      void (async () => {
        try {
          let file = openShmFiles.get(shmId);
          if (!file) {
            file = await vm.shm!.openId(shmId);
            if (closed) {
              try {
                file.close();
              } catch {
                // ignore
              }
              return;
            }
            openShmFiles.set(shmId, file);
          }
          const bytes = await file.read(offset, length);
          if (closed) return;
          const rawBuf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          let payload = rawBuf;
          let compressed = 0;
          if (rawBuf.byteLength >= COMPRESS_THRESHOLD_BYTES) {
            try {
              const def = await deflateRawAsync(rawBuf, { level: 1 });
              if (def.byteLength + 64 < rawBuf.byteLength) {
                payload = def;
                compressed = 1;
              }
            } catch {
              // send uncompressed
            }
          }
          const resp = Buffer.allocUnsafe(7 + payload.byteLength);
          resp[0] = WL_MSG_SHM_READ_RES;
          resp.writeUInt32BE(reqId >>> 0, 1);
          resp[5] = 1;
          resp[6] = compressed;
          payload.copy(resp, 7);
          sendBin(resp);
        } catch {
          const errPkt = Buffer.allocUnsafe(7);
          errPkt[0] = WL_MSG_SHM_READ_RES;
          errPkt.writeUInt32BE(reqId >>> 0, 1);
          errPkt[5] = 0;
          errPkt[6] = 0;
          sendBin(errPkt);
        }
      })();
    }
  });

  const cleanup = () => {
    if (closed) return;
    closed = true;
    closeActiveConn();
    try {
      listener.close();
    } catch {
      // ignore
    }
    for (const file of openShmFiles.values()) {
      try {
        file.close();
      } catch {
        // ignore
      }
    }
    openShmFiles.clear();
  };

  ws.on("close", cleanup);
  ws.on("error", cleanup);
  onListening?.();
  return cleanup;
}
