/**
 * 审查回归用例：node --test tests/background_regression.test.mjs
 * 在模拟 MV3 环境中执行真实 background.js，验证 tabCounts 的并发读写。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import vm from "node:vm";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CODE = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");

function loadBackground({ getDelay = 20 } = {}) {
  const sessionStore = {};
  const localStore = {};
  const listeners = { onMessage: [], onActivated: [], onRemoved: [] };
  const badges = [];

  const clone = (v) => JSON.parse(JSON.stringify(v));
  const getFrom = (store, keys) => {
    const out = {};
    for (const k of Array.isArray(keys) ? keys : [keys]) {
      if (k in store) out[k] = clone(store[k]);
    }
    return out;
  };

  const chrome = {
    runtime: {
      getManifest: () => ({ version: "1.0.5" }),
      onMessage: { addListener: (f) => listeners.onMessage.push(f) },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onSuspend: { addListener: () => {} },
      sendMessage: () => Promise.resolve(),
    },
    storage: {
      session: {
        get: (keys) => new Promise((res) => setTimeout(() => res(getFrom(sessionStore, keys)), getDelay)),
        set: (obj) => { Object.assign(sessionStore, clone(obj)); return Promise.resolve(); },
      },
      local: {
        get: (keys, cb) => { const out = getFrom(localStore, keys); if (cb) cb(out); return Promise.resolve(out); },
        set: (obj, cb) => { Object.assign(localStore, clone(obj)); if (cb) cb(); return Promise.resolve(); },
        remove: () => Promise.resolve(),
      },
      onChanged: { addListener: () => {} },
    },
    action: {
      setBadgeText: ({ text }) => badges.push(text),
      setBadgeBackgroundColor: () => {},
      setTitle: () => {},
    },
    tabs: {
      query: (_q, cb) => cb([{ id: 1 }]),
      create: () => {},
      sendMessage: () => Promise.resolve(),
      onActivated: { addListener: (f) => listeners.onActivated.push(f) },
      onRemoved: { addListener: (f) => listeners.onRemoved.push(f) },
    },
    notifications: {
      create: () => {},
      clear: () => {},
      onClicked: { addListener: () => {} },
    },
    contextMenus: {
      removeAll: (cb) => cb(),
      create: () => {},
      onClicked: { addListener: () => {} },
    },
    alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
  };

  const ctx = vm.createContext({
    chrome,
    console: { log: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    setTimeout, clearTimeout,
    fetch: async () => ({ ok: false }),
    Date, Math, JSON, Object, Array, String, Number, Error, Promise, parseInt, isNaN,
  });
  vm.runInContext(CODE, ctx, { filename: "background.js" });

  return {
    sessionStore,
    badges,
    listeners,
    badge: (tabId, count) => listeners.onMessage[0](
      { type: "UPDATE_BADGE", count }, { tab: { id: tabId } }, () => {}),
    activate: (tabId) => Promise.all(listeners.onActivated.map((f) => f({ tabId }))),
    remove: (tabId) => Promise.all(listeners.onRemoved.map((f) => f(tabId))),
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("两个标签页同时上报角标，计数不会互相覆盖", async () => {
  const h = loadBackground();
  h.badge(1, 3);
  h.badge(2, 5);
  await wait(150);
  assert.deepEqual(h.sessionStore.tabCounts, { 1: 3, 2: 5 });
});

test("切换标签页时角标能看到尚未提交的上报写入", async () => {
  const h = loadBackground();
  h.badge(7, 4);
  await h.activate(7);
  await wait(150);
  assert.equal(h.badges.at(-1), "4");
});

test("关闭标签页与上报并发时不残留计数", async () => {
  const h = loadBackground();
  h.badge(9, 2);
  await h.remove(9);
  await wait(150);
  assert.equal("9" in (h.sessionStore.tabCounts || {}), false);
});
