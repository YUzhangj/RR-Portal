import { expect, it } from 'vitest'
import { linkShipmentOutbound, remainingOutboundQuantity } from './shipmentOutboundLink'

const material = { id: 66, name_zh: '中边模', product_code: '46745', spec: 'A', supplier: 'A' }
const materials = new Map([[66, material]])
const source = { outbound_id: 75, material_id: 66, allocatable_qty: 10, po_no: 'IRRIHS44', supplier: 'A', price: 2, currency: 'US$', purchase_unit: '个' }
const row = { _rowKey: 1, id: 11, material_id: 66, qty: 2, kg: 4, cartons: 1, carton_no: '3-4', pallet: '1', qty_per_carton: '2', weighing_qty: 2, supplier: 'A' }
it.each(['', '00019-IMPORT'])('确认出库时，导入编码 %s 优先保留；缺少时补入已确认物料的编码', code => {
  const snapshot = { name_zh: '导入中模', material_code: code, length: 22 }
  const imported = { ...row, material_id: -1, material_snapshot: snapshot }
  const master = { ...material, material_code: '00018-MASTER' }
  const linked = linkShipmentOutbound([imported], 1, source, master, new Map([[-1, snapshot]]))[0]
  expect(linked.material_snapshot.material_code).toBe(code || master.material_code)
  expect(snapshot.material_code).toBe(code)
  expect(linked).toMatchObject({ qty: row.qty, kg: row.kg, cartons: row.cartons, outbound_id: source.outbound_id })
})
it('links in place, keeps row identity and packing, does not mutate input', () => {
  const original = [{ ...row }, { ...row, _rowKey: 2 }]
  const linked = linkShipmentOutbound(original, 1, source, material, materials)
  expect(linked).toHaveLength(2)
  expect(linked[0]).toMatchObject({ ...row, outbound_id: 75, price: 2, po_no: 'IRRIHS44' })
  expect(linked[1]).toBe(original[1])
  expect(original[0]).not.toHaveProperty('outbound_id')
})
it('maps imported snapshot to confirmed material without discarding local dimensions', () => {
  const snapshot = { name_zh: '导入中模', length: 22, weight_per_carton: 3, net_per_pc: .1, image: 'local' }
  const imported = { ...row, material_id: -1, material_snapshot: snapshot }
  const result = linkShipmentOutbound([imported], 1, source, material, new Map([[-1, { ...snapshot, length: 23 }]]))[0]
  expect(result.material_id).toBe(-1) // editor-local key; Save sends snapshot.id
  expect(result.material_snapshot).toMatchObject({ id: 66, name_zh: '中边模', product_code: '46745', length: 23, weight_per_carton: 3, net_per_pc: .1, image: 'local' })
  expect(result).toMatchObject({ qty: 2, kg: 4, carton_no: '3-4', outbound_id: 75 })
  expect(snapshot).not.toHaveProperty('id')
})
it.each([undefined, null])('does not reinterpret an imported declaration price as a purchase-unit price when the outbound source has no price (%s)', price => {
  const imported = { ...row, material_id: -1, material_snapshot: { name_zh: 'Imported', unit_kg: 'KGM' },
    qty: 1000, kg: 1, price: 10, currency: 'US$' }
  const unpriced = { ...source, allocatable_qty: 1000, price } as unknown as typeof source
  expect(() => linkShipmentOutbound([imported], 1, unpriced, material,
    new Map([[-1, imported.material_snapshot]]))).toThrow('采购单价')
  expect(imported).toMatchObject({ qty: 1000, kg: 1, price: 10 })
  expect(imported).not.toHaveProperty('outbound_id')
})
it('accepts an explicit zero PO price and retains a native purchase-unit price when legacy source price is missing', () => {
  const imported = { ...row, material_id: -1, material_snapshot: { name_zh: 'Imported' }, price: 10 }
  expect(linkShipmentOutbound([imported], 1, { ...source, price: 0 }, material,
    new Map([[-1, imported.material_snapshot]]))[0]).toMatchObject({ outbound_id: 75, price: 0 })
  expect(linkShipmentOutbound([{ ...row, price: 4 }], 1, { ...source, price: undefined }, material,
    materials)[0]).toMatchObject({ outbound_id: 75, price: 4 })
})
it('deducts unsaved allocations in the same container and allows exact balance', () => {
  const rows = [row, { ...row, _rowKey: 2, outbound_id: 75, qty: 8 }]
  expect(remainingOutboundQuantity(rows, 1, source)).toBe(2)
  expect(linkShipmentOutbound(rows, 1, source, material, materials)).toHaveLength(2)
  expect(() => linkShipmentOutbound(rows, 1, { ...source, allocatable_qty: 9 }, material, materials)).toThrow('超过')
})
it.each([0, -1, NaN, Infinity])('rejects invalid qty %s', qty => {
  expect(() => linkShipmentOutbound([{ ...row, qty }], 1, source, material, materials)).toThrow('大于 0')
})
it('rejects mismatched material, repeat links, deleted row and conflicting units', () => {
  expect(() => linkShipmentOutbound([row], 1, { ...source, material_id: 65 }, material, materials)).toThrow('无效')
  expect(() => linkShipmentOutbound([{ ...row, material_id: 65 }], 1, source, material, materials)).toThrow('不一致')
  expect(() => linkShipmentOutbound([{ ...row, outbound_id: 74 }], 1, source, material, materials)).toThrow('已有')
  expect(() => linkShipmentOutbound([], 1, source, material, materials)).toThrow('已变化')
  expect(() => linkShipmentOutbound([{ ...row, purchase_unit: 'KGM' }], 1, source, material, materials)).toThrow('单位')
  expect(linkShipmentOutbound([{ ...row, purchase_unit: 'pcs' }], 1, source, material, materials)[0]).toMatchObject({ outbound_id: 75 })
})
it('protects shared carton groups while allowing RRI/RRM batches in one container', () => {
  expect(() => linkShipmentOutbound([{ ...row, carton_group: 'group' }], 1, { ...source, supplier: 'B' }, material, materials)).toThrow('合并箱数')
  expect(linkShipmentOutbound([{ ...row, carton_group: 'group' }], 1, source, material, materials)[0].carton_group).toBe('group')
  const other = { ...row, _rowKey: 2, po_no: 'IRRMHS01' }
  const mixed = linkShipmentOutbound([row, other], 1, source, material, materials)
  expect(mixed[0]).toMatchObject({ outbound_id: source.outbound_id, po_no: source.po_no })
  expect(mixed[1]).toBe(other)
})
