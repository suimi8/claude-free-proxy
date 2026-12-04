// @ts-check
/**
 * tests/test_skills.mjs —— Skills 库行为测试
 *
 * 覆盖：正常索引（含中文描述）、缺 frontmatter / 缺 name 回退目录名、
 *       目录不存在不抛异常、index 与 description 截断、read 命中/未命中/大小写不敏感。
 * 全部用例在 os.tmpdir() 下的临时树里跑，结束后统一清理。
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createSkillLibrary } from '../src/skills.mjs';

/** 所有用例共用一个临时根目录，结束后删除 */
const BASE = await fs.mkdtemp(path.join(os.tmpdir(), 'skills-lib-'));
after(() => fs.rm(BASE, { recursive: true, force: true, maxRetries: 3 }));

let seq = 0;

/** 为单个用例创建独立的技能根目录，避免用例间互相污染 */
async function makeRoot(label = 'root') {
  seq += 1;
  const root = path.join(BASE, `${label}-${seq}`);
  await fs.mkdir(root, { recursive: true });
  return root;
}

/** 写入 <root>/<dir>/SKILL.md，返回文件绝对路径 */
async function writeSkill(root, dir, content) {
  const skillDir = path.join(root, dir);
  await fs.mkdir(skillDir, { recursive: true });
  const file = path.join(skillDir, 'SKILL.md');
  await fs.writeFile(file, content, 'utf8');
  return file;
}

/** 组装带 YAML frontmatter 的 SKILL.md 文本（字段为 undefined 时省略该行） */
function skillDoc({ name, description } = {}, body = '# 标题\n正文内容\n') {
  const lines = ['---'];
  if (name !== undefined) lines.push(`name: ${name}`);
  if (description !== undefined) lines.push(`description: ${description}`);
  lines.push('---', '');
  return lines.join('\n') + body;
}

test('index(): 正常索引包含中文 description，每行 "name — description" 且按 name 排序', async () => {
  const root = await makeRoot('normal');
  await writeSkill(root, 'pdf-tools', skillDoc(
    { name: 'pdf-tools', description: '处理 PDF 文档：拆分、合并、加水印' },
    '# PDF 工具\n',
  ));
  await writeSkill(root, 'summarize', skillDoc(
    { name: 'summarize', description: '把长文压缩成要点列表' },
    '# 摘要\n',
  ));

  const lib = createSkillLibrary({ dirs: [root] });

  assert.deepEqual(await lib.names(), ['pdf-tools', 'summarize']);

  // names() 每次返回新数组，调用方修改不应污染内部状态
  const mutable = await lib.names();
  mutable.push('ghost');
  assert.deepEqual(await lib.names(), ['pdf-tools', 'summarize']);

  const text = await lib.index();
  assert.deepEqual(text.split('\n'), [
    '- pdf-tools — 处理 PDF 文档：拆分、合并、加水印',
    '- summarize — 把长文压缩成要点列表',
  ]);
  assert.ok(!text.includes('…'), `短索引不应出现省略号：${text}`);
});

test('扫描容错：缺 frontmatter 或 frontmatter 缺 name 时回退到目录名', async () => {
  const root = await makeRoot('fallback');
  // 1) 完全没有 frontmatter
  await writeSkill(root, 'plain-skill', '# 纯 Markdown 技能\n没有头部信息。\n');
  // 2) frontmatter 存在但缺 name，只有 description
  await writeSkill(root, 'desc-only', '---\ndescription: 只有描述没有名字\n---\n正文\n');
  // 3) 有 name 时以 name 为准
  await writeSkill(root, 'dir-name', skillDoc({ name: 'real-name', description: '以 name 字段为准' }));
  // 4) 目录里没有 SKILL.md，不算技能
  await fs.mkdir(path.join(root, 'not-a-skill'), { recursive: true });
  await fs.writeFile(path.join(root, 'not-a-skill', 'README.md'), 'ignore me', 'utf8');

  const lib = createSkillLibrary({ dirs: [root] });
  assert.deepEqual(await lib.names(), ['desc-only', 'plain-skill', 'real-name']);
  assert.deepEqual((await lib.index()).split('\n'), [
    '- desc-only — 只有描述没有名字',
    '- plain-skill',
    '- real-name — 以 name 字段为准',
  ]);
});

