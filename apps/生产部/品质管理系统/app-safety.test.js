'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const appSource = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const aiOcrSource = fs.readFileSync(path.join(__dirname, 'ai-ocr.js'), 'utf8');
const reportSource = fs.readFileSync(path.join(__dirname, 'report_export.js'), 'utf8');
const indexSource = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const mobileCss = fs.readFileSync(path.join(__dirname, 'mobile.css'), 'utf8');

function loadFunction(source, name, context = {}) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} should exist`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  for (let index = bodyStart; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') depth -= 1;
    if (depth === 0) return vm.runInNewContext(`(${source.slice(start, index + 1)})`, context);
  }
  throw new Error(`Could not parse ${name}`);
}

function loadConstArray(source, name) {
  const start = source.indexOf(`const ${name} = [`);
  assert.notEqual(start, -1, `${name} should exist`);
  const bodyStart = source.indexOf('[', start);
  let depth = 0;
  for (let index = bodyStart; index < source.length; index += 1) {
    if (source[index] === '[') depth += 1;
    if (source[index] === ']') depth -= 1;
    if (depth === 0) return vm.runInNewContext(source.slice(bodyStart, index + 1));
  }
  throw new Error(`Could not parse ${name}`);
}

test('record snapshot comparison detects data that refresh would overwrite', () => {
  const snapshotsDiffer = loadFunction(appSource, '_recordsSnapshotsDiffer');
  assert.equal(snapshotsDiffer([{ id: 1, value: 'same' }], [{ id: 1, value: 'same' }]), false);
  assert.equal(snapshotsDiffer([{ id: 1, value: 'local' }], [{ id: 1, value: 'server' }]), true);
  assert.equal(snapshotsDiffer([{ id: 1 }], [{ id: 1 }, { id: 2 }]), true);
});

test('records page trims search text like the server export filter', () => {
  assert.match(appSource, /searchInput'\)\?\.value\s*\|\|\s*''\)\.trim\(\)\.toLowerCase\(\)/);
});

test('OCR keeps an order number out of the delivery number field', () => {
  const values = {};
  const extractFieldsFromOcrText = loadFunction(appSource, 'extractFieldsFromOcrText', {
    _OCR_CUTOFF_KEYWORDS: [],
    findDateNearKeyword: () => '',
    cutAtKeywords: value => value,
    cleanOcrValue: value => String(value || '').replace(/^[：:\s]+/, '').trim(),
    cleanCompanyName: value => value,
    extractCompanyFromTopLines: () => '',
    normalizeOcrNumber: () => '',
    isPhoneNumberLike: () => false,
    extractFirstItemLine: () => null,
    setVal: (id, value) => { values[id] = value; },
  });

  extractFieldsFromOcrText('订单号：PO123456');

  assert.equal(values.ocrOrderNo, 'PO123456');
  assert.equal(values.ocrDeliveryNo, undefined);
});

test('AI OCR carries the PO number through single and queued entry', () => {
  const previewValues = {};
  const aiWindow = {};
  const applyFields = loadFunction(aiOcrSource, 'applyFields', {
    setV: (id, value) => { previewValues[id] = value; },
    document: { getElementById: () => null },
    window: aiWindow,
    weightRemark: loadFunction(aiOcrSource, 'weightRemark'),
  });

  applyFields({
    orderNo: 'PO-AI-001',
    items: [{ productNo: '15784', productName: '测试款', qty: 100 }],
  });

  assert.equal(previewValues.ocrOrderNo, 'PO-AI-001');
  assert.equal(aiWindow.__qcAiResult.common.orderNo, 'PO-AI-001');

  const formValues = {};
  const queueContext = {
    setV: (id, value) => { formValues[id] = value; },
    setT: () => {},
    window: {
      openAddModal: () => {},
      onQtyChange: () => {},
      onProductNoChange: () => {},
    },
  };
  queueContext.actorContext = loadFunction(aiOcrSource, 'actorContext', queueContext);
  queueContext.weightRemark = loadFunction(aiOcrSource, 'weightRemark');
  queueContext.sameActor = loadFunction(aiOcrSource, 'sameActor', queueContext);
  queueContext.canSaveOcr = loadFunction(aiOcrSource, 'canSaveOcr', queueContext);
  const loadQueueItem = loadFunction(aiOcrSource, 'loadQueueItem', queueContext);

  loadQueueItem({
    idx: 0,
    common: { orderNo: 'PO-AI-002' },
    items: [{ productNo: '15785', productName: '队列款', qty: 200 }],
  });

  assert.equal(formValues.f_orderNo, 'PO-AI-002');
});

test('clearing OCR also clears the PO number', () => {
  const cleared = [];
  let canceled = 0;
  const applyButton = { textContent: '应用 2 条（逐条录入）' };
  const context = {
    _ocrImageFile: null,
    _ocrImageRevision: 0,
    _ocrOriginalImage: 'synthetic-original',
    _ocrImageAngle: 90,
    window: { __QC_OCR_CANCEL: () => { canceled++; }, __qcAiResult: { items: [] } },
    document: {
      getElementById: id => id === 'btnApplyOcrToForm' ? applyButton : id === 'ocrPreview' ? { src: 'data:image/png', style: {} } : { value: 'set' },
      querySelector: () => ({ style: {} }),
    },
    setVal: (id, value) => { if (value === '') cleared.push(id); },
    setText: () => {},
  };
  context._cancelOcrWork = loadFunction(appSource, '_cancelOcrWork', context);
  context._clearOcrPreviewFields = loadFunction(appSource, '_clearOcrPreviewFields', context);
  const clearOcr = loadFunction(appSource, 'clearOcr', context);

  clearOcr();

  assert.ok(cleared.includes('ocrOrderNo'));
  assert.equal(canceled, 1);
  assert.equal(context._ocrImageRevision, 1);
  assert.equal(context._ocrOriginalImage, '');
  assert.equal(context._ocrImageAngle, 0);
  assert.equal(context.window.__qcAiResult, null);
  assert.equal(applyButton.textContent, '应用到单条录入');
});

test('import mapping keeps customer order numbers separate from delivery numbers', () => {
  const autoMapColumns = loadFunction(appSource, '_buildFieldMap', { FIELD_MAP: {} });

  assert.equal(autoMapColumns(['客户订单号'])['客户订单号'], 'orderNo');
  assert.equal(autoMapColumns(['供应商送货单号'])['供应商送货单号'], 'deliveryNo');
});

test('AQL Level II limits match the provided table without shifting columns', () => {
  const table = loadConstArray(appSource, '_AQL_TABLE');
  const row3000 = table.find(r => r.lo <= 3000 && 3000 <= r.hi);
  assert.deepEqual(
    { sample: row3000.sample, maj065: row3000.maj065, maj10: row3000.maj10, min25: row3000.min25 },
    { sample: 125, maj065: 2, maj10: 3, min25: 7 },
  );

  const row8000 = table.find(r => r.lo <= 8000 && 8000 <= r.hi);
  assert.deepEqual(
    { sample: row8000.sample, maj065: row8000.maj065, maj10: row8000.maj10, min25: row8000.min25 },
    { sample: 200, maj065: 3, maj10: 5, min25: 10 },
  );
});

test('AQL auto judgment rejects defects above the corrected 1.0 and 2.5 limits', () => {
  const table = loadConstArray(appSource, '_AQL_TABLE');
  const getAqlRowByLotSize = loadFunction(appSource, 'getAqlRowByLotSize', { _AQL_TABLE: table });
  const _normLevel = loadFunction(appSource, '_normLevel');
  const getDefectLevelTotals = loadFunction(appSource, 'getDefectLevelTotals', { _normLevel });
  const autoJudgeByAql = loadFunction(appSource, 'autoJudgeByAql', { getAqlRowByLotSize, getDefectLevelTotals });

  assert.equal(autoJudgeByAql(3000, [{ level: 'MAJ 1.0', qty: 3 }]).result, 'PASS');
  assert.equal(autoJudgeByAql(3000, [{ level: 'MAJ 1.0', qty: 4 }]).result, 'REJ');
  assert.equal(autoJudgeByAql(3000, [{ level: 'MIN 2.5', qty: 7 }]).result, 'PASS');
  assert.equal(autoJudgeByAql(3000, [{ level: 'MIN 2.5', qty: 8 }]).result, 'REJ');
});

test('legacy AQL batch judge uses the corrected MAJ 0.65 limits', () => {
  const table = loadConstArray(appSource, '_APP_AQL_TABLE');
  const aqlJudge = loadFunction(appSource, 'aqlJudge', { _APP_AQL_TABLE: table });
  assert.equal(aqlJudge(3000, 125, 2), 'PASS');
  assert.equal(aqlJudge(3000, 125, 3), 'REJ');
});

test('IQC report uses the same corrected AQL row for a 3000 lot', () => {
  const table = loadConstArray(reportSource, 'IQC_AQL_TABLE');
  const row3000 = table.find(r => 3000 <= r.rangeMax);
  assert.deepEqual(
    { range: row3000.range, sample: row3000.sample, maj065: row3000.maj065, maj10: row3000.maj10, min25: row3000.min25 },
    { range: '1201–3200', sample: 125, maj065: 2, maj10: 3, min25: 7 },
  );
});

test('IQC report renders the PO label and value', () => {
  const aqlRow = {
    range: '1-50', sample: 20, cr: 0, maj065: 0, maj10: 1,
    min25: 1, func_sample: 20, m065: 0,
  };
  const buildIQCCanvas = loadFunction(reportSource, '_buildIQCCanvas', {
    document: { createElement: () => ({ id: '', innerHTML: '' }) },
    _todayStr: () => '2026-07-16',
    _iqcGetRow: () => aqlRow,
    IQC_AQL_TABLE: [aqlRow],
  });

  const canvas = buildIQCCanvas({
    id: 1,
    date: '2026-07-16',
    supplier: '测试供应商',
    productNo: '15784',
    productName: '测试款',
    deliveryNo: 'DN-001',
    orderNo: 'PO-IQC-001',
    qty: 100,
    sampleQty: 20,
    pass: 20,
    fail: 0,
    result: 'PASS',
  });

  assert.match(canvas.innerHTML, /PO&ensp;号/);
  assert.match(canvas.innerHTML, /PO-IQC-001/);
});

test('IQC report means retain two decimal places for single and multi-dimensional samples without changing the record', () => {
  const aqlRow = { range: '1-50', sample: 20, cr: 0, maj065: 0, maj10: 1, min25: 1, func_sample: 20, m065: 0 };
  const build = loadFunction(reportSource, '_buildIQCCanvas', {
    document: { createElement: () => ({ id: '', innerHTML: '' }) },
    _todayStr: () => '2026-10-31', _iqcGetRow: () => aqlRow, IQC_AQL_TABLE: [aqlRow],
  });
  for (const [measurement, expected] of [
    [{ item: 'single', values: ['1.20','1.30'], avg: '1.3' }, '>1.25</div>'],
    [{ item: 'zero', values: ['0','0'], avg: '9' }, '>0.00</div>'],
    [{ item: 'legacy', values: [], avg: '1.2' }, '>1.20</div>'],
    [{ item: 'LW', measureType: 'LW', lValues: ['1.20','1.30'], wValues: ['2','2'] }, '>1.25*2.00</span>'],
    [{ item: 'LWH', measureType: 'LWH', lValues: ['1.20','1.30'], wValues: ['2','2'], hValues: ['3','3'] }, '>1.25*2.00*3.00</span>'],
  ]) {
    const record = { id: 1, qty: 100, sampleQty: 20, measurements: [measurement] }, before = JSON.stringify(record);
    assert.ok(build(record).innerHTML.includes(expected), expected);
    assert.equal(JSON.stringify(record), before);
  }
});

test('IQC report actual sample cells retain two decimals and explicit numeric zero without changing raw measurements', () => {
  const aqlRow = { range: '1-50', sample: 20, cr: 0, maj065: 0, maj10: 1, min25: 1, func_sample: 20, m065: 0 };
  const build = loadFunction(reportSource, '_buildIQCCanvas', {
    document: { createElement: () => ({ id: '', innerHTML: '' }) },
    _todayStr: () => '2026-11-02', _iqcGetRow: () => aqlRow, IQC_AQL_TABLE: [aqlRow],
  });
  const cells = record => {
    const html = build(record).innerHTML;
    const measurementRow = html.match(/<tr class="meas-row">([\s\S]*?)<\/tr>/)[1];
    return Array.from(measurementRow.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g), match => match[1].replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ''));
  };
  const cases = [
    [{ item: 'Single', standard: '15.35', tolerance: '0.12', values: ['15.35','15.16',0,'0'], avg: '99' },
      ['Single','15.35±0.12','15.35','15.16','0','0'], '7.63'],
    [{ item: 'LW', measureType: 'LW', standardL: 0, toleranceL: 0, standardW: '2.345', toleranceW: '0.12', lValues: [0,'1.234'], wValues: ['2.345','2.355'] },
      ['LW','0±0*2.35±0.12','0*2.35','1.23*2.35'], '0.62*2.35'],
    [{ item: 'LWH', measureType: 'LWH', lValues: [0], wValues: ['1.236'], hValues: ['2.678'] },
      ['LWH','','0*1.24*2.68'], '0.00*1.24*2.68'],
    [{ item: 'Raw average', values: ['2.344','2.344','2.349'], avg: '9.9' },
      ['Raw average','','2.34','2.34','2.35'], '2.35'],
    [{ item: 'PF', measureType: 'PF', values: ['P','F'], standard: 'P/F' },
      ['PF','P/F','P','F'], '—'],
  ];
  for (const [measurement, expectedPrefix, expectedMean] of cases) {
    const record = { id: 1, qty: 100, sampleQty: 20, measurements: [measurement] }, before = JSON.stringify(record);
    const rendered = cells(record);
    assert.deepEqual(rendered.slice(0, expectedPrefix.length), expectedPrefix, measurement.item);
    assert.equal(rendered[10], expectedMean, measurement.item);
    assert.equal(JSON.stringify(record), before, measurement.item);
  }
});

test('basic record entry does not grant defect-library management', () => {
  const checkedActions = [];
  const context = {
    can: action => { checkedActions.push(action); return false; },
    showToast: () => {},
    document: { getElementById: () => { throw new Error('permission guard was bypassed'); } },
    _getDefectLib: () => { throw new Error('permission guard was bypassed'); },
  };

  for (const name of ['_openDefLibModal', '_saveDefLibItem', '_toggleDefLibItem']) {
    const fn = loadFunction(appSource, name, context);
    assert.doesNotThrow(() => fn(0));
  }

  assert.deepEqual(checkedActions, ['manageDefectLib', 'manageDefectLib', 'manageDefectLib']);
  // 权限矩阵模型（#629）：manager 预设 defectlib 管理位=1，viewer 管理位=0
  assert.match(appSource, /manager:\s*_permSet[\s\S]*?m:\s*\['defectlib','import'\]/);
  assert.match(appSource, /viewer:\s*_permSet[\s\S]*?a:\s*0,\s*m:\s*0/);
  assert.match(appSource, /const canAdd = can\('manageDefectLib'\)/);
});

test('viewer account can create records but cannot edit or delete them', () => {
  // 权限矩阵模型（#629）：viewer 验货明细 可录入(e=1) 但不可审核修改(a=0)、不可删除(m=0)；
  // 旧动作映射保持 editRecord→records.a、deleteRecord→records.m。
  const viewerPerms = appSource.match(/viewer:\s*_permSet\(k => \(\{(?<body>[\s\S]*?)\}\)\)/)?.groups?.body;
  assert.ok(viewerPerms, 'viewer permission matrix should exist');
  assert.match(viewerPerms, /e: k === 'records' \? 1 : 0/);
  assert.match(viewerPerms, /a: 0, m: 0/);
  assert.match(appSource, /editRecord:\s*\['records', 'a'\]/);
  assert.match(appSource, /deleteRecord:\s*\['records', 'm'\]/);
});

test('records table shows and searches the modified date', () => {
  assert.match(appSource, /<th style="text-align:left">修改日期<\/th>/);
  assert.match(appSource, /formatModifiedDate\(r\.updatedAt\)/);
  assert.match(appSource, /r\.updatedAt,\s*formatModifiedDate\(r\.updatedAt\)/);
});

test('single entry modal can save and continue entering the next record', () => {
  assert.match(indexSource, /id="btnSaveContinue"[^>]*onclick="saveRecord\(\{ continueEntry: true \}\)"/);
  assert.match(indexSource, /保存并继续录入/);
  assert.match(appSource, /function resetSingleEntryFormForNext\(\)/);
  assert.match(appSource, /记录已在本地暂存，等待服务器同步，可继续录入/);
});

test('account editor clearly exposes password reset fields', () => {
  assert.match(appSource, /<span id="umPwdLabel">密码<\/span>/);
  assert.match(appSource, /pwdLabel\.textContent = '新密码'/);
  assert.match(appSource, /留空则不修改，填写则至少6位/);
  assert.match(appSource, /保存账号/);
});

test('mobile modal controls keep a 16px font to avoid iOS focus zoom', () => {
  assert.match(mobileCss, /html\.qc-mobile \.modal textarea\s*\{[^}]*font-size:\s*16px\s*!important/s);
  assert.match(mobileCss, /html\.qc-narrow \.modal textarea\s*\{[^}]*font-size:\s*16px\s*!important/s);
});


test('capped records select only displayed rows and show-all explicitly expands selection', () => {
  const records = Array.from({ length: 305 }, (_, id) => ({ id: id + 1 }));
  const selected = new Set();
  const ctx = vm.createContext({ filteredRecs: records, _recordsShowAll: false, RECORDS_PAGE_SIZE: 300,
    _selectedIds: selected, document: { querySelectorAll: () => [] }, _updateBatchBtn() {} });
  ctx._renderedRecordRows = loadFunction(appSource, '_renderedRecordRows', ctx);
  const check = loadFunction(appSource, '_onCheckAll', ctx);
  check({ checked: true });
  assert.equal(selected.size, 300); assert.equal(selected.has(301), false);
  ctx._recordsShowAll = true; check({ checked: true }); assert.equal(selected.size, 305);
  ctx._recordsShowAll = false;
  const displayed = new Set(ctx._renderedRecordRows().map(r => r.id));
  for (const id of selected) if (!displayed.has(id)) selected.delete(id);
  assert.equal(selected.size, 300);
  assert.match(appSource, /const visibleIds = new Set\(renderRows.map/);
});

test('import source rows retain header and blank-row offsets before date diagnostics', () => {
  const rows = loadFunction(appSource, '_importDataRows')([['Title'], ['date', 'supplier'],
    ['2026-11-03', 'Fixture'], [], ['', '', 0], ['not-a-date', 'Fixture']], 1);
  assert.deepEqual(Array.from(rows, row => row.sourceRow), [3, 5, 6]);
  assert.match(appSource, /Object.defineProperty\(obj, '__sourceRow'/);
  assert.match(appSource, /row: row.__sourceRow \|\|/);
});

test('decimal weight entry and the apply-recommendation button select the report band', () => {
  const table = loadConstArray(appSource, '_AQL_TABLE');
  const getRow = loadFunction(appSource, 'getAqlRowByLotSize', { _AQL_TABLE: table });
  const elements = { f_qty: {}, f_sampleQty: { dataset: {} }, aqlSampleHint: { style: {} } };
  const context = { document: { getElementById: id => elements[id] }, getAqlSampleSize: qty => getRow(qty).sample,
    _updateDefectSummary() {}, showToast() {}, editingId: null };
  const change = loadFunction(appSource, 'onQtyChange', context);
  const apply = loadFunction(appSource, 'applyAqlSuggest', context);
  for (const [qty, sample] of [['0.65', 2], ['8', 2], ['8.5', 3], ['15.1', 5]]) {
    elements.f_qty.value = qty;
    change();
    assert.equal(Number(elements.f_sampleQty.value), sample);
    elements.f_sampleQty.value = '';
    apply();
    assert.equal(Number(elements.f_sampleQty.value), sample);
  }
});
