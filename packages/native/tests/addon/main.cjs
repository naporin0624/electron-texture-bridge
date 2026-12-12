// Electron main-process checks for the napi wiring in src/lib.rs, run by
// tests/addon.rs against the addon `cargo build` just produced (#318).
//
// Why Electron and not plain Node: SyphonServerDirectory learns about servers
// through distributed notifications delivered on the main thread's CFRunLoop.
// Node never runs that loop, so a receiver could not find the sender this
// process publishes. Electron's main process does.
//
// Prints one `ok - <name>` / `not ok - <name>` line per case and exits 1 when
// any case fails. No window is ever opened.
"use strict";

const assert = require("node:assert/strict");
const { app } = require("electron");

const addon = require(process.env.TEXTURE_BRIDGE_ADDON);
const { TextureSender, TextureReceiver, getPlatform, listSenders, closeNativeHandle } = addon;

const STOPPED_SENDER = /TextureSender has been stopped/;
const STOPPED_RECEIVER = /TextureReceiver has been stopped/;
const W = 32;
const H = 16;

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

let serial = 0;
const uniqueName = (label) => `tb-addon-${process.pid}-${label}-${serial++}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Block the JS thread so native threads can queue work for it meanwhile. */
const busyWait = (ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // spin
  }
};

const waitFor = async (predicate, what, timeoutMs = 5000) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = predicate();
    if (value) return value;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
};

const isListed = (name) => listSenders().some((info) => info.name === name);

/** BGRA image (what sendRgbaBuffer expects): top half `top`, bottom half `bottom`. */
const twoTone = (top, bottom) => {
  const data = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    const [b, g, r, a] = y < H / 2 ? top : bottom;
    for (let x = 0; x < W; x++) {
      data.set([b, g, r, a], (y * W + x) * 4);
    }
  }
  return data;
};
const RED_OVER_BLUE = twoTone([0, 0, 255, 255], [255, 0, 0, 255]);

/** First RGBA pixel of a received frame, as `r,g,b,a`. */
const firstPixel = (frame) => [...frame.data.subarray(0, 4)].join(",");

const publish = async (label) => {
  const name = uniqueName(label);
  const sender = new TextureSender(name, W, H);
  sender.sendRgbaBuffer(RED_OVER_BLUE, W, H);
  await waitFor(() => isListed(name), `${name} in listSenders()`);
  return { name, sender };
};

const connect = async (label) => {
  const { name, sender } = await publish(label);
  const receiver = new TextureReceiver(name);
  return { name, sender, receiver };
};

/** Keep sending until `predicate` holds (a receiver only sees frames sent after it connected). */
const sendUntil = async (sender, predicate, what) => {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    sender.sendRgbaBuffer(RED_OVER_BLUE, W, H);
    await sleep(30);
    const value = predicate();
    if (value) return value;
  }
  throw new Error(`timed out waiting for ${what}`);
};

const collectGarbage = async () => {
  for (let i = 0; i < 5; i++) {
    globalThis.gc();
    await sleep(20);
  }
};

// ---- module functions ----

test("getPlatform() names Syphon Metal", () => {
  assert.equal(getPlatform(), "syphon-metal");
});

test("closeNativeHandle rejects a handle that is not 8 bytes", () => {
  assert.throws(() => closeNativeHandle(Buffer.alloc(4)));
});

test("listSenders() lists a sender this process publishes", async () => {
  const { sender } = await publish("list");
  sender.stop();
});

test("Symbol.dispose is installed on both classes and calls stop()", () => {
  assert.equal(typeof TextureSender.prototype[Symbol.dispose], "function");
  assert.equal(typeof TextureReceiver.prototype[Symbol.dispose], "function");
  const sender = new TextureSender(uniqueName("dispose"), W, H);
  sender[Symbol.dispose]();
  assert.throws(() => sender.sendRgbaBuffer(RED_OVER_BLUE, W, H), STOPPED_SENDER);
});

// ---- TextureSender ----

test("TextureSender.platform() names Syphon Metal", () => {
  const sender = new TextureSender(uniqueName("platform"), W, H);
  assert.equal(sender.platform(), "syphon-metal");
  sender.stop();
});

test("every TextureSender method throws after stop()", () => {
  const sender = new TextureSender(uniqueName("stopped"), W, H);
  sender.stop();
  assert.throws(() => sender.send(1, W, H), STOPPED_SENDER);
  assert.throws(() => sender.sendSurface(Buffer.alloc(8), W, H), STOPPED_SENDER);
  assert.throws(() => sender.sendRgbaBuffer(RED_OVER_BLUE, W, H), STOPPED_SENDER);
  assert.throws(() => sender.setPreview(64, 64, () => {}), STOPPED_SENDER);
  assert.doesNotThrow(() => sender.stop());
});

test("send() reports a native failure for a handle that names no IOSurface", () => {
  const sender = new TextureSender(uniqueName("bad-handle"), W, H);
  assert.throws(() => sender.send(0x7fff_ffff, W, H));
  sender.stop();
});

test("setPreview rejects a zero size", () => {
  const sender = new TextureSender(uniqueName("preview-size"), W, H);
  assert.throws(() => sender.setPreview(0, 0, () => {}), /must be positive/);
  sender.stop();
});

test("setPreview delivers downscaled RGBA frames; pollPreview() is false on macOS", async () => {
  const sender = new TextureSender(uniqueName("preview"), W, H);
  const frames = [];
  sender.setPreview(16, 16, (frame) => frames.push(frame));
  const frame = await sendUntil(sender, () => frames[0], "a preview frame");
  assert.ok(frame.width > 0 && frame.width <= 16, `width ${frame.width}`);
  assert.ok(frame.height > 0 && frame.height <= 16, `height ${frame.height}`);
  assert.equal(frame.data.length, frame.width * frame.height * 4);
  assert.equal(sender.pollPreview(), false);
  sender.stop();
});

test("setPreview(null) drops previews already queued for the old callback", async () => {
  const sender = new TextureSender(uniqueName("preview-detach"), W, H);
  let calls = 0;
  sender.setPreview(16, 16, () => calls++);
  // Send and let the GPU finish, so the preview is queued for the JS thread
  // before the callback is removed in the same tick.
  sender.sendRgbaBuffer(RED_OVER_BLUE, W, H);
  busyWait(200);
  sender.setPreview(16, 16, null);
  await sleep(300);
  assert.equal(calls, 0);
  sender.stop();
});

test("at most two previews wait for a busy JS thread", async () => {
  const sender = new TextureSender(uniqueName("preview-gate"), W, H);
  let calls = 0;
  sender.setPreview(16, 16, () => calls++);
  await sendUntil(sender, () => calls > 0, "a preview frame");
  await sleep(100);
  calls = 0;
  // Every send completes on the GPU while the JS thread spins; only the
  // previews the gate let through are delivered once it is free.
  for (let i = 0; i < 6; i++) {
    sender.sendRgbaBuffer(RED_OVER_BLUE, W, H);
    busyWait(50);
  }
  await sleep(300);
  assert.ok(calls >= 1 && calls <= 2, `${calls} previews delivered`);
  sender.stop();
});

test("stop() withdraws the Syphon server", async () => {
  const { name, sender } = await publish("stop-withdraws");
  sender.stop();
  await waitFor(() => !isListed(name), `${name} to leave listSenders()`);
});

test("a TextureSender collected without stop() withdraws its server", async () => {
  const name = await (async () => {
    const { name: published } = await publish("gc-sender");
    return published;
  })();
  await collectGarbage();
  await waitFor(() => !isListed(name), `${name} to leave listSenders() after GC`);
});

// ---- TextureReceiver: poll path ----

test("a receiver reads the sender's frames by polling", async () => {
  const { sender, receiver } = await connect("poll");
  assert.equal(receiver.platform(), "syphon-metal");
  assert.equal(receiver.isConnected(), true);
  await sendUntil(sender, () => receiver.hasNewFrame(), "hasNewFrame()");
  const frame = receiver.receiveFrame();
  assert.ok(frame, "receiveFrame() returned null");
  assert.equal(frame.width, W);
  assert.equal(frame.height, H);
  assert.equal(frame.data.length, W * H * 4);
  assert.equal(receiver.getWidth(), W);
  assert.equal(receiver.getHeight(), H);
  receiver.stop();
  sender.stop();
});

test("a stopped receiver returns safe defaults and refuses onSharedTexture", async () => {
  const { sender, receiver } = await connect("poll-stopped");
  await sendUntil(sender, () => receiver.hasNewFrame(), "hasNewFrame()");
  receiver.stop();
  assert.equal(receiver.isConnected(), false);
  assert.equal(receiver.hasNewFrame(), false);
  assert.equal(receiver.receiveFrame(), null);
  assert.equal(receiver.receiveSharedTexture(), null);
  assert.equal(receiver.getWidth(), 0);
  assert.equal(receiver.getHeight(), 0);
  assert.throws(() => receiver.onSharedTexture(() => {}), STOPPED_RECEIVER);
  assert.doesNotThrow(() => receiver.stop());
  sender.stop();
});

/**
 * Read a shared-texture frame back as pixels: send its IOSurface through a
 * second sender and poll that one's receiver.
 */
const readBackPixel = async (frame) => {
  const relay = await publish("relay");
  const relayReceiver = new TextureReceiver(relay.name);
  const pixel = await (async () => {
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      relay.sender.sendSurface(frame.handle, frame.width, frame.height);
      await sleep(30);
      if (relayReceiver.hasNewFrame()) {
        const back = relayReceiver.receiveFrame();
        if (back) return firstPixel(back);
      }
    }
    throw new Error("timed out reading the relayed frame back");
  })();
  relayReceiver.stop();
  relay.sender.stop();
  return pixel;
};

const receiveShared = async (sender, receiver) =>
  sendUntil(sender, () => receiver.receiveSharedTexture(), "receiveSharedTexture()");

test("receiveSharedTexture() hands out a closable IOSurface and setFlipY flips it", async () => {
  const { sender, receiver } = await connect("shared");
  receiver.setFlipY(true);
  const flipped = await receiveShared(sender, receiver);
  assert.equal(flipped.width, W);
  assert.equal(flipped.height, H);
  assert.equal(flipped.ownerPid, process.pid);
  assert.equal(flipped.handle.length, 8);
  const flippedPixel = await readBackPixel(flipped);
  closeNativeHandle(flipped.handle);

  receiver.setFlipY(false);
  const upright = await receiveShared(sender, receiver);
  const uprightPixel = await readBackPixel(upright);
  closeNativeHandle(upright.handle);

  assert.notEqual(flippedPixel, uprightPixel);
  receiver.stop();
  sender.stop();
});

// ---- TextureReceiver: push path ----

test("onSharedTexture pushes frames to the callback", async () => {
  const { sender, receiver } = await connect("push");
  const frames = [];
  receiver.onSharedTexture((frame) => {
    frames.push(frame);
    closeNativeHandle(frame.handle);
  });
  const frame = await sendUntil(sender, () => frames[0], "a pushed frame");
  assert.equal(frame.width, W);
  assert.equal(frame.height, H);
  assert.equal(frame.ownerPid, process.pid);
  assert.equal(frame.handle.length, 8);
  assert.equal(typeof frame.pixelFormat, "string");
  receiver.stop();
  sender.stop();
});

test("unsubscribing drops the frames queued for JS and releases their handles", async () => {
  const { sender, receiver } = await connect("push-pending");
  let first = 0;
  receiver.onSharedTexture((frame) => {
    first++;
    closeNativeHandle(frame.handle);
  });
  await sendUntil(sender, () => first > 0, "a pushed frame");
  // Queue more frames than the 3-slot ring holds while the JS thread is
  // busy, then unsubscribe in the same tick. The old callback must never see
  // them, and the native side must release their handles: otherwise the
  // ring stays full and the next subscription gets nothing.
  for (let i = 0; i < 6; i++) {
    sender.sendRgbaBuffer(RED_OVER_BLUE, W, H);
    busyWait(50);
  }
  receiver.onSharedTexture(null);
  first = 0;
  let second = 0;
  receiver.onSharedTexture((frame) => {
    second++;
    closeNativeHandle(frame.handle);
  });
  await sendUntil(sender, () => second > 0, "a frame after resubscribing");
  assert.equal(first, 0, "the old callback saw frames queued before unsubscribing");
  receiver.stop();
  sender.stop();
});

test("a receiver collected without stop() stops pushing", async () => {
  const { name, sender } = await publish("gc-receiver");
  let pushed = 0;
  (() => {
    const receiver = new TextureReceiver(name);
    receiver.onSharedTexture((frame) => {
      pushed++;
      closeNativeHandle(frame.handle);
    });
  })();
  await sendUntil(sender, () => pushed > 0, "a pushed frame");
  await collectGarbage();
  await sleep(100);
  pushed = 0;
  for (let i = 0; i < 10; i++) {
    sender.sendRgbaBuffer(RED_OVER_BLUE, W, H);
    await sleep(30);
  }
  assert.equal(pushed, 0);
  sender.stop();
});

// ---- runner ----

const withTimeout = (promise, ms) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms)),
  ]);

const run = async () => {
  let failed = 0;
  for (const { name, fn } of cases) {
    try {
      await withTimeout(Promise.resolve().then(fn), 20_000);
      console.log(`ok - ${name}`);
    } catch (error) {
      failed++;
      console.log(`not ok - ${name}\n  ${String(error && error.stack).replaceAll("\n", "\n  ")}`);
    }
  }
  console.log(`${cases.length - failed}/${cases.length} passed`);
  app.exit(failed === 0 ? 0 : 1);
};

app.dock?.hide();
app.whenReady().then(run, (error) => {
  console.log(`not ok - app.whenReady\n  ${error}`);
  app.exit(1);
});