test('frontmatter 解析：支持引号、多行折叠、块标量、注释与 BOM/CRLF', async () => {
  const root = await makeRoot('yaml');
  await writeSkill(root, 'quoted', '---\nname: "quoted-name"\ndescription: "带引号的: 描述"\n---\n正文\n');
  await writeSkill(
    root,
    'multiline',
    '---\nname: multiline\n# 这是注释\ndescription: >\n  第一行描述\n  第二行描述\n---\n正文\n',
  );
  await writeSkill(
    root,
    'bom',
    '\uFEFF---\r\nname: crlf-skill\r\ndescription: 使用 CRLF 换行\r\n---\r\n正文\r\n',
  );

  const lib = createSkillLibrary({ dirs: [root] });
  assert.deepEqual(await lib.names(), ['crlf-skill', 'multiline', 'quoted-name']);

  const text = await lib.index();
  const lines = text.split('\n');
  assert.ok(lines.includes('- quoted-name — 带引号的: 描述'), text);
  assert.ok(lines.includes('- multiline — 第一行描述 第二行描述'), text);
  assert.ok(lines.includes('- crlf-skill — 使用 CRLF 换行'), text);
});

test('目录不存在或不可读时不抛异常，直接跳过', async () => {
  const missing = path.join(BASE, 'no-such-dir', 'skills');
  const root = await makeRoot('mixed');
  await writeSkill(root, 'kept', skillDoc({ name: 'kept', description: '仍应被扫描到' }));
  // 拿一个真实文件路径当“目录”传入（触发 ENOTDIR），验证同样只跳过
  const fileAsDir = path.join(root, 'plain-file.txt');
  await fs.writeFile(fileAsDir, 'not a directory', 'utf8');

  const lib = createSkillLibrary({ dirs: [missing, root, path.join(BASE, 'also-missing')] });
  await assert.doesNotReject(() => lib.names(), '不存在的目录不应让 names() 抛错');
  assert.deepEqual(await lib.names(), ['kept']);

  await assert.doesNotReject(() => lib.index(), '不存在的目录不应让 index() 抛错');
  assert.equal(await lib.index(), '- kept — 仍应被扫描到');

  await assert.doesNotReject(() => lib.read('kept'), '不存在的目录不应让 read() 抛错');
  assert.ok((await lib.read('kept')).includes('name: kept'));

  // 根目录列表里混入“文件路径”（ENOTDIR）同样只跳过
  const fileRoot = createSkillLibrary({ dirs: [fileAsDir] });
  await assert.doesNotReject(() => fileRoot.names());
  assert.deepEqual(await fileRoot.names(), []);

  // 空配置：三个方法都要安静地返回空结果
  const empty = createSkillLibrary({ dirs: [] });
  assert.deepEqual(await empty.names(), []);
  assert.equal(await empty.index(), '');
  assert.equal(await empty.read('anything'), null);
});

test('扫描多个根目录：按 name 排序，同名不同目录保留第一个', async () => {
  const first = await makeRoot('first');
  const second = await makeRoot('second');
  await writeSkill(first, 'shared', skillDoc({ name: 'shared', description: '第一个根目录的版本' }));
  await writeSkill(second, 'shared', skillDoc({ name: 'shared', description: '第二个根目录的版本' }));
  await writeSkill(second, 'beta', skillDoc({ name: 'beta', description: '来自第二个根目录' }));

  const lib = createSkillLibrary({ dirs: [first, second] });
  assert.deepEqual(await lib.names(), ['beta', 'shared']);
  assert.deepEqual((await lib.index()).split('\n'), [
    '- beta — 来自第二个根目录',
    '- shared — 第一个根目录的版本',
  ]);
  // read() 也应解析到保留下来的那一份
  assert.ok((await lib.read('shared')).includes('第一个根目录的版本'));
});

test('index(): 单条 description 超过 160 字符时截断并补省略号', async () => {
  const root = await makeRoot('truncate-desc');
  const longDescription = '长描述'.repeat(100); // 300 字符
  await writeSkill(root, 'verbose', skillDoc({ name: 'verbose', description: longDescription }));
  await writeSkill(root, 'short', skillDoc({ name: 'short', description: '短描述' }));

  const text = await createSkillLibrary({ dirs: [root] }).index();
  const lines = text.split('\n');
  // 结果按 name 排序，'short' 在 'verbose' 之前，因此按行首前缀定位
  const verboseLine = lines.find(line => line.startsWith('- verbose — '));
  const shortLine = lines.find(line => line.startsWith('- short — '));
  assert.ok(verboseLine && shortLine, `索引行缺失：${text}`);

  const shown = verboseLine.slice('- verbose — '.length);
  assert.equal(shown.length, 160, '单条描述应截到 160 字符以内');
  assert.equal(shown, `${longDescription.slice(0, 159)}…`);
  assert.ok(shown.endsWith('…'));
  assert.equal(shortLine, '- short — 短描述');
});

