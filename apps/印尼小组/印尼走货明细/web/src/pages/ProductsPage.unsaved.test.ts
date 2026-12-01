import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { materialCustomsCompany } from '../utils/supplierProfiles'
import type { Material, Molding, Product } from '../api/client'

const source = readFileSync(new URL('./ProductsPage.tsx', import.meta.url), 'utf8')
const tree = ts.createSourceFile('ProductsPage.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const names = ['markProductDirty', 'changeMaterials', 'changeMoldings', 'closeEditor', 'requestCloseEditor', 'openCreate', 'openEdit', 'save']
const functions: ts.FunctionDeclaration[] = []
let beforeUnload: ts.Expression | undefined
const controls = new Map<string, ts.JsxOpeningElement | ts.JsxSelfClosingElement>()
function visit(node: ts.Node) {
  if (ts.isFunctionDeclaration(node) && node.name && names.includes(node.name.text)) functions.push(node)
  if (ts.isCallExpression(node) && node.expression.getText(tree) === 'useBeforeUnload') beforeUnload = node.arguments[0]
  if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
    const tag = node.tagName.getText(tree)
    if (['Form', 'MaterialsEditor', 'MoldingsEditor', 'ConfigProvider'].includes(tag) && !controls.has(tag)) controls.set(tag, node)
  }
  ts.forEachChild(node, visit)
}
visit(tree)
const code = ts.transpileModule(functions.map(fn => fn.getText(tree)).join('\n')
  + `\nreturn { ${names.join(', ')} };`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React },
}).outputText
const attr = (tag: string, name: string) => controls.get(tag)!.attributes.properties.find(p => ts.isJsxAttribute(p) && p.name.getText(tree) === name)?.getText(tree)
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function fixture() {
  const state = { editing: { code: 'SYN/001/ABC' } as Product | null, creating: false, dirty: false,
    loading: false, error: '', close: false, saving: false, full: false,
    materials: [{ id: 1, name_zh: '物料', spec: 'old', supplier: '' }] as Material[], moldings: [] as Molding[] }
  const editorSession = { current: 1 }, savePending = { current: false }, originalMaterialsRef = { current: [...state.materials] }
  const form = { validateFields: vi.fn(async () => ({ code: 'SYN/001/ABC', name: '测试货号', customer: 'Spin Master' })), resetFields: vi.fn(), setFieldsValue: vi.fn() }
  const api = { put: vi.fn<(url: string, data?: unknown) => Promise<{ data: object }>>(async () => ({ data: {} })), post: vi.fn(async () => ({ data: {} })),
    get: vi.fn<(url: string) => Promise<{ data: { materials: Material[]; moldings: Molding[] } }>>(async () => ({ data: { materials: [{ id: 1, name_zh: '物料', spec: 'saved' }], moldings: [] } })) }
  const message = { info: vi.fn(), error: vi.fn(), success: vi.fn(), warning: vi.fn() }
  const render = () => {
    const bindings = {
      editorSession, savePending, renderSession: editorSession.current, editorDirty: state.dirty, detailLoading: state.loading, detailError: state.error,
      editing: state.editing, creating: state.creating, form, api, message, originalMaterialsRef, moldings: state.moldings, materials: state.materials,
      dicts: { hs: [], suppliers: [], translations: [] }, materialCustomsCompany, modal: { confirm: vi.fn() },
      setEditorDirty: (value: boolean) => { state.dirty = value }, setDetailLoading: (value: boolean) => { state.loading = value },
      setDetailError: (value: string) => { state.error = value }, setCloseRequested: (value: boolean) => { state.close = value },
      setCreating: (value: boolean) => { state.creating = value }, setDrawerFull: (value: boolean) => { state.full = value },
      setSavingDetail: (value: boolean) => { state.saving = value }, setActiveTab: vi.fn(),
      setEditing: (value: Product | null | ((old: Product | null) => Product)) => { state.editing = typeof value === 'function' ? value(state.editing) : value },
      setMaterials: (value: Material[]) => { state.materials = value }, setMoldings: (value: Molding[]) => { state.moldings = value },
      loadDicts: vi.fn(), loadList: vi.fn(),
    }
    return new Function(...Object.keys(bindings), code)(...Object.values(bindings))
  }
  return { state, api, form, message, editorSession, savePending, render }
}

