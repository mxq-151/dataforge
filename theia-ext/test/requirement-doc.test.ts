/**
 * 需求文档判定与标题解析单测。
 *
 * 覆盖文件浏览器右键「需求提案」真正依赖的三件事：
 * 1. 哪些文件算需求文档（requirement-docs/{域}/{域}_开发需求.md）；
 * 2. 提交时标题默认值怎么来（正文一级标题 → 文件名兜底，跳过 frontmatter）；
 * 3. 标题校验与状态文案，避免把后端必填字段提交成空串。
 */
import assert from 'node:assert';
import { describe, test } from 'node:test';
import {
  MAX_REQUIREMENT_TITLE_LENGTH,
  baseNameOf,
  fallbackRequirementTitle,
  isRequirementDocPath,
  parseRequirementTitle,
  requirementStatusLabel,
  requirementTitleError
} from '../src/browser/dataforge/requirement/requirement-doc';

const DOC = '/Users/tester/.dataforge/localhost_8082/warehouse/test_project/requirement-docs/客户域/客户域_开发需求.md';

describe('需求文档判定', () => {
  test('只认 {域}_开发需求.md', () => {
    assert.equal(isRequirementDocPath(DOC), true);
    assert.equal(isRequirementDocPath('/proj/requirement-docs/销售/销售_开发需求.MD'), true);
    assert.equal(isRequirementDocPath('C:\\proj\\requirement-docs\\销售\\销售_开发需求.md'), true);
    assert.equal(isRequirementDocPath('/proj/requirement-docs/销售/销售_开发需求.markdown'), false);
    assert.equal(isRequirementDocPath('/proj/requirement-docs/销售/销售需求.md'), false);
    assert.equal(isRequirementDocPath('/proj/requirement-docs/销售/销售_开发需求.md.bak'), false);
    assert.equal(isRequirementDocPath('/proj/销售_开发需求.md/readme.md'), false);
    assert.equal(isRequirementDocPath(''), false);
  });

  test('文件名兜底标题去掉后缀并补「开发需求」', () => {
    assert.equal(fallbackRequirementTitle(DOC), '客户域 开发需求');
    assert.equal(fallbackRequirementTitle('/proj/requirement-docs/销售_开发需求.MD'), '销售 开发需求');
    assert.equal(fallbackRequirementTitle('/proj/notes.md'), 'notes');
    assert.equal(baseNameOf('/proj/requirement-docs/客户域/客户域_开发需求.md?x=1'), '客户域_开发需求.md');
  });
});

describe('标题解析：正文一级标题优先', () => {
  test('首行 H1 即标题（req-doc 实际产出的形态）', () => {
    const markdown = ['# 客户域 开发需求', '', '> 生成方式：…', '', '## 1. 需求背景'].join('\n');
    assert.equal(parseRequirementTitle(markdown, DOC), '客户域 开发需求');
  });

  test('跳过 YAML frontmatter 后再取 H1', () => {
    const markdown = ['---', 'title: 内部草稿', '---', '', '# 销售渠道 开发需求', '', '正文'].join('\r\n');
    assert.equal(parseRequirementTitle(markdown, DOC), '销售渠道 开发需求');
  });

  test('去掉 H1 的收尾井号', () => {
    assert.equal(parseRequirementTitle('# 支付对账月报需求 ###\n', DOC), '支付对账月报需求');
  });

  test('没有一级标题时退回文件名', () => {
    const markdown = ['## 1. 需求背景', '', '正文'].join('\n');
    assert.equal(parseRequirementTitle(markdown, DOC), '客户域 开发需求');
    assert.equal(parseRequirementTitle('', DOC), '客户域 开发需求');
  });

  test('正文深处的一级标题不当需求标题（只看首行）', () => {
    const markdown = ['> 说明：本文件由需求编写生成', '', '# 附录'].join('\n');
    assert.equal(parseRequirementTitle(markdown, DOC), '客户域 开发需求');
  });

  test('超长标题按上限截断', () => {
    const long = '需'.repeat(MAX_REQUIREMENT_TITLE_LENGTH + 20);
    const title = parseRequirementTitle(`# ${long}`, DOC);
    assert.equal(title.length, MAX_REQUIREMENT_TITLE_LENGTH);
  });
});

describe('标题校验与状态文案', () => {
  test('标题必填且有长度上限', () => {
    assert.equal(requirementTitleError('   '), '需求标题不能为空');
    assert.equal(requirementTitleError('需'.repeat(MAX_REQUIREMENT_TITLE_LENGTH + 1)) !== undefined, true);
    assert.equal(requirementTitleError('客户域 开发需求'), undefined);
    assert.equal(requirementTitleError(` ${'需'.repeat(MAX_REQUIREMENT_TITLE_LENGTH)} `), undefined);
  });

  test('状态文案覆盖全部流程状态，未知状态原样展示', () => {
    assert.equal(requirementStatusLabel('generating'), '生成中');
    assert.equal(requirementStatusLabel('generated'), '已生成待签核提案');
    assert.equal(requirementStatusLabel('applied'), '已生效');
    assert.equal(requirementStatusLabel('failed'), '生成失败');
    assert.equal(requirementStatusLabel('closed'), '已关闭');
    assert.equal(requirementStatusLabel('archived'), 'archived');
    assert.equal(requirementStatusLabel(undefined), '未知状态');
  });
});
