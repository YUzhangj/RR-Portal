import { api, type Material, type Molding, type ProductDetail } from './client'

type ImportDetail = ProductDetail & { materials: Material[]; moldings: Molding[] }

export async function loadImportProductDetail(code: string): Promise<ImportDetail | null> {
  const { status, data } = await api.get<ImportDetail & { error?: string }>(
    `/products/by-code?code=${encodeURIComponent(code)}`,
    { validateStatus: value => value === 200 || value === 404 },
  )
  if (status === 404 && data?.error === 'not found') return null
  if (status !== 200 || data?.code !== code || !Array.isArray(data.materials) || !Array.isArray(data.moldings)) {
    throw new Error('无法确认货号原有的排模和物料，请重新导入。')
  }
  return data
}
