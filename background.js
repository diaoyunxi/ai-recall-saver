/**
 * AI撤回保存器 - 后台 Service Worker
 *
 * 职责：
 *  1. 维护扩展图标角标（撤回计数）。
 *  2. 启动时检查 GitHub Release 最新版本，发现新版本则桌面通知 + 写入存储供 popup 展示。
 *  3. 右键菜单：一键打开/关闭侧边浮层。
 *  4. 消息中转：popup <-> content script。
 *
 * 注意：MV3 Service Worker 会被挂起，定时任务使用 chrome.alarms。
 */
const GITHUB_OWNER = "diaoyunxi";
const REPO_NAME = "ai-recall-saver";
const RELEASE_API = `https://api.github.com/repos/${GITHUB_OWNER}/${REPO_NAME}/releases/latest`;
const MANIFEST = chrome.runtime.getManifest();
const CURRENT_VERSION = MANIFEST.version;


// =====================================================================
// Storage Error Handling Helpers
// =====================================================================
async function safeStorageSet(data) {
  try {
    await chrome.storage.local.set(data);
    return true;
  } catch (e) {
    console.error('[ai-recall-saver] storage.set failed:', e);
    return false;
  }
}

async function safeStorageGet(keys) {
  try {
    return await chrome.storage.local.get(keys);
  } catch (e) {
    console.error('[ai-recall-saver] storage.get failed:', e);
    return {};
  }
}

// ---------- 角标 ----------
const DEBUG = false;
const debugLog = (...args) => { if (DEBUG) console.log('[ai-recall-saver]', ...args); };

function setBadge(count) {
  const text = count > 0 ? (count > 99 ? "99+" : String(count)) : "";
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color: "#e85d5d" });
  chrome.action.setTitle({
    title: count > 0
      ? `AI撤回保存器 - 已捕获 ${count} 条撤回`
      : "AI撤回保存器 - 点击查看撤回历史"
  });
}

// ---------- 各 tab 的撤回计数 ----------
// MV3 Service Worker 会被浏览器随时挂起并重新执行本文件，模块级内存变量
// 在重启后全部清零：内容脚本已经上报过 N 条撤回，用户切回该标签页时角标
// 却变回 0（onActivated 只能读到空的 tabCounts）。
// 改存 chrome.storage.session：随浏览器会话保留、重启浏览器自动清空，
// 与标签页生命周期一致；老版本 Chrome 没有 session 时回退到 local。
const COUNT_STORAGE = chrome.storage.session || chrome.storage.local;
const TAB_COUNTS_KEY = "tabCounts";

async function readTabCounts() {
  try {
    const res = await COUNT_STORAGE.get(TAB_COUNTS_KEY);
    const value = res && res[TAB_COUNTS_KEY];
    return value && typeof value === "object" ? value : {};
  } catch (e) {
    console.error('[ai-recall-saver] read tabCounts failed:', e);
    return {};
  }
}

async function writeTabCounts(counts) {
  try {
    await COUNT_STORAGE.set({ [TAB_COUNTS_KEY]: counts });
  } catch (e) {
    console.error('[ai-recall-saver] write tabCounts failed:', e);
  }
}

// tabCounts 是 read-modify-write：多个标签页几乎同时上报 UPDATE_BADGE，
// 或关闭标签页与上报并发时，两个任务会读到同一份旧快照，后写回的把先写回的
// 覆盖掉（角标计数丢失 / 已关闭标签页的计数残留）。串行化这些操作，读操作
// 也排进同一队列，保证 CONTENT_READY、onActivated 能看到已提交的写入。
let tabCountsQueue = Promise.resolve();

function withTabCounts(task) {
  const op = tabCountsQueue.catch(() => {}).then(task);
  tabCountsQueue = op.catch(() => {});
  return op;
}

function setTabCount(tabId, count) {
  return withTabCounts(async () => {
    const counts = await readTabCounts();
    counts[tabId] = count;
    await writeTabCounts(counts);
  });
}

function removeTabCount(tabId) {
  return withTabCounts(async () => {
    const counts = await readTabCounts();
    delete counts[tabId];
    await writeTabCounts(counts);
  });
}

function badgeForTab(tabId) {
  return withTabCounts(async () => {
    const counts = await readTabCounts();
    setBadge(counts[tabId] || 0);
  });
}

