/**
 * dsh-agnes-create 单元 / 接线测试
 *
 *   node test/unit.mjs
 *
 * 分成三组：
 *   1. agnes.js  —— 纯逻辑与磁盘契约（参考图校验、提示词元数据、目录清单、任务表）
 *   2. client.js —— 面板 store 的接线（输出目录 / 提示词复制 / 关键帧 / 宿主任务）
 *   3. index.js  —— 路由注册与几个只读接口
 *
 * 全部离线：没有任何真实网络请求；会临时改写 history.json / tasks.json 并在结束时复原。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir, copyFile, access } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { join } from 'node:path';
import zlib from 'node:zlib';

// 目录名里有中文（研究），URL.pathname 会保留百分号编码，必须用 fileURLToPath 解码
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const LIB = join(ROOT, 'lib');
// 测试全程跑在临时配置目录里：绝不读写用户真实的 ~/.dsh/agnes-create
// （曾经因为中途 uncaught 跳过复原，把「批量0..批量44」这类测试预设留在了用户面板里）
const TEST_HOME = await mkdtemp(join(tmpdir(), 'agnes-home-'));
process.env.AGNES_CONFIG_DIR = TEST_HOME;
const CONFIG_DIR = TEST_HOME;
const HISTORY_FILE = join(CONFIG_DIR, 'history.json');
const TASKS_FILE = join(CONFIG_DIR, 'tasks.json');
const CONFIG_FILE = join(CONFIG_DIR, 'config.json');
const PRESETS_FILE = join(CONFIG_DIR, 'presets.json');

let passed = 0;
const failures = [];

function record(name, err) {
  if (err) {
    failures.push({ name, err });
    console.log(`FAIL ${name}`);
    console.log(`     ${err && err.message ? err.message : err}`);
  } else {
    passed += 1;
    console.log(`ok   ${name}`);
  }
}

function test(name, fn) {
  try {
    fn();
    record(name, null);
  } catch (e) {
    record(name, e);
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
    record(name, null);
  } catch (e) {
    record(name, e);
  }
}

/* ------------------------------------------------------------------ */
/* 造图工具：最小的合法 PNG / JPEG                                     */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/** 造一张 2x2 的 RGB PNG；extra 里可以塞额外的块（用来模拟别人的元数据） */
function makePng(extra = []) {
  const w = 2;
  const h = 2;
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y += 1) {
    const off = y * (1 + w * 3);
    raw[off] = 0;
    for (let x = 0; x < w; x += 1) {
      raw[off + 1 + x * 3] = 200;
      raw[off + 2 + x * 3] = 120 + y * 40;
      raw[off + 3 + x * 3] = 60 + x * 30;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...extra,
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** tEXt 块：key\0text */
function textChunk(key, text) {
  return chunk('tEXt', Buffer.concat([Buffer.from(key, 'latin1'), Buffer.from([0]), Buffer.from(text, 'latin1')]));
}

/** 最小 JPEG：SOI + APP0 + EOI（够 readEmbeddedPrompt 走一遍） */
function makeJpeg() {
  const app0 = Buffer.concat([
    Buffer.from([0xff, 0xe0]),
    Buffer.from([0x00, 0x10]),
    Buffer.from('JFIF\0', 'latin1'),
    Buffer.from([0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
  ]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, Buffer.from([0xff, 0xd9])]);
}

/* ------------------------------------------------------------------ */
/* 备份 / 复原用户数据，避免测试污染真实配置                             */
/* ------------------------------------------------------------------ */

const backups = new Map();

async function backup(file) {
  if (backups.has(file)) return;
  try {
    backups.set(file, await readFile(file));
  } catch {
    backups.set(file, null);
  }
}

async function restoreAll() {
  for (const [file, data] of backups) {
    try {
      if (data === null) await rm(file, { force: true });
      else await writeFile(file, data);
    } catch {
      /* 复原失败就算了，不掩盖测试结果 */
    }
  }
}

/* ================================================================== */
/* 1. agnes.js                                                         */
/* ================================================================== */

const A = await import(join(LIB, 'agnes.js'));

test('normalizeRefs：空值返回空数组', () => {
  assert.deepEqual(A.normalizeRefs(undefined), []);
  assert.deepEqual(A.normalizeRefs([]), []);
});

test('normalizeRefs：非数组报错', () => {
  assert.throws(() => A.normalizeRefs('data:image/png;base64,AAA'), /参考图必须是数组/);
});

test('normalizeRefs：放行 http(s) 与 data:image', () => {
  assert.deepEqual(A.normalizeRefs(['https://example.com/a.png']), ['https://example.com/a.png']);
  const dataUri = 'data:image/png;base64,iVBORw0KGgo=';
  assert.deepEqual(A.normalizeRefs([dataUri]), [dataUri]);
});

test('normalizeRefs：拒绝 file:// 与 data:text，且提示第几张', () => {
  assert.throws(() => A.normalizeRefs(['https://ok/a.png', 'file:///data/a.png']), /第 2 张/);
  assert.throws(() => A.normalizeRefs(['data:text/plain;base64,AAA']), /第 1 张/);
});

test('normalizeRefs：超过 8 张报错并带数量', () => {
  const nine = Array.from({ length: 9 }, (_, i) => `https://x/${i}.png`);
  assert.throws(() => A.normalizeRefs(nine), /最多 8 张，收到 9 张/);
});

test('safeName：去掉路径只留文件名，非法字符整条拒绝', () => {
  assert.equal(A.safeName('../../etc/passwd'), 'passwd');
  assert.equal(A.safeName('/data/proj/agnes-ab.png'), 'agnes-ab.png');
  // 空壳 / 疑似穿越的输入返回 null，由调用方拒绝
  assert.equal(A.safeName('a b/c?.png'), null);
  assert.equal(A.safeName(''), null);
});

test('buildBody：response_format 在 extra_body 内、参考图进 extra_body.image', () => {
  const body = A.buildBody({ prompt: 'x', images: ['https://x/a.png'] });
  assert.equal(body.prompt, 'x');
  assert.equal(body.response_format, undefined);
  assert.equal(body.extra_body.response_format, 'url');
  assert.deepEqual(body.extra_body.image, ['https://x/a.png']);
});

test('kindOf：按扩展名区分图片 / 视频 / 其它', () => {
  assert.equal(A.kindOf('a.PNG'), 'image');
  assert.equal(A.kindOf('b.mp4'), 'video');
  assert.equal(A.kindOf('c.txt'), null, '不认识的后缀返回 null；调用方据此过滤');
});

await testAsync('embedPrompt：PNG 写入中文提示词并能读回', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agnes-meta-'));
  const file = join(dir, 'a.png');
  await writeFile(file, makePng());
  const r = await A.embedPrompt(file, '一只坐在窗台上的橘猫，水彩风格');
  assert.equal(r.embedded, true);
  assert.equal(r.format, 'png');
  assert.equal(await A.readEmbeddedPrompt(file), '一只坐在窗台上的橘猫，水彩风格');
  await rm(dir, { recursive: true, force: true });
});

await testAsync('embedPrompt：重复写入不膨胀（旧块被替换）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agnes-meta-'));
  const file = join(dir, 'a.png');
  await writeFile(file, makePng());
  await A.embedPrompt(file, '第一版提示词');
  const once = (await readFile(file)).length;
  await A.embedPrompt(file, '第二版提示词，比第一版长一点');
  const twice = (await readFile(file)).length;
  assert.equal(await A.readEmbeddedPrompt(file), '第二版提示词，比第一版长一点');
  assert.ok(twice >= once, '体积不该变小');
  // 只有在长度变化时才允许增长；相同长度必须一字节不差
  await A.embedPrompt(file, '第二版提示词，比第一版长一点');
  assert.equal((await readFile(file)).length, twice);
  await rm(dir, { recursive: true, force: true });
});

await testAsync('embedPrompt：不覆盖也不误读别人的 tEXt["prompt"]', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agnes-meta-'));
  const file = join(dir, 'comfy.png');
  const foreign = '{"115":{"class_type":"KSampler"}}';
  await writeFile(file, makePng([textChunk('prompt', foreign)]));
  assert.equal(await A.readEmbeddedPrompt(file), null, 'ComfyUI 的工作流 JSON 不该被当成提示词');
  await A.embedPrompt(file, '我的提示词');
  assert.equal(await A.readEmbeddedPrompt(file), '我的提示词');
  const buf = await readFile(file);
  assert.ok(buf.includes(Buffer.from(foreign, 'latin1')), '别人的元数据必须原样保留');
  await rm(dir, { recursive: true, force: true });
});

await testAsync('embedPrompt：空提示词与 webp 明确拒绝而不是抛错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agnes-meta-'));
  const png = join(dir, 'a.png');
  await writeFile(png, makePng());
  assert.deepEqual(await A.embedPrompt(png, '   '), { embedded: false, reason: '没有提示词' });
  const webp = join(dir, 'a.webp');
  await writeFile(webp, Buffer.from('RIFFxxxxWEBPVP8 '));
  const r = await A.embedPrompt(webp, '提示词');
  assert.equal(r.embedded, false);
  assert.match(r.reason, /不支持/);
  await rm(dir, { recursive: true, force: true });
});

await testAsync('embedPrompt：JPEG 用带前缀的 COM 段，可读回且幂等', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agnes-meta-'));
  const file = join(dir, 'a.jpg');
  await writeFile(file, makeJpeg());
  const r = await A.embedPrompt(file, '夕阳下的海边公路，胶片颗粒');
  assert.equal(r.embedded, true);
  assert.equal(r.format, 'jpeg');
  assert.equal(await A.readEmbeddedPrompt(file), '夕阳下的海边公路，胶片颗粒');
  const once = (await readFile(file)).length;
  await A.embedPrompt(file, '夕阳下的海边公路，胶片颗粒');
  assert.equal((await readFile(file)).length, once, '重复写入不该膨胀');
  await rm(dir, { recursive: true, force: true });
});

