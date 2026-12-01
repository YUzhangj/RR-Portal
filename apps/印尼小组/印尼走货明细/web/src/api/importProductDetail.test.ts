import { beforeEach, expect, it, vi } from 'vitest'
import { loadImportProductDetail } from './importProductDetail'
const get = vi.hoisted(() => vi.fn())
vi.mock('./client', () => ({ api: { get } }))
beforeEach(() => get.mockReset())

it('loads both existing tables for an inactive product with a slash in its code', async () => {
  const detail = { code: 'A/B', active: false, materials: [{ id: 4 }], moldings: [{ moldId: 'M' }] }
  get.mockResolvedValue({ status: 200, data: detail })
  expect(await loadImportProductDetail('A/B')).toBe(detail)
  expect(get.mock.calls[0][0]).toBe('/products/by-code?code=A%2FB')
})
it('accepts only a confirmed missing product as new', async () => {
  get.mockResolvedValue({ status: 404, data: { error: 'not found' } })
  expect(await loadImportProductDetail('NEW')).toBeNull()
})
it.each([
  { status: 404, data: '<html>not found</html>' },
  { status: 200, data: { code: 'A', moldings: [] } },
  { status: 200, data: { code: 'B', materials: [], moldings: [] } },
])('rejects incomplete or mismatched lookup results', async response => {
  get.mockResolvedValue(response)
  await expect(loadImportProductDetail('A')).rejects.toThrow()
})
