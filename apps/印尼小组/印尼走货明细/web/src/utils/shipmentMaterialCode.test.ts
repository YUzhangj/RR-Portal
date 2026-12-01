import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import * as XLSX from 'xlsx'
import { applyShipmentImport } from './shipmentImportApply'
import { matchShipmentMaterial, parseShipmentWorkbook } from './shipmentImport'
import { consolidateShipmentItems } from './shipmentConsolidation'
import { buildCustomsWorkbook } from './customsExport'

const master = { id: 137, product_code: 'SYN-CODE', name_zh: '测试彩盒', spec: 'A4', supplier: '测试供应商',
  material_code: '00001-OLD', unit_kg: 'KGM', net_per_pc: .1, customs_company: '测试公司' }
const row = { _rowKey: 1, material_id: 137, outbound_id: 70, qty: 10, kg: 1, cartons: 1,
  qty_per_carton: '10', price: 2, currency: 'US$', po_no: 'PO-CODE', purchase_unit: '个',
  supplier: master.supplier, customs_company: master.customs_company }

function imported(code?: string) {
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ['货号', '产品中文名称', '规格', '供应商', '采购单号', ...(code == null ? [] : ['物料编码'])],
    [master.product_code, master.name_zh, master.spec, master.supplier, row.po_no, ...(code == null ? [] : [code])],
  ]), '来源')
  return parseShipmentWorkbook(workbook).rows[0].item
}

it.each([undefined, '', '00017-NEW'])('已关联出库重新导入编码 %s，只更新本单快照且保留采购分配', code => {
  const [next] = applyShipmentImport([row], new Map([[137, master]]), [imported(code)], [0])
  expect(next.material_snapshot?.material_code ?? master.material_code).toBe(code || master.material_code)
  expect(next).toMatchObject(row)
  expect(master.material_code).toBe('00001-OLD')
})

it.each([undefined, '', '00017-NEW'])('未关联明细重新导入编码 %s，空单元格应保留本单编码', code => {
  const item = imported(code)
  const matched = matchShipmentMaterial(item.material_snapshot, [master])
  expect(matched.matches).toBe(1)
  const snapshot = { ...master, material_code: '00002-LOCAL' }
  const existing = { ...row, outbound_id: undefined, material_id: -1, material_snapshot: snapshot }
  const [next] = applyShipmentImport([existing], new Map([[-1, snapshot]]),
    [{ ...item, material_snapshot: matched.material }], [0])
  expect(next.material_snapshot?.material_code).toBe(code || snapshot.material_code)
})

it('物料 ID 相同但导入编码不同的快照分别显示，不丢失任一批次编码', () => {
  const rows = [1, 2].map((index) => ({ ...row, _rowKey: index, material_id: -index,
    outbound_id: 69 + index, material_snapshot: { ...master, material_code: `0000${index}` } }))
  const materials = new Map(rows.map(item => [item.material_id, item.material_snapshot]))
  expect(consolidateShipmentItems(rows, materials)).toHaveLength(2)
})

it.each(['RRI', 'RRM'])('重新导入的最新编码在保存回读及 %s 报关导出 AX 列保留前导零', async customer => {
  const [updated] = applyShipmentImport([row], new Map([[137, master]]), [imported('00017-NEW')], [0])
  const reopened = JSON.parse(JSON.stringify({ ...updated, material_id: -1 })) as typeof updated
  const blob = await buildCustomsWorkbook({
    templateBuffer: Uint8Array.from(readFileSync(new URL(`../../public/template-customs-${customer.toLowerCase()}.xlsx`, import.meta.url))).buffer,
    items: [reopened], materials: new Map([[-1, reopened.material_snapshot!]]), productHs: new Map(), images: new Map(),
    form: { containerNo: 'CODE-EXPORT', customer, rate: 7.2 }, mainOnly: true,
  })
  const workbook = XLSX.read(await blob.arrayBuffer(), { type: 'array' })
  expect(workbook.Sheets['CODE-EXPORT'].AX4).toMatchObject({ v: '00017-NEW', t: 's' })
  expect(parseShipmentWorkbook(workbook).rows[0].item.material_snapshot.material_code).toBe('00017-NEW')
}, 60000)