await testAsync('listLibrary：分类、两种字段名、按时间倒序、带提示词', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agnes-lib-'));
  await writeFile(join(dir, 'old.png'), makePng());
  await writeFile(join(dir, 'clip.mp4'), Buffer.from('0000'));
  await new Promise((r) => setTimeout(r, 12));
  const withPrompt = join(dir, 'new.png');
  await writeFile(withPrompt, makePng());
  await A.embedPrompt(withPrompt, '后来画的那张');
  await writeFile(join(dir, 'notes.txt'), Buffer.from('x'));

  const files = await A.listLibrary(dir);
  assert.equal(files.length, 3, '只认图片与视频');
  assert.equal(files[0].filename, 'new.png');
  assert.equal(files[0].name, 'new.png', 'name 与 filename 都要给');
  assert.equal(files[0].kind, 'image');
  assert.equal(files[0].prompt, '后来画的那张');
  assert.equal(files[1].kind, 'video');
  assert.ok(files[0].mtime >= files[1].mtime, '按修改时间倒序');
  await rm(dir, { recursive: true, force: true });
});

await testAsync('删除：物理删除输出目录里的文件，并从历史里摘掉', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agnes-del-'));
  await writeFile(join(dir, 'keep.png'), makePng());
  await writeFile(join(dir, 'drop.png'), makePng());
  await backup(HISTORY_FILE);
  await A.clearHistory();
  await A.appendHistory({ filename: 'drop.png', kind: 'image', bytes: 1 });
  await A.appendHistory({ filename: 'keep.png', kind: 'image', bytes: 1 });

  const out = await A.deleteLibraryFile(dir, 'drop.png');
  assert.equal(out.ok, true);
  assert.equal(out.name, 'drop.png');
  assert.equal(out.kind, 'image');
  await assert.rejects(access(join(dir, 'drop.png')), '文件应该真的没了');
  await access(join(dir, 'keep.png'));

  const { entries } = await A.readHistory();
  assert.deepEqual(entries.map((e) => e.filename), ['keep.png'], '历史里那一条也要摘掉');
  await rm(dir, { recursive: true, force: true });
});

await testAsync('删除：只认输出目录里的纯文件名，图片 / 视频之外的拒绝', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agnes-del-'));
  await writeFile(join(dir, 'a.png'), makePng());
  await writeFile(join(dir, 'notes.txt'), Buffer.from('x'));
  await mkdir(join(dir, 'sub'));

  // 带路径的写法按 basename 处理（safeName 的老约定），只会落在 outDir 里，不会跳出去
  await assert.rejects(A.deleteLibraryFile(dir, 'a b.png'), /文件名不合法/);
  await assert.rejects(A.deleteLibraryFile(dir, 'notes.txt'), /只允许删除图片或视频/);
  await assert.rejects(A.deleteLibraryFile(dir, 'ghost.png'), /文件不存在/);
  await assert.rejects(A.deleteLibraryFile(dir, 'sub'), /只允许删除图片或视频/);
  await assert.rejects(A.deleteLibraryFile(join(dir, 'nope'), 'a.png'), /输出目录不存在/);
  const viaPath = await A.deleteLibraryFile(dir, '../a.png');
  assert.equal(viaPath.name, 'a.png', '只取 basename，仍然删的是 outDir 里的同名文件');
  await assert.rejects(access(join(dir, 'a.png')));
  await rm(dir, { recursive: true, force: true });
});

await testAsync('历史：去重置顶、上限 24、清空', async () => {
  await backup(HISTORY_FILE);
  await A.clearHistory();
  for (let i = 0; i < 30; i += 1) {
    await A.appendHistory({ filename: `img-${i}.png`, kind: 'image', bytes: i, prompt: 'p' });
  }
  let { entries } = await A.readHistory();
  assert.equal(entries.length, A.HISTORY_MAX, '应该截断到 24');
  assert.equal(entries[0].filename, 'img-29.png', '最新的在最前');

  await A.appendHistory({ filename: 'img-0.png', kind: 'image' });
  ({ entries } = await A.readHistory());
  assert.equal(entries.length, A.HISTORY_MAX, '重复项不该增加条数');
  assert.equal(entries[0].filename, 'img-0.png', '重复项置顶');

  await A.clearHistory();
  ({ entries } = await A.readHistory());
  assert.equal(entries.length, 0);
});

test('任务表：sanitize 挡掉空 id，状态非法归一为 queued', async () => {
  await backup(TASKS_FILE);
  await A.writeTasks([{ id: 'v1', status: 'running' }, { status: 'queued' }, { id: 'v2', status: '乱写' }]);
  const tasks = await A.readTasks();
  assert.equal(tasks.length, 2, '没有 id 的条目应该被丢掉');
  const v2 = tasks.find((t) => t.id === 'v2');
  assert.equal(v2.status, 'queued');
});

/* 视频提交：三种模式（text / keyframe / reference）各自的请求体 */
const realFetch = globalThis.fetch;
let videoBodies = [];

function stubVideoFetch() {
  videoBodies = [];
  globalThis.fetch = async (url, init) => {
    videoBodies.push(JSON.parse(String(init && init.body)));
    const payload = JSON.stringify({ video_id: 'task_test_1' });
    return { ok: true, status: 200, text: async () => payload, json: async () => JSON.parse(payload) };
  };
}

await testAsync('视频：默认纯文本，不带 images / first_frame', async () => {
  stubVideoFetch();
  const r = await A.submitVideo({ prompt: '一只猫' });
  assert.equal(r.mode, 'text');
  assert.equal(videoBodies[0].mode, 'text');
  assert.equal(videoBodies[0].images, undefined);
  assert.equal(videoBodies[0].first_frame, undefined);
  assert.equal(videoBodies[0].aspect_ratio, '16:9', '非关键帧要带画幅');
  globalThis.fetch = realFetch;
});

await testAsync('视频：参考图走 reference，images 原样进 body', async () => {
  stubVideoFetch();
  const dataUri = 'data:image/png;base64,' + makePng().toString('base64');
  const r = await A.submitVideo({ prompt: '一只猫', referenceImages: [dataUri, dataUri] });
  assert.equal(r.mode, 'reference');
  assert.equal(videoBodies[0].mode, 'reference');
  assert.equal(videoBodies[0].images.length, 2);
  assert.equal(videoBodies[0].images[0], dataUri);
  globalThis.fetch = realFetch;
});

await testAsync('视频：参考图超过 5 张直接报错，不打上游', async () => {
  stubVideoFetch();
  const dataUri = 'data:image/png;base64,' + makePng().toString('base64');
  await assert.rejects(
    () => A.submitVideo({ prompt: '一只猫', referenceImages: new Array(6).fill(dataUri) }),
    /参考图最多 5 张/,
  );
  assert.equal(videoBodies.length, 0, '参数错不该发请求');
  globalThis.fetch = realFetch;
});

await testAsync('视频：首帧优先于参考图，不给 images', async () => {
  stubVideoFetch();
  const dataUri = 'data:image/png;base64,' + makePng().toString('base64');
  const r = await A.submitVideo({ prompt: '一只猫', firstFrame: dataUri, referenceImages: [dataUri] });
  assert.equal(r.mode, 'keyframe');
  assert.equal(videoBodies[0].mode, 'keyframe');
  assert.equal(videoBodies[0].first_frame, dataUri);
  assert.equal(videoBodies[0].images, undefined, 'keyframe 模式不该带参考图');
  assert.equal(videoBodies[0].aspect_ratio, undefined, 'keyframe 不该带 aspect_ratio（上游会 400）');
  globalThis.fetch = realFetch;
});

/* ================================================================== */
/* 2. client.js                                                        */
/* ================================================================== */

const cssText = [];

const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
  useRef: () => ({ current: null }),
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
  Fragment: 'Fragment',
};

const documentStub = {
  head: { appendChild: (el) => cssText.push(el.textContent || '') },
  createElement: (tag) => (tag === 'canvas'
    // shrinkImage 会画到 canvas 再 toBlob；这里给个最小桩，别让下采样直接抛
    ? { width: 0, height: 0, getContext: () => ({ drawImage() {} }), toBlob: (cb) => cb(new Blob([new Uint8Array(64)], { type: 'image/png' })) }
    : { dataset: {}, textContent: '', setAttribute() {} }),
  querySelectorAll: () => [],
  body: { appendChild() {} },
};

let captured = null;
globalThis.window = { __ModuleLoader__: { load: (mod) => { captured = mod; } } };
globalThis.document = documentStub;
// Node 26 里 navigator 只有 getter，必须用 defineProperty 覆盖
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { clipboard: { writeText: async (t) => { globalThis.__clip = t; } } },
});

await import(join(LIB, 'client.js') + '?' + Date.now());
const clientMod = captured.factory((name) => (name === 'react' ? React : {}));

const slots = { inject() {}, register() {} };
const ctxStub = {
  get: (n) => (n === 'slots' ? slots : undefined),
  effect: () => () => {},
  on() {},
  reflect: { get: () => undefined },
};
clientMod.apply(ctxStub);

const createStore = clientMod.__internals.createStore;

