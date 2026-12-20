/**
 * background.js 的 tabCounts 读写并发回归测试。
 *
 * 用 vm 加载真实的 background.js，桩掉 chrome API，并给 storage.session
 * 的 get/set 加上异步延迟，制造 MV3 事件循环里真实的交错时序。
 *
 *   node tests/test_tab_counts_concurrency.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function loadBackground() {
  const captured = {};
  const store = { counts: {} };
  const hold = (name) => ({ addListener: (cb) => { captured[name] = cb; } });
  const noop = () => {};

  const chrome = {
    runtime: {
      getManifest: () => ({ version: '1.0.5' }),
      onMessage: hold('onMessage'),
      onInstalled: hold('onInstalled'),
      onSuspend: hold('onSuspend'),
      onStartup: hold('onStartup'),
      lastError: undefined,
      sendMessage: () => Promise.resolve(),
    },
    action: { setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop },
    storage: {
      local: {
        get: (keys, cb) => { if (cb) setTimeout(() => cb({}), 0); return Promise.resolve({}); },
        set: (data, cb) => { if (cb) setTimeout(() => cb(), 0); return Promise.resolve(); },
        remove: (keys, cb) => { if (cb) setTimeout(() => cb(), 0); return Promise.resolve(); },
      },
      session: {
        get: async (key) => {
          await delay(10);
          return key === 'tabCounts' ? { tabCounts: { ...store.counts } } : {};
        },
        set: async (obj) => {
          await delay(10);
          store.counts = { ...obj.tabCounts };
        },
      },
      onChanged: hold('onChanged'),
    },
    notifications: { create: () => Promise.resolve('id'), clear: noop, onClicked: hold('notifClicked') },
    contextMenus: { removeAll: (cb) => cb && cb(), create: noop, onClicked: hold('menuClicked') },
    alarms: { create: noop, onAlarm: hold('onAlarm') },
    tabs: {
      query: (_q, cb) => cb([]),
      get: () => Promise.reject(new Error('no tab')),
      update: noop,
      create: noop,
      sendMessage: () => Promise.resolve(),
      onActivated: hold('onActivated'),
      onRemoved: hold('onRemoved'),
    },
    windows: { update: noop },
  };

  const sandbox = {
    chrome,
    console: { log: noop, debug: noop, warn: noop, error: noop },
    fetch: () => Promise.reject(new Error('network disabled in test')),
    setTimeout,
    clearTimeout,
    URL,
  };
  vm.runInNewContext(src, sandbox, { filename: 'background.js' });
  return { captured, store };
}

function updateBadge(captured, tabId, count) {
  captured.onMessage(
    { type: 'UPDATE_BADGE', count },
    { tab: { id: tabId } },
    () => {},
  );
}

async function testConcurrentUpdates() {
  const { captured, store } = loadBackground();
  updateBadge(captured, 11, 3);
  updateBadge(captured, 12, 7);
  await delay(200);
  assert.deepEqual(store.counts, { 11: 3, 12: 7 },
    '两个标签页并发上报时不能互相覆盖');
  console.log('OK: 并发 UPDATE_BADGE 不丢计数');
}

async function testRemoveRacingWithUpdate() {
  const { captured, store } = loadBackground();
  updateBadge(captured, 11, 3);
  await delay(100);
  // 标签页 11 被关闭，同时标签页 12 上报新计数
  captured.onRemoved(11);
  updateBadge(captured, 12, 9);
  await delay(200);
  assert.deepEqual(store.counts, { 12: 9 },
    '删除与写入并发时删除不能被旧快照复活');
  console.log('OK: onRemoved 与 UPDATE_BADGE 并发结果正确');
}

await testConcurrentUpdates();
await testRemoveRacingWithUpdate();
console.log('PASS: tabCounts 并发回归测试通过');