describe('货号编辑保存提醒', () => {
  it('真实编辑控件都接入提醒，加载本身不记为修改', async () => {
    expect(attr('Form', 'onValuesChange')).toContain('markProductDirty')
    expect(attr('MaterialsEditor', 'onChange')).toContain('changeMaterials')
    expect(attr('MoldingsEditor', 'onChange')).toContain('changeMoldings')
    expect(attr('ConfigProvider', 'componentDisabled')).toContain('savingDetail || detailLoading || !!detailError')
    const f = fixture()
    await f.render().openEdit({ code: 'SYN/001/ABC' })
    expect(f.state.dirty).toBe(false)
    expect(f.state.loading).toBe(false)
    f.render().changeMaterials([{ ...f.state.materials[0], spec: 'edited' }])
    expect(f.state.dirty).toBe(true)
  })
  it('基本资料、排模和物料修改均标记为未保存，关闭先保留草稿等待确认', () => {
    for (const edit of ['header', 'mold', 'material']) {
      const f = fixture()
      if (edit === 'header') f.render().markProductDirty()
      else if (edit === 'mold') f.render().changeMoldings([{ moldId: 'M1' }])
      else f.render().changeMaterials([{ name_zh: '新增物料' }])
      f.render().requestCloseEditor()
      expect(f.state.close).toBe(true)
      expect(f.state.editing).not.toBeNull()
      expect(f.state.dirty).toBe(true)
      f.render().closeEditor() // Explicit discard is the modal's affirmative action.
      expect(f.state.editing).toBeNull()
      expect(f.state.dirty).toBe(false)
    }
  })
  it('未改动时关闭不弹提醒，空白新建不假报未保存', () => {
    const f = fixture()
    f.render().requestCloseEditor()
    expect(f.state.close).toBe(false)
    f.render().openCreate()
    expect(f.state.dirty).toBe(false)
    expect(f.state.creating).toBe(true)
  })
  it('刷新/关闭页面仅在有修改或正在保存时触发浏览器提醒', () => {
    expect(beforeUnload).toBeDefined()
    const callbackCode = ts.transpileModule(`return (${beforeUnload!.getText(tree)});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
    for (const dirty of [true, false]) {
      const event = { preventDefault: vi.fn(), returnValue: undefined as unknown }
      const fn = new Function('useCallback', 'isOpen', 'editorDirty', 'savingDetail', callbackCode)((value: unknown) => value, true, dirty, false)
      fn(event)
      expect(event.preventDefault).toHaveBeenCalledTimes(dirty ? 1 : 0)
    }
  })
  it('只有完整保存成功才清除提示，表单校验或物料写入失败仍保留修改', async () => {
    const f = fixture(); f.state.dirty = true
    f.form.validateFields.mockRejectedValueOnce(new Error('必填'))
    expect(await f.render().save()).toBe(false)
    expect(f.state.dirty).toBe(true); expect(f.api.put).not.toHaveBeenCalled()
    f.api.put.mockResolvedValueOnce({ data: {} }).mockRejectedValueOnce(new Error('material save failed'))
    expect(await f.render().save()).toBe(false)
    expect(f.state.dirty).toBe(true); expect(f.message.success).not.toHaveBeenCalled()
    expect(await f.render().save()).toBe(true)
    expect(f.state.dirty).toBe(false)
    expect(f.state.editing).not.toBeNull()
    expect(f.message.success).toHaveBeenCalled()
  })
  it('保存中不重复提交、不关闭，迟到的编辑回调不会覆盖正在保存的内容', async () => {
    const f = fixture(), pending = deferred<{ data: object }>()
    f.state.dirty = true; f.api.put.mockReturnValueOnce(pending.promise)
    const before = structuredClone(f.state.materials)
    const saving = f.render().save()
    await Promise.resolve()
    expect(await f.render().save()).toBe(false)
    f.render().requestCloseEditor()
    f.render().changeMaterials([{ name_zh: '迟到图片导入' }])
    expect(f.state.editing).not.toBeNull(); expect(f.state.materials).toEqual(before)
    expect(f.state.dirty).toBe(true)
    pending.resolve({ data: {} }); await saving
    expect(f.api.put).toHaveBeenCalledTimes(2)
    expect(f.state.dirty).toBe(false)
  })
  it('切换货号后忽略旧详情和旧图片/导入回调', async () => {
    const f = fixture(), old = deferred<{ data: { materials: Material[]; moldings: Molding[] } }>()
    f.api.get.mockReturnValueOnce(old.promise)
    const loading = f.render().openEdit({ code: 'OLD' })
    const oldHandlers = f.render()
    await f.render().openEdit({ code: 'NEW' })
    old.resolve({ data: { materials: [{ name_zh: '旧货号' }], moldings: [] } }); await loading
    oldHandlers.changeMaterials([{ name_zh: '旧导入' }])
    expect(f.state.editing?.code).toBe('NEW')
    expect(f.state.materials[0].name_zh).toBe('物料')
    expect(f.state.dirty).toBe(false)
  })
  it('加载失败禁止保存，保存后刷新失败也先要求重新加载防止新增重复物料', async () => {
    const f = fixture()
    f.api.get.mockRejectedValueOnce(new Error('load failed'))
    await f.render().openEdit({ code: 'OLD' })
    expect(f.state.error).toBeTruthy()
    expect(await f.render().save()).toBe(false)
    expect(f.api.put).not.toHaveBeenCalled()
    f.state.error = ''; f.state.dirty = true
    f.api.get.mockRejectedValueOnce(new Error('refresh failed'))
    expect(await f.render().save()).toBe(true)
    expect(f.state.dirty).toBe(false)
    expect(f.state.error).toContain('资料已保存')
    expect(await f.render().save()).toBe(false)
    expect(f.api.put).toHaveBeenCalledTimes(2)
  })
  it('货号改名后物料保存失败，重试使用已保存的新编码', async () => {
    const f = fixture(); f.state.editing = { code: 'OLD' }; f.state.dirty = true
    f.api.put.mockResolvedValueOnce({ data: {} }).mockRejectedValueOnce(new Error('failed'))
    await f.render().save()
    expect(f.state.editing?.code).toBe('SYN/001/ABC')
    expect(f.state.dirty).toBe(true)
    await f.render().save()
    expect(f.api.put.mock.calls[2][0]).toContain('code=SYN%2F001%2FABC')
  })
})