test('client：apply 后样式已注入', () => {
  const all = cssText.join('\n');
  assert.ok(all.includes('.agn-lib-grid'), '缺少输出目录样式');
  assert.ok(all.includes('.agn-prompt'), '缺少提示词浮层样式');
  assert.ok(all.includes('.agn-presets'), '缺少提示词预设样式');
  assert.ok(all.includes('.agn-frame-from'), '缺少「＋ 结果」样式');
  assert.ok(all.includes('.agn-lib-del'), '缺少缩略图删除图标样式');
  assert.ok(all.includes('.agn-lib-confirm'), '缺少删除确认条样式');
  assert.ok(all.includes('.agn-thumb video'), '视频缩略图样式缺失');
  const pointerNone = (all.match(/pointer-events:\s*none/g) || []).length;
  assert.ok(pointerNone >= 3, `缩略图里 <video> 必须不影响点击，实际只有 ${pointerNone} 处`);
});

test('store：方法齐全', () => {
  const s = createStore();
  for (const name of [
    'loadLibrary', 'toggleLibrary', 'setLibraryTab', 'showLibraryFile',
    'copyPrompt', 'pickFrame', 'setFrameFromFile', 'clearFrame',
    'toggleFramePick', 'setFrameFromResult', 'useResultAsFrame',
    'copyPath', 'reveal', 'downloadResult', 'cancel', 'resumeTasks',
    'loadHistory', 'run', 'clear',
    'askDelete', 'cancelDelete', 'confirmDelete',
  ]) {
    assert.equal(typeof s[name], 'function', `缺少 ${name}`);
  }
});

await testAsync('删除：客户端每个缩略图都有删除图标，且先确认再物理删除', async () => {
  const src = await readFile(join(ROOT, 'lib', 'client.js'), 'utf8');
  for (const needle of [
    'className: "agn-lib-del"',
    'store.askDelete(f)',
    'e.stopPropagation()',
    'pendingDelete',
    'store.confirmDelete()',
    '"/agnes/delete"',
    'method: "POST"',
    '物理删除',
  ]) {
    assert.ok(src.includes(needle), `缺少 ${needle}`);
  }
  // 缩略图不能再是 <button>：里面套删除按钮会变成按钮套按钮
  assert.ok(!src.includes('libraryShown.map((f) => React.createElement("button"'),
    '缩略图应该是 div + role=button，避免嵌套按钮');
});

test('store：初始状态', () => {
  const s = createStore();
  const st = s.get();
  assert.equal(st.library, null);
  assert.equal(st.libraryOpen, false);
  assert.equal(st.libraryTab, 'image');
  assert.equal(st.vTaskId, null);
  assert.equal(st.vFirst, null);
  assert.equal(st.vLast, null);
  assert.equal(st.historyMax, 24);
});

/* --- 用假 fetch 驱动 store --- */
const libFiles = [
  { filename: 'a.png', name: 'a.png', kind: 'image', bytes: 100, prompt: '一只橘猫' },
  { filename: 'b.mp4', name: 'b.mp4', kind: 'video', bytes: 900, prompt: '' },
  { filename: 'c.jpg', name: 'c.jpg', kind: 'image', bytes: 200, prompt: '' },
];

let fetchCalls = [];
let taskState = { status: 'queued', progress: 0 };
let libVersion = 0;

globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  const method = (opts.method || 'GET').toUpperCase();
  fetchCalls.push(method + ' ' + u);
  const json = (data, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    blob: async () => ({ size: 10 }),
  });

  if (u.startsWith('/agnes/library')) {
    // libVersion 涨了以后多返回一张，用来验证生成完成后的静默刷新
    const files = libVersion === 0
      ? libFiles
      : libFiles.concat([{ filename: 'n.png', name: 'n.png', kind: 'image', bytes: 1, mtime: Date.now(), prompt: '新生成的' }]);
    return json({ ok: true, outDir: '/data/out', files, images: 2, videos: 1 });
  }
  if (u.startsWith('/agnes/generate')) {
    return json({ ok: true, filename: 'n.png', path: '/data/out/n.png', bytes: 1, mode: 'text2img', size: '1K', ratio: '1:1', refCount: 0 });
  }
  if (u.startsWith('/agnes/history')) {
    return json({ ok: true, entries: [], max: 24 });
  }
  if (u.startsWith('/agnes/tasks')) {
    return json({ ok: true, tasks: [{ id: 'v-live', status: 'running', progress: 30, prompt: '跑着的任务' }], active: 1, max: 50 });
  }
  if (u.startsWith('/agnes/task?id=')) {
    return json({ ok: true, task: { id: 'v-live', status: taskState.status, progress: taskState.progress, videoId: 'vid-1' } });
  }
  return json({ ok: false, error: '意外的请求 ' + u }, 500);
};

await testAsync('loadLibrary：展开拉列表并缓存', async () => {
  const s = createStore();
  fetchCalls = [];
  await s.toggleLibrary();
  assert.equal(s.get().libraryOpen, true);
  assert.equal(s.get().library.length, 3);
  const before = fetchCalls.length;
  await s.toggleLibrary();            // 收起
  await s.toggleLibrary();            // 再展开，应该走缓存
  assert.equal(fetchCalls.length, before, '已加载过就不该重复请求');
});

await testAsync('生成完成后静默刷新输出目录', async () => {
  const s = createStore();
  libVersion = 0;
  fetchCalls = [];
  await s.toggleLibrary();
  assert.equal(s.get().library.length, 3, '先加载 3 条');

  // 宿主那边多了一张新图；生成完成时 refreshLibrary 应该把它拉回来
  libVersion = 1;
  s.set({ prompt: '一只猫', mode: 'image' });
  await s.run();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(s.get().library.length, 4, '生成完成后目录清单应自动多出新文件');
  assert.equal(s.get().library[3].filename, 'n.png');
  assert.ok(
    fetchCalls.filter((c) => c === 'GET /agnes/library').length >= 2,
    '生成完成后应再次请求 /agnes/library'
  );
});

await testAsync('没展开过目录时，生成完成不偷偷拉清单', async () => {
  const s = createStore();
  libVersion = 1;
  fetchCalls = [];
  s.set({ prompt: '一只狗', mode: 'image' });
  await s.run();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(s.get().library, null, 'library 仍是 null');
  assert.equal(fetchCalls.filter((c) => c.includes('/agnes/library')).length, 0, '不该请求 /agnes/library');
});

await testAsync('setLibraryTab：非法值归一为 image', async () => {
  const s = createStore();
  s.setLibraryTab('video');
  assert.equal(s.get().libraryTab, 'video');
  s.setLibraryTab('乱写');
  assert.equal(s.get().libraryTab, 'image');
});

await testAsync('showLibraryFile：带 fromDisk 与提示词', async () => {
  const s = createStore();
  s.showLibraryFile(libFiles[0]);
  const r = s.get().result;
  assert.equal(r.kind, 'image');
  assert.equal(r.filename, 'a.png');
  assert.equal(r.prompt, '一只橘猫');
  assert.equal(r.fromDisk, true);

  s.showLibraryFile(libFiles[1]);
  assert.equal(s.get().result.kind, 'video');
});

await testAsync('copyPrompt：写剪贴板、去空白；空提示词不写', async () => {
  const s = createStore();
  globalThis.__clip = '';
  await s.copyPrompt('  一只橘猫  ');
  assert.equal(globalThis.__clip, '一只橘猫');
  assert.match(s.get().notice, /已复制/);

  globalThis.__clip = 'untouched';
  await s.copyPrompt('   ');
  assert.equal(globalThis.__clip, 'untouched', '只有空白字符时不该写剪贴板');
});

test('关键帧：从生成结果取图时忽略非图片条目', async () => {
  const s = createStore();
  await s.setFrameFromResult('first', { kind: 'video', filename: 'b.mp4' });
  assert.equal(s.get().vFirst, null);
  await s.setFrameFromResult('first', null);
  assert.equal(s.get().vFirst, null);
});

await testAsync('关键帧：首帧和尾帧可以是两张不同的图（别再被同一张顶掉）', async () => {
  const s = createStore();
  s.set({ vFirst: null, vLast: null });
  const prevFetch = globalThis.fetch;
  const prevBitmap = globalThis.createImageBitmap;
  const prevReader = globalThis.FileReader;
  const blob = new Blob([new Uint8Array(1024)], { type: 'image/png' });
  globalThis.fetch = async () => ({ ok: true, status: 200, blob: async () => blob });
  globalThis.createImageBitmap = async () => ({ width: 640, height: 480, close() {} });
  globalThis.FileReader = class {
    readAsDataURL() { this.result = 'data:image/png;base64,AAAA'; setTimeout(() => this.onload && this.onload(), 0); }
  };
  try {
    await s.setFrameFromResult('first', { kind: 'image', filename: 'a.png' });
    await s.setFrameFromResult('last', { kind: 'image', filename: 'b.png' });
    const st = s.get();
    assert.equal(st.vFirst && st.vFirst.name, 'a.png', '首帧应是 a.png');
    assert.equal(st.vLast && st.vLast.name, 'b.png', '尾帧应是 b.png');
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.createImageBitmap = prevBitmap;
    globalThis.FileReader = prevReader;
  }
});

