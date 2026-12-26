import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { WebSocketServer } from "ws";
import { createStreamLink } from "wland/client";
import { DesktopViewController } from "../src/web/desktop-view.js";
import { createServerWaylandTransport, WaylandViewController } from "../src/web/wayland-view.js";
import { WL_MSG_STREAM_OPEN, WL_MSG_STREAM_DATA, WL_MSG_STREAM_CLOSE } from "../src/server/wayland-bridge.js";

test("inactive desktop controllers leave the other backend's DOM intact", () => {
  const host = { innerHTML: "active desktop" } as HTMLElement;
  for (const Controller of [DesktopViewController, WaylandViewController]) {
    new Controller(host, {} as never, {} as never).unmount();
    assert.equal(host.innerHTML, "active desktop");
  }
});

test("Wayland WebSocket transports split and coalesced vsock records in both directions", { timeout: 6000 }, async t => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const transport = createServerWaylandTransport(`ws://127.0.0.1:${addr.port}/`, createStreamLink);
  t.after(() => {
    transport.close();
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  const connected = once(server, "connection");
  const received: number[][] = [];
  let closes = 0;
  const first = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  transport.link.start({
    onOpen() {},
    onMessage(data) {
      received.push([...new Uint8Array(data)]);
      if (received.length === 2) first.resolve();
      if (received.length === 3) done.resolve();
    },
    onClose() { closes++; },
    onError(detail) { done.reject(new Error(detail)); }
  });
  const [peer] = await connected;
  const packet = (op: number, id: number, ...bytes: number[]) => Buffer.from([op, 0, 0, 0, id, ...bytes]);
  peer.send(packet(WL_MSG_STREAM_OPEN, 1));
  peer.send(packet(WL_MSG_STREAM_DATA, 1, 3, 0));
  peer.send(packet(WL_MSG_STREAM_DATA, 1, 0, 0, 10));
  peer.send(packet(WL_MSG_STREAM_DATA, 1, 11, 12, 1, 0, 0, 0, 13));
  const reply = once(peer, "message");
  await t.test("outgoing bytes include the little-endian record length", async () => {
    await first.promise;
    transport.link.send(new Uint8Array([20, 21]));
    assert.deepEqual((await reply)[0], packet(WL_MSG_STREAM_DATA, 1, 2, 0, 0, 0, 20, 21));
  });
  peer.send(packet(WL_MSG_STREAM_DATA, 1, 2, 0));
  peer.send(packet(WL_MSG_STREAM_CLOSE, 1));
  peer.send(packet(WL_MSG_STREAM_OPEN, 2));
  peer.send(packet(WL_MSG_STREAM_DATA, 1, 9, 9));
  peer.send(packet(WL_MSG_STREAM_DATA, 2, 1, 0, 0, 0, 14));
  await done.promise;
  assert.deepEqual(received, [[10, 11, 12], [13], [14]]);
  assert.equal(closes, 1);
});