test('index(): 总长度超过 maxIndexChars 时截断并追加省略号', async () => {
  const root = await makeRoot('truncate-index');
  const description = '这是一段用来撑大索引的描述文本'.repeat(2); // 32 字符
  for (let i = 1; i <= 5; i += 1) {
    const name = `skill-${i}`;
    await writeSkill(root, name, skillDoc({ name, description }));
  }

  const full = await createSkillLibrary({ dirs: [root] }).index();
  const limited = await createSkillLibrary({ dirs: [root], maxIndexChars: 120 }).index();

  assert.ok(full.length > 120, `原始索引应超过 120 字符，实际 ${full.length}`);
  assert.ok(limited.length <= 120, `截断后长度不应超过上限，实际 ${limited.length}`);
  assert.ok(limited.endsWith('…'), '截断后应追加省略号');
  assert.equal(limited, `${full.slice(0, 119)}…`);
  assert.ok(full.startsWith(limited.slice(0, -1)), '截断结果应保留原索引前缀');

  // 上限足够大时不应有任何截断
  const roomy = await createSkillLibrary({ dirs: [root], maxIndexChars: 4000 }).index();
  assert.equal(roomy, full);
});

test('read(): 命中返回 SKILL.md 全文，未命中返回 null（含大小写不敏感命中）', async () => {
  const root = await makeRoot('read');
  const file = await writeSkill(root, 'alpha', skillDoc(
    { name: 'Alpha', description: '大小写测试' },
    '# Alpha 正文\n关键步骤：先读再写。\n',
  ));
  const lib = createSkillLibrary({ dirs: [root] });
  const full = await fs.readFile(file, 'utf8');

  const exact = await lib.read('Alpha');
  assert.equal(exact, full, '命中时应返回 SKILL.md 全文');
  assert.ok(exact.includes('---'), '返回值是全文，包含 frontmatter');
  assert.ok(exact.includes('name: Alpha'));
  assert.ok(exact.includes('关键步骤：先读再写。'));

  // 大小写不敏感命中
  assert.equal(await lib.read('alpha'), full);
  assert.equal(await lib.read('ALPHA'), full);
  assert.equal(await lib.read('  alpha  '), full, '首尾空白应被忽略');

  // 未命中
  assert.equal(await lib.read('beta'), null);
  assert.equal(await lib.read('Alpha2'), null, '不做前缀匹配');
  assert.equal(await lib.read(''), null);
  assert.equal(await lib.read('   '), null);
  assert.equal(await lib.read('任意中文'), null);
});

test('read(): 超过 maxFileChars 时按字符截断', async () => {
  const root = await makeRoot('read-truncate');
  const body = '正文'.repeat(2000); // 4000 字符
  const file = await writeSkill(root, 'big', skillDoc({ name: 'big', description: '大文件' }, body));
  const lib = createSkillLibrary({ dirs: [root], maxFileChars: 500 });

  const text = await lib.read('big');
  const complete = await fs.readFile(file, 'utf8');
  assert.equal(typeof text, 'string');
  assert.equal(text.length, 500, '返回值长度应等于 maxFileChars');
  assert.equal(text, complete.slice(0, 500));
  assert.ok(complete.length > 500);
});

test('扫描结果缓存 30 秒：新建技能目录不会立刻出现在结果里', async () => {
  const root = await makeRoot('cache');
  await writeSkill(root, 'one', skillDoc({ name: 'one', description: '缓存前' }));

  const lib = createSkillLibrary({ dirs: [root] });
  assert.deepEqual(await lib.names(), ['one']);

  await writeSkill(root, 'two', skillDoc({ name: 'two', description: '缓存后新增' }));

  assert.deepEqual(await lib.names(), ['one'], '30 秒内应复用缓存');
  assert.ok(!(await lib.index()).includes('- two'), '缓存期内索引不应变化');
  assert.equal(await lib.read('two'), null, '缓存期内新技能读不到');
});