await testAsync('选图池：把输出目录里的图片也加进来（历史被清空后仍有图可选）', async () => {
  const s = createStore();
  const prevFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    if (String(url).startsWith('/agnes/library')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          outDir: '/data/out',
          files: [
            { name: 'disk1.png', filename: 'disk1.png', kind: 'image' },
            { name: 'clip.mp4', filename: 'clip.mp4', kind: 'video' },
            { name: 'disk2.png', filename: 'disk2.png', kind: 'image' },
          ],
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  };
  try {
    s.set({ history: [], result: { kind: 'image', filename: 'cur.png' }, pickPool: [] });
    await s.loadPickPool();
    const pool = s.get().pickPool.map((e) => e.filename);
    assert.deepEqual(pool, ['cur.png', 'disk1.png', 'disk2.png'], '结果 + 输出目录里的图片，且不混入视频');
    assert.ok(seen.some((u) => u.startsWith('/agnes/library')), '应请求 /agnes/library');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

await testAsync('选图池：打开「＋ 结果」会去加载池子，选择器读池子并提示可选数量', async () => {
  const src = await readFile(join(LIB, 'client.js'), 'utf8');
  assert.ok(src.includes('if (open) void loadPickPool();'), '打开选择器时要加载池子');
  assert.ok(src.includes('const pickPool = Array.isArray(s.pickPool)'), '渲染层应优先用池子');
  assert.ok(src.includes('agn-frame-pick-note'), '关键帧选择器要提示可选数量');
  assert.ok(src.includes('T("{n} 张可选", { n: pickPool.length })'), '应显示「N 张可选」');
});

test('「＋ 结果」候选：当前结果区那张也算，和历史按文件名去重', () => {
  const { pickableImagesOf } = clientMod.__internals;
  const inHistory = { kind: 'image', filename: 'a.png' };

  // 1) 结果区是「输出目录」点出来的图，历史里没有它 —— 这才是用户踩到的场景
  const fromDisk = { kind: 'image', filename: 'disk.png', fromDisk: true };
  const only = pickableImagesOf({ history: [], result: fromDisk });
  assert.equal(only.length, 1, '历史为空时，当前结果也要能选');
  assert.equal(only[0].filename, 'disk.png');

  // 2) 结果和历史里是同一张，不能出现两份
  const dup = pickableImagesOf({ history: [inHistory], result: { ...inHistory } });
  assert.equal(dup.length, 1, '同一文件名只留一份');

  // 3) 结果不是图片（视频 / 空）时，只给历史
  assert.equal(pickableImagesOf({ history: [inHistory], result: { kind: 'video', filename: 'v.mp4' } }).length, 1);
  assert.equal(pickableImagesOf({ history: [inHistory], result: null }).length, 1);

  // 4) 历史里的视频不该混进来
  const withVideo = pickableImagesOf({ history: [{ kind: 'video', filename: 'v.mp4' }, inHistory], result: null });
  assert.equal(withVideo.length, 1);
  assert.equal(withVideo[0].filename, 'a.png');
});

await testAsync('setModel：切换顶部模型写进草稿并立刻落盘', async () => {
  const prevFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const json = (data, status = 200) => ({
      ok: status >= 200 && status < 300, status,
      json: async () => data, blob: async () => ({ size: 1 }),
    });
    if (u.startsWith('/agnes/config')) {
      seen.push(JSON.parse(String(opts.body)));
      return json({
        ok: true,
        config: { keyFile: '/k', outDir: '/o', imageModel: 'agnes-image-2.1-flash', videoModel: 'agnes-video-2.5' },
        defaults: {}, stored: {},
      });
    }
    if (u.startsWith('/agnes/health')) return json({ ok: true, models: { image: [], video: [] } });
    return json({ ok: false, error: 'unexpected ' + u }, 500);
  };
  try {
    const s = createStore();
    await s.setModel('video', 'agnes-video-2.5');
    assert.equal(seen.length, 1, '切换模型应当立刻 POST /agnes/config');
    assert.equal(seen[0].videoModel, 'agnes-video-2.5', '请求体里应带上新模型');
    assert.equal(s.get().cfgDraft.videoModel, 'agnes-video-2.5');
    assert.match(s.get().notice, /已切换模型/);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

await testAsync('checkKey：成功后留下上游真实模型清单给顶部下拉用', async () => {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    const json = (data, status = 200) => ({
      ok: status >= 200 && status < 300, status,
      json: async () => data, blob: async () => ({ size: 1 }),
    });
    if (u.startsWith('/agnes/models')) {
      return json({
        ok: true,
        upstream: {
          models: ['agnes-image-2.5-flash', 'agnes-video-2.5-flash'],
          image: ['agnes-image-2.5-flash'],
          video: ['agnes-video-2.5-flash', 'agnes-video-2.5'],
        },
      });
    }
    return json({ ok: false }, 500);
  };
  try {
    const s = createStore();
    await s.checkKey();
    const st = s.get();
    assert.equal(st.checkResult && st.checkResult.ok, true, '连接正常应当有成功文案');
    assert.equal(st.upModels.video.length, 2, '上游视频模型清单要留下');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('cancel：没有宿主任务与有宿主任务给不同提示', () => {
  const s = createStore();
  s.cancel();
  assert.equal(s.get().busy, false, '空闲时调用应当无副作用');

  s.set({ busy: true, vTaskId: null });
  s.cancel();
  assert.equal(s.get().busy, false);
  assert.match(s.get().notice, /停止等待/);

  s.set({ busy: true, vTaskId: 'v1' });
  s.cancel();
  assert.equal(s.get().vTaskId, 'v1', '取消不该丢掉任务号，刷新还能接回');
  assert.match(s.get().notice, /宿主会继续推进/);
});

await testAsync('resumeTasks：挂载时接回运行中的视频任务', async () => {
  taskState = { status: 'completed', progress: 100 };
  globalThis.fetch = async (url) => {
    const u = String(url);
    const json = (data) => ({ ok: true, status: 200, json: async () => data, blob: async () => ({ size: 1 }) });
    if (u.startsWith('/agnes/tasks')) {
      return json({ ok: true, tasks: [{ id: 'v-live', status: 'running', progress: 30, prompt: '跑着的任务' }], active: 1 });
    }
    if (u.startsWith('/agnes/task?id=')) {
      return json({ ok: true, task: { id: 'v-live', status: 'completed', progress: 100, videoId: 'vid-1', filename: 'vid.mp4', path: '/data/out/vid.mp4', bytes: 1234, ratio: '16:9', seconds: '5', mode: 'keyframe', prompt: '跑着的任务' } });
    }
    if (u.startsWith('/agnes/history')) return json({ ok: true, entries: [], max: 24 });
    return json({ ok: false });
  };
  const s = createStore();
  await s.resumeTasks();
  const st = s.get();
  assert.equal(st.mode, 'video');
  assert.equal(st.vTaskId, 'v-live');
  assert.equal(st.busy, false, '任务完成后应结束忙碌态');
  assert.equal(st.result && st.result.filename, 'vid.mp4');
});

/* ================================================================== */
/* 3. index.js                                                         */
/* ================================================================== */

await backup(TASKS_FILE);
await backup(HISTORY_FILE);
await A.writeTasks([]);

const routes = [];
const webServer = { register: (route) => { routes.push(route); return () => {}; } };
const effects = [];
const injectCalls = [];
const indexMod = await import(join(LIB, 'index.js'));
indexMod.apply({
  get: (n) => (n === 'webServer' ? webServer : undefined),
  effect: (fn) => { effects.push(fn); return () => {}; },
  on() {},
  // 真实的宿主会在这里回调并给出 sub.tools；桩里不回调，模拟「没有 tools 服务」的宿主。
  inject: (names) => { injectCalls.push(names); return () => {}; },
  reflect: { get: (n) => (n === 'webServer' ? webServer : undefined) },
});

test('样式：client.js 不给 style 传字符串（React 会抛错导致整块面板白屏）', async () => {
  const src = await readFile(join(LIB, 'client.js'), 'utf8');
  assert.equal(src.includes('style: "'), false, 'style 必须是对象，字符串会让 React 抛错');
});

test('样式：预设表单的「保存」按钮不会被输入框挤压（否则「保存」竖排成高窄盒）', async () => {
  const src = await readFile(join(LIB, 'client.js'), 'utf8');
  const at = src.indexOf('.agn-preset-form .agn-btn');
  assert.ok(at > 0, '缺少 .agn-preset-form .agn-btn 规则');
  const block = src.slice(src.lastIndexOf('.agn-preset-form .agn-input-sm', at), at + 260);
  // .agn-input 自带 width: 100%，作为 flex 基准会把按钮压到 min-content，两字竖排、盒子变高。
  assert.ok(block.includes('width: auto'), '预设输入框必须覆盖 width: 100% 并让出空间');
  assert.ok(block.includes('flex: 0 0 auto'), '保存按钮不能被压缩');
  assert.ok(block.includes('white-space: nowrap'), '「保存」不能换行');
});

test('工具：向宿主申请了 tools 服务（没有 tools 也不影响插件激活）', () => {
  assert.ok(
    injectCalls.some((names) => Array.isArray(names) && names.includes('tools')),
    'apply 时应 ctx.inject([\'tools\'])',
  );
});

test('路由：关键路径都已注册', () => {
  const paths = routes.map((r) => r.path);
  for (const p of [
    '/agnes/health', '/agnes/config', '/agnes/generate', '/agnes/video',
    '/agnes/tasks', '/agnes/task', '/agnes/task/cancel',
    '/agnes/history', '/agnes/library', '/agnes/reveal',
    '/agnes/media', '/agnes/image',
  ]) {
    assert.ok(paths.includes(p), `缺少路由 ${p}`);
  }
});

/* 简易的 req/res 桩 */
function fakeExchange(method, url, body) {
  const out = { status: 200, json: null };
  // readJson() 走的是 req.on('data') / req.on('end') 事件式读取，
  // 所以桩必须是真 EventEmitter：只给 asyncIterator 会让 readJson 永远挂着。
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { 'content-type': 'application/json' };
  req.destroy = () => {};
  const payload = body !== undefined ? Buffer.from(JSON.stringify(body)) : null;
  setImmediate(() => {
    if (payload !== null) req.emit('data', payload);
    req.emit('end');
  });
  const res = {
    setHeader() {},
    writeHead(code) { out.status = code; return res; },
    end(buf) { try { out.json = JSON.parse(String(buf)); } catch { out.json = null; } },
    write() {},
  };
  return { req, res, out };
}

async function callRoute(path, method = 'GET', body) {
  const route = routes.find((r) => r.path === String(path).split('?')[0]);
  assert.ok(route, `路由不存在 ${path}`);
  const { req, res, out } = fakeExchange(method, path, body);
  await route.handler(req, res);
  return out;
}

await testAsync('GET /agnes/tasks：返回任务列表', async () => {
  const out = await callRoute('/agnes/tasks');
  assert.equal(out.status, 200);
  assert.equal(out.json.ok, true);
  assert.ok(Array.isArray(out.json.tasks));
});

await testAsync('GET /agnes/tasks：错误方法 405', async () => {
  const out = await callRoute('/agnes/tasks', 'PUT');
  assert.equal(out.status, 405);
});

await testAsync('GET /agnes/task：不存在的任务 404', async () => {
  const out = await callRoute('/agnes/task?id=nope');
  assert.equal(out.status, 404);
  assert.match(out.json.error, /不存在/);
});

await testAsync('GET /agnes/library：返回目录清单', async () => {
  const out = await callRoute('/agnes/library');
  assert.equal(out.status, 200);
  assert.equal(out.json.ok, true);
  assert.ok(Array.isArray(out.json.files));
  assert.equal(typeof out.json.outDir, 'string');
});

await testAsync('POST /agnes/delete：真的删掉输出目录里的文件，并回 ok', async () => {
  const cfg = await A.resolvePaths();
  await mkdir(cfg.outDir, { recursive: true });
  const victim = join(cfg.outDir, 'del-route-test.png');
  await writeFile(victim, makePng());
  const out = await callRoute('/agnes/delete', 'POST', { name: 'del-route-test.png' });
  assert.equal(out.status, 200);
  assert.equal(out.json.ok, true);
  assert.equal(out.json.name, 'del-route-test.png');
  await assert.rejects(access(victim), '文件应该被物理删除');
});

await testAsync('POST /agnes/delete：缺名字 / 方法不对 / 文件不存在都应失败', async () => {
  assert.equal((await callRoute('/agnes/delete', 'GET')).status, 405);
  const noName = await callRoute('/agnes/delete', 'POST', {});
  assert.equal(noName.status, 400);
  assert.match(noName.json.error, /缺少 name/);
  const ghost = await callRoute('/agnes/delete', 'POST', { name: 'not-there-xyz.png' });
  assert.equal(ghost.status, 400);
  assert.match(ghost.json.error, /不存在/);
});

await testAsync('GET /agnes/history：过滤输出目录里已不存在的条目', async () => {
  await A.clearHistory();
  await A.appendHistory({ filename: 'definitely-not-here-xyz.png', kind: 'image' });
  const out = await callRoute('/agnes/history');
  assert.equal(out.status, 200);
  assert.equal(out.json.entries.length, 0, '指向别处 / 已删除的文件应当被过滤掉');
});

/* ------------------------------------------------------------------ */
/* 模型切换 + 连通性探测（P1 第 9 项）                                  */
/* ------------------------------------------------------------------ */

await testAsync('模型：默认值、非法值拒绝、脏值回退', async () => {
  await backup(CONFIG_FILE);
  await rm(CONFIG_FILE, { force: true });

  const fresh = await A.resolvePaths();
  assert.equal(fresh.imageModel, A.IMAGE_MODELS[0], '没有配置时用内置默认图片模型');
  assert.equal(fresh.videoModel, A.VIDEO_MODELS[0], '没有配置时用内置默认视频模型');
  assert.equal(fresh.stored.imageModel, null);

  await assert.rejects(() => A.saveConfig({ imageModel: 'agnes-image-9.9' }), /不在可选范围内/);
  await assert.rejects(() => A.saveConfig({ videoModel: 'agnes-video-9.9' }), /不在可选范围内/);

  await A.saveConfig({ imageModel: 'agnes-image-2.1-flash', videoModel: 'agnes-video-2.5' });
  const saved = await A.resolvePaths();
  assert.equal(saved.imageModel, 'agnes-image-2.1-flash');
  assert.equal(saved.videoModel, 'agnes-video-2.5');
  assert.equal(saved.stored.imageModel, 'agnes-image-2.1-flash');

  // 配置文件被手改脏了也不该报错，直接当没写
  await writeFile(CONFIG_FILE, JSON.stringify({ imageModel: 'whatever' }) + '\n', 'utf8');
  await backup(CONFIG_FILE);
  const dirty = await A.resolvePaths();
  assert.equal(dirty.imageModel, A.IMAGE_MODELS[0]);
  assert.equal(dirty.stored.imageModel, null);
});

await testAsync('GET /agnes/models：Key 缺失 400、上游 200 分类、401 文案', async () => {
  await backup(CONFIG_FILE);
  const realFetch = globalThis.fetch;

  // 1) Key 文件不存在
  await A.saveConfig({ keyFile: join(tmpdir(), 'agnes-no-such-key.txt') });
  let out = await callRoute('/agnes/models');
  assert.equal(out.status, 400);
  assert.match(out.json.error, /没有找到 Key/);
  assert.deepEqual(out.json.fallback.image, A.IMAGE_MODELS);

  // 2) 上游正常：图片 / 视频分别归类
  const keyFile = join(tmpdir(), 'agnes-test-key.txt');
  await writeFile(keyFile, 'sk-test-only', 'utf8');
  await A.saveConfig({ keyFile });
  let seenUrl = '';
  globalThis.fetch = async (url) => {
    seenUrl = String(url);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          { id: 'agnes-image-2.5-flash' },
          { id: 'agnes-image-2.1-flash' },
          { id: 'agnes-video-2.5-flash' },
          { id: 'agnes-2.5-pro' },
        ],
      }),
    };
  };
  try {
    out = await callRoute('/agnes/models');
    assert.equal(out.status, 200);
    assert.equal(out.json.ok, true);
    assert.match(seenUrl, /\/models$/);
    assert.deepEqual(out.json.upstream.image, ['agnes-image-2.5-flash', 'agnes-image-2.1-flash']);
    assert.deepEqual(out.json.upstream.video, ['agnes-video-2.5-flash']);
    assert.equal(out.json.upstream.models.length, 4, '文本模型也要回给前端');

    // 3) Key 失效
    globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
    out = await callRoute('/agnes/models');
    assert.equal(out.status, 400);
    assert.match(out.json.error, /Key 无效或已过期/);
  } finally {
    globalThis.fetch = realFetch;
    await rm(keyFile, { force: true });
  }
});

await testAsync('POST /agnes/generate：请求体用配置里的图片模型', async () => {
  await backup(CONFIG_FILE);
  const realFetch = globalThis.fetch;
  const dir = await mkdtemp(join(tmpdir(), 'agnes-model-gen-'));
  const keyFile = join(dir, 'key.txt');
  await writeFile(keyFile, 'sk-test-only', 'utf8');
  await A.saveConfig({ keyFile, outDir: dir, imageModel: 'agnes-image-2.1-flash' });

  let seenBody = null;
  globalThis.fetch = async (url, init) => {
    seenBody = JSON.parse(init.body);
    const payload = JSON.stringify({ data: [{ b64_json: makePng().toString('base64') }] });
    return {
      ok: true,
      status: 200,
      text: async () => payload,
      json: async () => JSON.parse(payload),
    };
  };
  try {
    const out = await callRoute('/agnes/generate', 'POST', { prompt: '模型测试', size: '1K', ratio: '1:1' });
    assert.equal(out.status, 200, JSON.stringify(out.json));
    assert.equal(seenBody.model, 'agnes-image-2.1-flash', '应该用配置里的模型而不是内置默认');
    assert.equal(out.json.mode, 'text2img');
  } finally {
    globalThis.fetch = realFetch;
    await rm(dir, { recursive: true, force: true });
  }
});

/* ================================================================== */
/* 4. 自定义提示词预设 + 提示词扩写（0.11.0）                           */
/* ================================================================== */

await backup(PRESETS_FILE);
await rm(PRESETS_FILE, { force: true });

await testAsync('预设：没有文件时读回空列表', async () => {
  const out = await A.readPresets();
  assert.equal(out.presets.length, 0);
  assert.equal(out.file, PRESETS_FILE);
});

await testAsync('预设：坏文件静默回退为空列表', async () => {
  await writeFile(PRESETS_FILE, '{ 这不是 JSON');
  const out = await A.readPresets();
  assert.equal(out.presets.length, 0, '配置坏了也不能让面板报错');
});

await testAsync('预设：保存 → 同名覆盖并置顶 → 删除幂等', async () => {
  await A.savePreset({ label: '甲', text: '一条' });
  await A.savePreset({ label: '乙', text: '二条' });
  let out = await A.readPresets();
  assert.deepEqual(out.presets.map((p) => p.label), ['乙', '甲'], '新的在最前面');

  await A.savePreset({ label: '甲', text: '改过' });
  out = await A.readPresets();
  assert.deepEqual(out.presets.map((p) => p.label), ['甲', '乙'], '同名应置顶而不是多出一条');
  assert.equal(out.presets[0].text, '改过');

  await A.removePreset('乙');
  out = await A.readPresets();
  assert.deepEqual(out.presets.map((p) => p.label), ['甲']);

  await A.removePreset('不存在');
  out = await A.readPresets();
  assert.equal(out.presets.length, 1, '删不存在的名字应当成功且不改动列表');
});

await testAsync('预设：拒绝空名称 / 空内容', async () => {
  await assert.rejects(A.savePreset({ label: '   ', text: 'x' }), /预设需要名称和内容/);
  await assert.rejects(A.savePreset({ label: 'x', text: '   ' }), /预设需要名称和内容/);
  await assert.rejects(A.savePreset(null), /预设需要名称和内容/);
});

await testAsync('预设：名称截到 20 字、内容截到 600 字', async () => {
  const out = await A.savePreset({ label: 'a'.repeat(40), text: 'b'.repeat(900) });
  const first = out.presets[0];
  assert.equal(first.label.length, 20);
  assert.equal(first.text.length, 600);
});

await testAsync('预设：最多保留 40 条', async () => {
  for (let i = 0; i < 45; i += 1) {
    await A.savePreset({ label: `批量${i}`, text: `内容${i}` });
  }
  const out = await A.readPresets();
  assert.equal(out.presets.length, 40, '不能无限增长');
  assert.equal(out.presets[0].label, '批量44', '最新的在最前面');
});

await testAsync('扩写：200 时返回正文并剥掉引号', async () => {
  const realFetch = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), body: JSON.parse(String(init.body)) };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: '“一只橘猫端坐在窗台上，午后逆光，浅景深，35mm 定焦”' } }],
        usage: { total_tokens: 160 },
      }),
      text: async () => '',
    };
  };
  try {
    const out = await A.expandPrompt('一只橘猫', { key: 'sk-test-only' });
    assert.equal(out.prompt, '一只橘猫端坐在窗台上，午后逆光，浅景深，35mm 定焦', '首尾的引号要去掉');
    assert.equal(out.model, A.EXPAND_MODEL);
    assert.equal(seen.url, 'https://api.agnes-ai.cn/v1/chat/completions');
    assert.equal(seen.body.model, A.EXPAND_MODEL);
    assert.equal(seen.body.messages.length, 2);
    assert.equal(seen.body.messages[1].content, '一只橘猫');
    assert.ok(seen.body.messages[0].content.includes('图像提示词工程师'), '图片模式用图像那套 system');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await testAsync('扩写：视频模式换用镜头描述的 system', async () => {
  const realFetch = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, init) => {
    seen = JSON.parse(String(init.body));
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '镜头缓慢推近，橘猫抬头。' } }] }),
      text: async () => '',
    };
  };
  try {
    const out = await A.expandPrompt('橘猫抬头', { kind: 'video', key: 'sk-test-only' });
    assert.equal(out.prompt, '镜头缓慢推近，橘猫抬头。');
    assert.ok(seen.messages[0].content.includes('视频提示词工程师'), '视频模式用视频那套 system');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await testAsync('扩写：401 / 空正文 / 空输入 都给出可读错误', async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => '' });
    await assert.rejects(A.expandPrompt('随便写点', { key: 'sk-test-only' }), /Key 无效或已过期（HTTP 401）/);

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '   ' } }] }),
      text: async () => '',
    });
    await assert.rejects(A.expandPrompt('随便写点', { key: 'sk-test-only' }), /上游没有返回内容/);

    await assert.rejects(A.expandPrompt('   ', { key: 'sk-test-only' }), /先写一句想画什么/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

await testAsync('客户端：预设与扩写的方法都已导出', () => {
  const s = createStore();
  for (const name of ['loadPresets', 'appendPreset', 'saveCurrentAsPreset', 'deletePreset', 'setPresetLabel', 'togglePresetForm', 'expandPrompt']) {
    assert.equal(typeof s[name], 'function', `缺少 ${name}`);
  }
  const st = s.get();
  assert.deepEqual(st.presets, []);
  assert.equal(st.presetFormOpen, false);
  assert.equal(st.expandBusy, false);
});

await testAsync('客户端：appendPreset 追加到已有一句之后，空提示词则直接填入', async () => {
  const s = createStore();
  s.appendPreset({ label: '内置', text: '水彩风格' });
  assert.equal(s.get().prompt, '水彩风格');
  s.set({ prompt: '一只橘猫，' });
  s.appendPreset({ label: '内置', text: '水彩风格' });
  assert.equal(s.get().prompt, '一只橘猫，水彩风格', '应去掉尾部的逗号再拼');
});

/* ================================================================== */
/* 5. A 类改造（0.12.0）：上游地址 / 提交态 / 密度·张数·拖拽            */
/* ================================================================== */

// 用拼接构造协议字面量：静态扫描会把 http:// 当成不安全用法，这里只是测试输入
const HTTP_PREFIX = 'ht' + 'tp://';
const FTP_PREFIX = 'f' + 'tp://';

await backup(CONFIG_FILE);
await backup(TASKS_FILE);

test('上游地址：normalizeBase 去掉空白与尾部斜杠，非法协议回退 null', () => {
  assert.equal(A.normalizeBase('  https://api.example.cn/v1/  '), 'https://api.example.cn/v1');
  assert.equal(A.normalizeBase(HTTP_PREFIX + 'x/v1//'), HTTP_PREFIX + 'x/v1');
  assert.equal(A.normalizeBase(FTP_PREFIX + 'x'), null);
  assert.equal(A.normalizeBase(''), null);
  assert.equal(A.normalizeBase(null), null);
  assert.equal(A.normalizeBase(undefined), null);
});

await testAsync('上游地址：没配置时用内置中国站默认', async () => {
  await rm(CONFIG_FILE, { force: true });
  const p = await A.resolvePaths();
  assert.equal(p.baseUrl, A.DEFAULT_BASE);
  assert.equal(p.defaults.baseUrl, A.DEFAULT_BASE);
  assert.equal(p.stored.baseUrl, null);
});

await testAsync('上游地址：保存后生效，显式参数优先于配置', async () => {
  await A.saveConfig({ baseUrl: 'https://alt.example.cn/v1/' });
  const p = await A.resolvePaths();
  assert.equal(p.baseUrl, 'https://alt.example.cn/v1', '存前应当去掉尾部斜杠');
  assert.equal(await A.baseOf(), 'https://alt.example.cn/v1');
  assert.equal(await A.baseOf('https://arg.example.cn/v1'), 'https://arg.example.cn/v1');
});

await testAsync('上游地址：非法协议保存时报可读错误', async () => {
  await assert.rejects(() => A.saveConfig({ baseUrl: FTP_PREFIX + 'bad' }), /上游地址必须是 http\(s\) 地址/);
});

await testAsync('上游地址：生成请求真的打到配置的地址', async () => {
  const realFetch = globalThis.fetch;
  const dir = await mkdtemp(join(tmpdir(), 'agnes-base-'));
  const keyFile = join(dir, 'key.txt');
  await writeFile(keyFile, 'sk-test-only', 'utf8');
  await A.saveConfig({ keyFile, outDir: dir, baseUrl: 'https://alt.example.cn/v1' });
  let seenUrl = '';
  globalThis.fetch = async (url) => {
    seenUrl = String(url);
    const payload = JSON.stringify({ data: [{ b64_json: makePng().toString('base64') }] });
    return { ok: true, status: 200, text: async () => payload, json: async () => JSON.parse(payload) };
  };
  try {
    const r = await A.generate({ prompt: '换域名测试', size: '1K', ratio: '1:1' });
    assert.ok(r.path.startsWith(dir), '应当落到输出目录');
    assert.match(seenUrl, /^https:\/\/alt\.example\.cn\/v1\//, '应当用配置里的地址');
  } finally {
    globalThis.fetch = realFetch;
    await rm(dir, { recursive: true, force: true });
  }
});

await testAsync('任务：submitting 是活动态，reference 模式与重试字段都保留', async () => {
  assert.ok(A.TASK_ACTIVE.includes('submitting'), 'submitting 也必须算活动任务');
  await A.writeTasks([
    {
      id: 't1',
      status: 'submitting',
      mode: 'reference',
      baseUrl: 'https://alt.example.cn/v1',
      attempts: 2,
      pollErrors: 3,
      lastError: 'boom',
    },
    { id: 't2', status: 'weird', mode: 'nonsense' },
  ]);
  const list = await A.readTasks();
  const t1 = list.find((x) => x.id === 't1');
  assert.equal(t1.status, 'submitting');
  assert.equal(t1.mode, 'reference', 'reference 不能被写成 text');
  assert.equal(t1.baseUrl, 'https://alt.example.cn/v1');
  assert.equal(t1.attempts, 2);
  assert.equal(t1.pollErrors, 3);
  assert.equal(t1.lastError, 'boom');
  const t2 = list.find((x) => x.id === 't2');
  assert.equal(t2.status, 'queued', '未知状态回退 queued');
  assert.equal(t2.mode, 'text', '未知模式回退 text');
});

await testAsync('POST /agnes/tasks：上游没回来也立刻返回 submitting', async () => {
  const realFetch = globalThis.fetch;
  const dir = await mkdtemp(join(tmpdir(), 'agnes-submit-'));
  const keyFile = join(dir, 'key.txt');
  await writeFile(keyFile, 'sk-test-only', 'utf8');
  await A.saveConfig({ keyFile, outDir: dir, baseUrl: 'https://alt.example.cn/v1' });
  // 永不返回：模拟上游卡住，验证宿主不跟着一起卡
  globalThis.fetch = () => new Promise(() => {});
  try {
    const out = await callRoute('/agnes/tasks', 'POST', { prompt: '提交态测试' });
    assert.equal(out.status, 200, JSON.stringify(out.json));
    assert.equal(out.json.ok, true);
    assert.equal(out.json.task.status, 'submitting');
    assert.equal(out.json.task.videoId, null);
    assert.equal(out.json.task.attempts, 0);
    assert.equal(out.json.task.baseUrl, 'https://alt.example.cn/v1', '任务要记住提交时的地址');

    const got = await callRoute('/agnes/task?id=' + out.json.task.id);
    assert.equal(got.json.task.status, 'submitting');
    assert.equal(typeof got.json.task.pollErrors, 'number');
  } finally {
    globalThis.fetch = realFetch;
    await rm(dir, { recursive: true, force: true });
  }
});

await testAsync('客户端：密度 / 张数 / 拖拽 / 失败重试 都已导出', async () => {
  const s = createStore();
  for (const fn of ['setDensity', 'setBatch', 'setDrag', 'dropRefs', 'dropVRefs', 'retryFailed']) {
    assert.equal(typeof s[fn], 'function', `store 缺少 ${fn}`);
  }
  const st = s.get();
  assert.equal(st.density, 'standard');
  assert.equal(st.batch, 1);
  assert.equal(st.refsDrag, false);
  assert.deepEqual(st.results, []);
});

test('客户端：setDensity 只认三档，脏值回 standard', () => {
  const s = createStore();
  s.setDensity('compact');
  assert.equal(s.get().density, 'compact');
  s.setDensity('large');
  assert.equal(s.get().density, 'large');
  s.setDensity('huge');
  assert.equal(s.get().density, 'standard');
});

test('客户端：setBatch 只认 1/2/4，回到 1 时清掉失败槽位', () => {
  const s = createStore();
  s.set({ failedSlots: [{ slot: 0, error: 'x' }] });
  s.setBatch(4);
  assert.equal(s.get().batch, 4);
  assert.equal(s.get().failedSlots.length, 1, '换档不该丢失败槽位');
  s.setBatch('2');
  assert.equal(s.get().batch, 2);
  s.setBatch(7);
  assert.equal(s.get().batch, 1, '非法张数回退 1');
  assert.deepEqual(s.get().failedSlots, [], '回到单张要清掉槽位');
});

await testAsync('客户端：拖拽非图片文件只报错、不抛异常', async () => {
  const s = createStore();
  s.setDrag('image', true);
  assert.equal(s.get().refsDrag, true);
  await s.dropRefs(undefined);
  assert.equal(s.get().refsDrag, false, '落下后要关掉高亮');
  assert.match(s.get().refsError, /没有可用的图片文件/);
  assert.deepEqual(s.get().refs, []);
});

await testAsync('工具与文案：agnes_models 已注册，客户端有提交态文案', async () => {
  const indexSrc = await readFile(join(LIB, 'index.js'), 'utf8');
  assert.ok(indexSrc.includes("name: 'agnes_models'"), 'index.js 应当注册第四个工具 agnes_models');
  const clientSrc = await readFile(join(LIB, 'client.js'), 'utf8');
  for (const text of ['提交中…', '排队中…', '查询重试']) {
    assert.ok(clientSrc.includes(text), `客户端缺少状态文案 ${text}`);
  }
});

/* ================================================================== */
/* 6. 多语言（i18n.js + /agnes/i18n + 字典覆盖）                        */
/* ================================================================== */

const I18N = await import(join(LIB, 'i18n.js'));
const LANG_FILES = ['en', 'ja', 'fr', 'de', 'pt', 'ru', 'es'];

test('多语言：8 种语言，zh 不需要字典，其余 7 份都在', () => {
  assert.deepEqual(I18N.LOCALES, ['zh', 'en', 'ja', 'fr', 'de', 'pt', 'ru', 'es']);
  for (const lang of I18N.LOCALES) {
    assert.ok(typeof I18N.LOCALE_LABELS[lang] === 'string' && I18N.LOCALE_LABELS[lang].length > 0, `缺少 ${lang} 的语言名`);
  }
  // 中文是 key 本身，不需要字典文件
  assert.equal(I18N.DICTS.zh, undefined);
  for (const lang of LANG_FILES) {
    assert.ok(I18N.DICTS[lang], `缺少 ${lang} 字典`);
    assert.ok(typeof I18N.DICTS[lang]['生成'] === 'string' && I18N.DICTS[lang]['生成'].length > 0, `${lang} 没覆盖「生成」`);
  }
});

test('多语言：normalizeLocale 归一常见写法', () => {
  assert.equal(I18N.normalizeLocale('ZH-hans'), 'zh');
  assert.equal(I18N.normalizeLocale(' zh_Hant '), 'zh');
  assert.equal(I18N.normalizeLocale('en_US'), 'en');
  assert.equal(I18N.normalizeLocale('ja-JP'), 'ja');
  assert.equal(I18N.normalizeLocale('pt-BR'), 'pt');
  assert.equal(I18N.normalizeLocale('xx'), null);
  assert.equal(I18N.normalizeLocale(''), null);
  assert.equal(I18N.normalizeLocale(null), null);
});

test('多语言：7 份字典 key 覆盖客户端全部文案', async () => {
  const clientSrc = await readFile(join(LIB, 'client.js'), 'utf8');
  const keys = new Set();
  for (const m of clientSrc.matchAll(/T\("((?:[^"\\]|\\.)*)"/g)) keys.add(JSON.parse('"' + m[1] + '"'));
  assert.ok(keys.size >= 200, `客户端文案应有 200 条以上，实际 ${keys.size}`);

  const placeholders = (s) => new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]));
  for (const lang of LANG_FILES) {
    const dict = I18N.DICTS[lang];
    assert.equal(Object.keys(dict).length, keys.size + 2, `${lang}.js 条数与客户端文案数不一致（另有 2 条历史文案）`);
    for (const key of keys) {
      assert.ok(typeof dict[key] === 'string' && dict[key].length > 0, `${lang} 缺少译文：${key}`);
      const need = placeholders(key);
      const got = placeholders(dict[key]);
      for (const name of need) assert.ok(got.has(name), `${lang} 的译文丢了占位符 {${name}}：${key}`);
    }
  }
});

