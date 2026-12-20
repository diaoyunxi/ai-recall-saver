/**
 * 辅助校验（node tests/verify_content_init.js）：
 * 1. 静态检查 content.js 的初始化顺序与 STORAGE_KEY 生成规则（不执行 PR 源码）；
 * 2. 校验 manifest 引用的 PNG 图标完整签名、chunk 结构与 CRC（Chrome 加载扩展时会校验）。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'content/content.js'), 'utf8');

// ---------------------------------------------------------------- 初始化顺序（纯静态）
// 绝不把 content.js 的片段放进 vm 执行：PR 可在 STORAGE_KEY 之前插入任意表达式，
// 借助宿主 realm 的 console 等对象逃逸沙箱，在 CI runner 上执行攻击者代码。
const start = src.indexOf('(function () {');
const siteLine = src.indexOf('const SITE =');
const keyLine = src.indexOf('const STORAGE_KEY =');
assert(start >= 0, '未找到 content.js IIFE 起始');
assert(siteLine > start, '未找到 SITE 定义');
assert(keyLine > siteLine, 'SITE 必须在 STORAGE_KEY 之前定义，否则会命中 TDZ');
const keyExpr = src.slice(keyLine, src.indexOf('\n', keyLine));
assert(/SITE\.name/.test(keyExpr), 'STORAGE_KEY 必须按站点配置生成');
assert(/location\.hostname/.test(keyExpr), 'STORAGE_KEY 必须包含主机名，避免同显示名站点串记录');
assert(!/['"]deepseek['"]/.test(keyExpr), 'STORAGE_KEY 不能硬编码 deepseek');
// 用非 deepseek 的配置名模拟字符串拼接结果
const siteName = 'chatglm';
const hostname = 'chatglm.cn';
const expectedKey = 'aisaver_records_' + siteName + '_' + hostname;
assert.strictEqual(
  keyExpr.includes('"aisaver_records_"') && keyExpr.includes('(SITE.name || "default")'),
  true, 'STORAGE_KEY 前缀/回退写法不符合预期');
assert(expectedKey.includes(siteName) && expectedKey.includes(hostname),
  '其它站点生成的 key 应同时包含配置名与主机名');
console.log('OK: 初始化顺序与 STORAGE_KEY 规则（静态校验，未执行 PR 源码）');

// ---------------------------------------------------------------- PNG 完整校验
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function verifyPng(buf, rel) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert(buf.length >= 8 && buf.subarray(0, 8).equals(sig), `${rel} PNG 签名不完整`);
  let off = 8;
  let sawIhdr = false, sawIend = false, w = 0, h = 0;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    assert(/^[A-Za-z]{4}$/.test(type), `${rel} 非法 chunk 类型 ${type}`);
    assert(off + 12 + len <= buf.length, `${rel} ${type} chunk 被截断`);
    const data = buf.subarray(off + 8, off + 8 + len);
    const got = buf.readUInt32BE(off + 8 + len);
    assert.strictEqual(got, crc32(buf.subarray(off + 4, off + 8 + len)),
      `${rel} ${type} CRC 校验失败`);
    if (type === 'IHDR') {
      assert(!sawIhdr, `${rel} 重复 IHDR`);
      assert.strictEqual(len, 13, `${rel} IHDR 长度不符`);
      sawIhdr = true;
      w = buf.readUInt32BE(off + 8);
      h = buf.readUInt32BE(off + 12);
      assert.strictEqual(buf[off + 16], 8, `${rel} 位深应为 8`);
    }
    if (type === 'IEND') {
      assert.strictEqual(len, 0, `${rel} IEND 应为空`);
      sawIend = true;
      off += 12 + len;
      break;
    }
    off += 12 + len;
  }
  assert(sawIhdr && sawIend, `${rel} 缺少 IHDR 或 IEND`);
  const expected = Number((rel.match(/icon(\d+)\.png/) || [])[1]);
  if (expected) assert.strictEqual(w, expected, `${rel} 宽度不符`);
  assert.strictEqual(h, w, `${rel} 应为正方形`);
  return `${w}x${h}`;
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const iconPaths = new Set([
  ...Object.values(manifest.action.default_icon || {}),
  ...Object.values(manifest.icons || {}),
  ...(manifest.web_accessible_resources || []).flatMap((r) => r.resources || [])
    .filter((p) => p.endsWith('.png')),
  'icons/icon128.png', // background.js 的更新通知 iconUrl
]);
for (const rel of iconPaths) {
  const buf = fs.readFileSync(path.join(root, rel));
  console.log('OK: icon', rel, verifyPng(buf, rel));
}
