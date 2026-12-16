/**
 * 辅助校验（node tests/verify_content_init.js）：
 * 1. content.js 初始化前缀不再因 SITE 的暂时性死区抛 ReferenceError；
 * 2. manifest 引用的图标文件确实存在且尺寸正确（Chrome 加载扩展时会校验）。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'content/content.js'), 'utf8');
const start = src.indexOf('(function () {');
const keyLine = src.indexOf('const STORAGE_KEY =');
assert(start >= 0 && keyLine > start, '未找到 content.js 初始化块');
const end = src.indexOf('\n', keyLine);
const snippet = src.slice(start, end) + '\nglobalThis.__key = STORAGE_KEY;\n})();';

const sandbox = {
  console,
  location: { hostname: 'chat.deepseek.com' },
  window: {
    __AISaverLoaded__: false,
    AISaverSites: { getSiteConfig: () => ({ name: 'deepseek' }) },
  },
};
vm.createContext(sandbox);
vm.runInContext(snippet, sandbox, { filename: 'content.js' });
assert.strictEqual(sandbox.__key, 'aisaver_records_deepseek',
  'STORAGE_KEY 应按站点配置生成');
console.log('OK: content.js 初始化前缀可用，STORAGE_KEY =', sandbox.__key);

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
  assert.strictEqual(buf.subarray(1, 4).toString(), 'PNG', `${rel} 不是 PNG`);
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
  const expected = Number((rel.match(/icon(\d+)\.png/) || [])[1]);
  if (expected) assert.strictEqual(w, expected, `${rel} 宽度不符`);
  assert.strictEqual(h, w, `${rel} 应为正方形`);
  console.log('OK: icon', rel, `${w}x${h}`);
}