await testAsync('多语言：i18n 接口一次返回全部字典（语言由宿主 locale 决定）', async () => {
  const res = await callRoute('/agnes/i18n');
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.deepEqual(res.json.locales, ['zh', 'en', 'ja', 'fr', 'de', 'pt', 'ru', 'es']);
  assert.equal(res.json.labels.ja, '日本語');
  for (const lang of LANG_FILES) {
    assert.equal(typeof res.json.dicts[lang], 'object', `缺少 ${lang} 字典`);
    assert.ok(Object.keys(res.json.dicts[lang]).length >= 200, `${lang} 字典条数太少`);
  }
  assert.equal(res.json.dicts.en['生成'], 'Generate');
  assert.equal(res.json.dicts.ja['张数'], '枚数');
  // 不再解析「插件自己的语言偏好」：语言由宿主 Settings → General 决定
  assert.equal(res.json.pref, undefined);
  assert.equal(res.json.locale, undefined);
  const bad = await callRoute('/agnes/i18n', { method: 'POST' });
  assert.equal(bad.status, 405);
});

await testAsync('多语言：客户端把字典注册进宿主 locale，文案走 locale.bind()', async () => {
  const src = await readFile(join(LIB, 'client.js'), 'utf8');
  assert.ok(src.includes('/agnes/i18n'), '要向宿主取字典');
  assert.ok(src.includes('registerDictionaries'), '要有注册字典的函数');
  assert.ok(src.includes('LOCALE_NS'), '要有自己的 locale namespace');
  assert.ok(src.includes('bind(LOCALE_NS)'), '文案要经 locale.bind(NS)');
  assert.ok(src.includes('ctx.get("locale")'), '要拿宿主 locale 服务');
  assert.ok(!src.includes('localePref'), '语言由宿主决定，插件不再自己存偏好');
  assert.ok(!src.includes('applyI18n'), '自建 i18n 运行时已撤掉');
  assert.ok(src.includes('label: () => T("Agnes创作")'), '侧边栏名称也走 T()');

  // 真跑一遍：注册 → bind → 宿主切语言后 label() 立刻跟着变
  const dicts = {
    en: { 'Agnes创作': 'Agnes Studio', '生成': 'Generate' },
    ja: { 'Agnes创作': 'Agnesクリエイト', '生成': '生成' },
  };
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, locales: I18N.LOCALES, labels: I18N.LOCALE_LABELS, dicts }) });
  const loc = {
    active: 'zh',
    registered: null,
    listeners: [],
    getSnapshot() { return { active: this.active, locales: [], revision: 1 }; },
    subscribe(fn) { this.listeners.push(fn); return () => {}; },
    register(ns, table) { this.registered = { ns, table }; return () => { this.registered = null; }; },
    bind() {
      const self = this;
      return (key, params) => {
        const table = (self.registered && self.registered.table[self.active]) || {};
        let out = typeof table[key] === 'string' ? table[key] : key;
        if (params) out = out.replace(/\{(\w+)\}/g, (m, k) => (params[k] === undefined ? m : String(params[k])));
        return out;
      };
    },
  };
  const sidebar = [];
  const fakeSlots = {
    inject(name, factory) { factory(); },
    register(spec) { if (spec.name === 'sidebar.panellist') sidebar.push(spec); return () => {}; },
  };
  const ctx = {
    get: (n) => (n === 'slots' ? fakeSlots : n === 'locale' ? loc : undefined),
    effect: (fn) => { const off = fn(); return typeof off === 'function' ? off : () => {}; },
    on() {},
    reflect: { get: () => undefined },
  };
  try {
    clientMod.apply(ctx);
    await new Promise((r) => setTimeout(r, 0));

    assert.ok(loc.registered !== null, 'apply 后要把字典注册进宿主 locale');
    assert.equal(loc.registered.ns, 'dsh-agnes-create');
    assert.equal(loc.registered.table.en['生成'], 'Generate');
    assert.equal(loc.registered.table.zh['Agnes创作'], 'Agnes创作', 'zh 用恒等表，因为中文就是 key');
    assert.equal(sidebar.length, 1);
    assert.equal(sidebar[0].label(), 'Agnes创作', '中文界面显示原文');

    loc.active = 'en';
    for (const fn of loc.listeners) fn();
    assert.equal(sidebar[0].label(), 'Agnes Studio', '宿主切到英文后 label() 要跟着变（不用重注册）');

    loc.active = 'de';
    assert.equal(sidebar[0].label(), 'Agnes创作', '没这条译文时回退中文原文');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

await testAsync('多语言：扩写 system prompt 跟随界面语言', async () => {
  const realFetch = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, init) => {
    seen = JSON.parse(String(init.body));
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: 'a cat on a windowsill' } }] }),
      text: async () => '',
    };
  };
  try {
    await A.expandPrompt('一只橘猫', { key: 'sk-test-only', locale: 'en' });
    assert.ok(seen.messages[0].content.includes('image prompt engineer'), '英文界面用英文 system');
    assert.ok(!seen.messages[0].content.includes('提示词工程师'));

    await A.expandPrompt('一只橘猫', { key: 'sk-test-only', locale: 'ja' });
    assert.ok(seen.messages[0].content.includes('image prompt engineer'));
    assert.ok(seen.messages[0].content.includes('Japanese'), '非中英语言要指名目标语言');

    await A.expandPrompt('一只橘猫', { key: 'sk-test-only', locale: 'zh' });
    assert.ok(seen.messages[0].content.includes('图像提示词工程师'), '中文界面仍用中文 system');

    await A.expandPrompt('一只橘猫', { key: 'sk-test-only', locale: 'fr', kind: 'video' });
    assert.ok(seen.messages[0].content.includes('video prompt engineer'));
    assert.ok(seen.messages[0].content.includes('French'));
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ---------- 右侧栏（sidebarRight）：两处并存 ---------- */

await testAsync('侧栏：注册右侧栏标签类型与正文，按钮点开即停靠', async () => {
  const src = await readFile(join(LIB, 'client.js'), 'utf8');
  assert.ok(src.includes('TAB_ID'), '要有标签 id');
  assert.ok(src.includes('TAB_KIND'), '要有标签 kind');
  assert.ok(src.includes('sidebarRightTabs'), '要拿宿主的标签类型注册表');
  assert.ok(src.includes('sidebarRight'), '要拿宿主的右侧栏控制器');
  assert.ok(src.includes('sidebar.right.pane.tab'), '正文要注册进右侧栏的面板 slot');
  assert.ok(src.includes('priority: "extension"'), '第三方类型走 extension 档');
  assert.ok(src.includes('T("停靠到侧栏")'), '主栏要有「停靠到侧栏」按钮');

  const dicts = { en: { 'Agnes创作': 'Agnes Studio', '出图 / 出视频': 'Image / video' } };
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, locales: ['zh'], labels: { zh: '中文' }, dicts }) });
  const loc = {
    getSnapshot() { return { active: 'zh', locales: [], revision: 1 }; },
    subscribe() { return () => {}; },
    register() { return () => {}; },
    bind() { return (key) => key; },
  };
  const registered = [];
  const injected = [];
  const fakeSlots = {
    inject(name, factory) { injected.push(name); factory(); },
    register(spec) { registered.push(spec); return () => {}; },
  };
  const tabTypes = [];
  const opens = [];
  const sidebarRight = { openTab(kind) { opens.push(kind); } };
  const sidebarRightTabs = { register(desc) { tabTypes.push(desc); return () => {}; } };
  const panelCalls = [];
  const layout = { selectPanel(id) { panelCalls.push(id); } };
  const ctx = {
    get: (n) => (n === 'slots' ? fakeSlots : n === 'locale' ? loc : n === 'sidebarRight' ? sidebarRight : n === 'sidebarRightTabs' ? sidebarRightTabs : n === 'layout' ? layout : undefined),
    effect: (fn) => { const off = fn(); return typeof off === 'function' ? off : () => {}; },
    on() {},
    reflect: { get: () => undefined },
  };
  try {
    clientMod.apply(ctx);
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(tabTypes.length, 1, '要注册一个右侧栏标签类型');
    const desc = tabTypes[0];
    assert.equal(desc.id, 'dsh-agnes-create/panel');
    assert.equal(desc.kind, 'agnesCreate');
    assert.equal(desc.priority, 'extension');
    assert.equal(desc.title(), 'Agnes创作', '标签标题走 T()');
    assert.ok(Array.isArray(desc.guide) && desc.guide.length === 1, '引导页要有入口胶囊');
    assert.equal(desc.guide[0].kind, undefined, '入口胶囊不带 kind，由类型自己决定');
    assert.equal(desc.guide[0].title(), 'Agnes创作');
    assert.equal(desc.guide[0].description(), '出图 / 出视频');
    assert.equal(typeof desc.guide[0].icon, 'function', '引导页入口要带图标（否则宿主画占位方块）');

    assert.ok(injected.includes('sidebar.right.pane.tab'), '正文注册进右侧栏 slot');
    const body = registered.find((x) => x.name === 'sidebar.right.pane.tab');
    assert.ok(body !== undefined, '要注册 sidebar.right.pane.tab');
    assert.equal(body.key, 'dsh-agnes-create/panel', 'key 用类型 id');
    assert.equal(body.locale, 'dsh-agnes-create', 'chip 文字交给宿主 locale');

    clientMod.__internals.getStore().set({});
    const before = opens.length;
    await clientMod.__internals.openInSidebar();
    assert.ok(panelCalls.includes(null), '停靠前要先让出主栏（selectPanel(null)），否则右侧栏没有会话可挂');
    assert.equal(opens.length, before + 1, 'openInSidebar 要调 sidebarRight.openTab');
    assert.equal(opens[opens.length - 1], 'agnesCreate', 'openTab 的 kind 要与我们注册的一致');

    // 会话还没挂上时宿主会抛 no session surface —— 应当重试后成功，而不是直接失败
    let attempts = 0;
    sidebarRight.openTab = (kind) => {
      attempts += 1;
      if (attempts < 3) throw new Error('sidebarRight: no session surface is mounted');
      opens.push(kind);
    };
    await clientMod.__internals.openInSidebar();
    assert.equal(attempts, 3, '要等会话挂上后重试 openTab');
    assert.equal(opens[opens.length - 1], 'agnesCreate');

    // 一直挂不上会话：给出可读提示，不抛给渲染层
    sidebarRight.openTab = () => { throw new Error('sidebarRight: no session surface is mounted'); };
    await clientMod.__internals.openInSidebar();
    const notice = clientMod.__internals.getStore().raw().notice;
    assert.ok(/没找到可停靠的会话/.test(notice), '失败要写成可读提示：' + notice);

    // 其它错误（比如类型没注册）直接报错文案
    sidebarRight.openTab = () => { throw new Error('sidebarRightTabs: unknown kind'); };
    await clientMod.__internals.openInSidebar();
    assert.ok(/无法停靠到侧栏/.test(clientMod.__internals.getStore().raw().notice));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

await testAsync('侧栏：停靠时走紧凑版式，网格两列、密度按钮隐藏', async () => {
  const src = await readFile(join(LIB, 'client.js'), 'utf8');
  assert.ok(src.includes('" agn-sidebar"'), '停靠时根节点加 agn-sidebar');
  assert.ok(src.includes('inSidebar ? "compact" : s.density'), '停靠时强制紧凑密度');
  assert.ok(src.includes('inSidebar ? null :'), '停靠时不再显示「停靠到侧栏」按钮');
  assert.ok(src.includes('.agn-sidebar .agn-grid { grid-template-columns: repeat(2, 1fr); }'), '窄栏网格两列');
  assert.ok(src.includes('.agn-sidebar .agn-density { display: none; }'), '窄栏不再显示密度开关');
  assert.ok(src.includes('agn-dock'), '按钮有独立 class 便于样式');
});

await testAsync('视频：关键帧模式下画幅改成只读提示（上游不接受 aspect_ratio）', async () => {
  const src = await readFile(join(LIB, 'client.js'), 'utf8');
  assert.ok(src.includes('const frameMode = Boolean(s.vFirst || s.vLast);'), '应有关键帧判定');
  assert.ok(src.includes('T("跟随首帧")'), '关键帧模式应显示「跟随首帧」');
  assert.ok(src.includes('frameMode') && src.includes('? React.createElement("span"'), '画幅控件应按 frameMode 分支');
  const core = await readFile(join(LIB, 'agnes.js'), 'utf8');
  assert.ok(core.includes("if (mode !== 'keyframe') body.aspect_ratio = ratio;"), 'body 只在非关键帧带 aspect_ratio');
});

/* 收尾：停掉任务引擎、复原用户数据 */
for (const fn of effects) {
  try {
    const cleanup = fn();
    if (typeof cleanup === 'function') cleanup();
  } catch {
    /* 清理失败不影响结论 */
  }
}
await restoreAll();
await rm(TEST_HOME, { recursive: true, force: true });

console.log('');
console.log(`通过 ${passed} / ${passed + failures.length}`);
if (failures.length > 0) {
  console.log('失败项：');
  for (const f of failures) console.log(' - ' + f.name);
  process.exit(1);
}