// ---------- 自动更新检查 ----------
function compareVersion(a, b) {
  // 返回 1 表示 a>b，-1 表示 a<b，0 相等
  const pa = String(a).replace(/^v/, "").split(".").map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/, "").split(".").map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

async function checkUpdate() {
  try {
    const res = await fetch(RELEASE_API, { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    const latestTag = data.tag_name || "";
    if (!latestTag) return;
    if (compareVersion(latestTag, CURRENT_VERSION) > 0) {
      // 有新版本
      const info = {
        hasUpdate: true,
        latest: latestTag,
        current: CURRENT_VERSION,
        url: data.html_url,
        downloadUrl: (data.assets && data.assets[0] && data.assets[0].browser_download_url) || data.html_url,
        notes: data.body || "",
        checkedAt: Date.now()
      };
      await chrome.storage.local.set({ updateInfo: info });
      // 桌面通知（使用固定 notification ID，重复调用 create 会更新而非堆叠）
      const NOTIFY_ID = "aisaver-update";
      chrome.notifications.create(NOTIFY_ID, {
        type: "basic",
        iconUrl: "icons/icon128.png",
        title: "AI撤回保存器 发现新版本",
        message: `新版本 ${latestTag} 已发布（当前 v${CURRENT_VERSION}），点击前往更新。`,
        priority: 2,
        isClickable: true
      });
    } else {
      await chrome.storage.local.set({ updateInfo: { hasUpdate: false, current: CURRENT_VERSION, latest: latestTag, checkedAt: Date.now() } });
    }
  } catch (e) {
    // 网络错误静默
  }
}

// 更新通知点击处理（模块级注册一次，避免在 checkUpdate 内重复添加导致泄漏）
// 当通知被关闭而未点击时，不会累积未清理的监听器
chrome.notifications.onClicked.addListener((id) => {
  if (id === "aisaver-update") {
    chrome.storage.local.get("updateInfo", (result) => {
      const url = (result && result.updateInfo && result.updateInfo.url) || "";
      if (url) chrome.tabs.create({ url });
    });
    chrome.notifications.clear(id);
  }
});

// ---------- 消息中转 ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  switch (msg.type) {
    case "CONTENT_READY":
      if (sender.tab && sender.tab.id != null) {
        badgeForTab(sender.tab.id);
      }
      break;
    case "UPDATE_BADGE": {
      const tabId = sender.tab && sender.tab.id;
      if (tabId != null) setTabCount(tabId, msg.count || 0);
      // 仅更新当前活动 tab 的角标
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs[0] && tabs[0].id === tabId) setBadge(msg.count || 0);
      });
      break;
    }
    case "CHECK_UPDATE":
      checkUpdate().then(() => sendResponse({ ok: true })).catch(console.error);
      return true; // 异步响应
    default:
      break;
  }
});

// ---------- 右键菜单 ----------
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "aisaver-toggle-panel",
      title: "AI撤回保存器：打开/关闭历史浮层",
      contexts: ["all"]
    });
  });
  setBadge(0);
  // 创建定时闹钟：每 6 小时检查一次更新
  chrome.alarms.create("aisaver-update-check", { periodInMinutes: 360 });
  // 安装/更新后立即检查一次
  checkUpdate();
});

// 扩展被禁用或浏览器关闭时清理临时数据
chrome.runtime.onSuspend.addListener(() => {
  // 清理临时缓存数据
  chrome.storage.local.remove(['tempData', 'pendingRequests'], () => {
    // console.log('[AI Recall Saver] 清理临时数据完成');
  });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "aisaver-update-check") checkUpdate();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "aisaver-toggle-panel" && tab && tab.id != null) {
    chrome.tabs.sendMessage(tab.id, { type: "TOGGLE_PANEL" }).catch(() => {});
  }
});

// 切换标签页时更新角标（从 session 读取，SW 重启后仍是真实计数）
chrome.tabs.onActivated.addListener((activeInfo) => {
  badgeForTab(activeInfo.tabId);
});

// 标签页关闭时清理计数，防止长期运行时无用数据累积
chrome.tabs.onRemoved.addListener((tabId) => {
  removeTabCount(tabId);
});

// 浏览器启动时检查更新
chrome.runtime.onStartup.addListener(() => {
  checkUpdate();
});
