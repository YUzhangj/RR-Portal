const express = require('express');
const router = express.Router();
const db = require('../db/connection');
const { createErpReceiptReview, parseRequest, parseQuantities, ReviewError } = require('../services/erpReceiptReview');
const { requireIntegration, requireWorkshop } = require('../services/erpReceiptAuth');
const review = createErpReceiptReview(db);
router.use(require('../middleware/materialName'));

const COLS = [
  'delivery_date', 'delivery_code', 'order_no', 'mold_no', 'part_name', 'material_name', 'color',
  'order_qty', 'delivery_pcs', 'cavity', 'delivery_shots',
  'shot_weight', 'material_kg', 'material_type',
  'unit_price', 'amount',
  'box_glue', 'box_paper', 'pallet', 'notes',
  'pmc_follow', 'workshop', 'status', 'schedule_item_id',
  'source_order_id',
  // 入库单实物单字段
  'color_powder_no', 'color_powder_batch', 'shift',
  'material_pickup_no', 'color_powder_pickup_no',
  'applicant', 'dept_supervisor', 'warehouse_keeper',
];

function pick(obj) {
  const out = {};
  for (const c of COLS) out[c] = (obj[c] === undefined) ? null : obj[c];
  return out;
}

// 自动算金额：送货啤数 × 单价
function recalcAmount(row) {
  if (row.amount == null && row.delivery_shots != null && row.unit_price != null) {
    row.amount = Math.round(Number(row.delivery_shots) * Number(row.unit_price) * 100) / 100;
  }
  return row;
}

// Dedicated integration actions never pass through the legacy full-row PUT.
function reviewAction(kind) {
  return (req, res, next) => {
    try {
      const dto = parseRequest(req.body, kind);
      if (kind === 'resubmit' && !requireWorkshop(req, res, dto.workshop)) return;
      const result = kind === 'return' ? review.returnReceipt(dto) : kind === 'reopen' ? review.reopen(dto) : review.resubmit(dto);
      res.json(result);
    } catch (error) {
      if (error instanceof ReviewError) return res.status(error.status).json({ message: error.message });
      next(error);
    }
  };
}
router.post('/_/erp-return', requireIntegration, reviewAction('return'));
router.post('/_/erp-reopen', requireIntegration, reviewAction('reopen'));
router.post('/_/erp-resubmit', reviewAction('resubmit'));
// ERP may add display-only names to its exact known receipt IDs, including
// locked correction rows. No source, quantity, timestamp or review field moves.
router.post('/_/erp-material-names', requireIntegration, (req, res, next) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Object.keys(body).some(k => !['workshop', 'rows'].includes(k)) ||
      !['A', 'AT', 'B', 'C', 'W'].includes(body.workshop) || !Array.isArray(body.rows) ||
      body.rows.length < 1 || body.rows.length > 1000 || body.rows.some(row =>
        !row || typeof row !== 'object' || Object.keys(row).some(k => !['id', 'material_name'].includes(k)) ||
        !Number.isSafeInteger(row.id) || row.id < 1 || typeof row.material_name !== 'string' ||
        !row.material_name.trim() || row.material_name.length > 1000) ||
      new Set(body.rows.map(row => row.id)).size !== body.rows.length) {
    return res.status(400).json({ message: '仅接受同车间1至1000条唯一ID及非空物料名称（最多1000字）' });
  }
  try {
    db.transaction(() => {
      const current = body.rows.map(row => db.prepare('SELECT workshop FROM pi_warehouse_orders WHERE id=?').get(row.id));
      if (current.some(row => !row || row.workshop !== body.workshop))
        throw new ReviewError('入库单不存在或车间不一致，整批物料名称未更新');
      const update = db.prepare('UPDATE pi_warehouse_orders SET material_name=? WHERE id=?');
      for (const row of body.rows) update.run(row.material_name, row.id);
    })();
    res.json({ workshop: body.workshop, updated: body.rows.length, ids: body.rows.map(row => row.id) });
  } catch (error) {
    if (error instanceof ReviewError) return res.status(error.status).json({ message: error.message });
    next(error);
  }
});
router.get('/_/erp-returns', (req, res) => {
  if (!['A', 'AT', 'B', 'C', 'W'].includes(req.query.workshop)) return res.status(400).json({ message: '车间无效' });
  res.json(review.list(req.query.workshop));
});

// ---- 列表 ----
// 参数: workshop, month (YYYY-MM), pmc, status, order_no
router.get('/', (req, res) => {
  const { workshop = 'B', month, pmc, status, order_no } = req.query;
  const where = ['workshop = ?'];
  const params = [workshop];
  if (month) { where.push("substr(delivery_date,1,7) = ?"); params.push(month); }
  if (pmc)   { where.push('pmc_follow = ?');   params.push(pmc); }
  if (status){ where.push('status = ?');       params.push(status); }
  if (order_no) { where.push('order_no LIKE ?'); params.push('%' + order_no + '%'); }
  const rows = db.prepare(
    `SELECT * FROM pi_warehouse_orders WHERE ${where.join(' AND ')} ORDER BY delivery_date DESC, id DESC`
  ).all(...params);
  res.json(rows);
});

// ---- 详情 ----
router.get('/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM pi_warehouse_orders WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ message: '不存在' });
  res.json(row);
});

// ---- 新建 ----
router.post('/', (req, res) => {
  try {
    const row = recalcAmount(pick(req.body));
    const result = db.transaction(() => {
      validateOrderDelivery(row);
      const cols = COLS.filter(c => row[c] != null);
      const sql = `INSERT INTO pi_warehouse_orders (${cols.join(',')}) VALUES (${cols.map(c => '@' + c).join(',')})`;
      return db.prepare(sql).run(row);
    })();
    const created = db.prepare('SELECT * FROM pi_warehouse_orders WHERE id = ?').get(result.lastInsertRowid);
    res.json(created);
  } catch (e) {
    if (e instanceof ReviewError) return res.status(e.status).json({ message: e.message });
    console.error('新建入库单失败:', e);
    res.status(500).json({ message: e.message });
  }
});

// ---- 修改 ----
router.put('/:id', (req, res) => {
  const cur = db.prepare('SELECT * FROM pi_warehouse_orders WHERE id = ?').get(req.params.id);
  if (!cur) return res.status(404).json({ message: '不存在' });
  if (cur.erp_return_token) {
    if (!requireWorkshop(req, res, cur.workshop)) return;
    try {
      if (Object.keys(req.body).some(k => !['delivery_pcs', 'delivery_shots'].includes(k)))
        return res.status(409).json({ message: 'ERP打回单只能修改实收件数和送货啤数，来源、出模数和审批状态不能修改' });
      return res.json(review.updateQuantities(cur.id, parseQuantities(req.body)));
    } catch (error) {
      if (error instanceof ReviewError) return res.status(error.status).json({ message: error.message });
      throw error;
    }
  }

  const merged = { ...cur, ...pick(req.body) };
  // 编辑时保留原始关联，不能通过修改单据转移扣减。
  merged.source_order_id = cur.source_order_id;
  if (req.body.material_name === undefined) merged.material_name = cur.material_name;
  // 单价或送货啤数变了 → 重算金额（除非用户显式传了 amount）
  if (req.body.amount == null && (req.body.delivery_shots !== undefined || req.body.unit_price !== undefined)) {
    merged.amount = (merged.delivery_shots != null && merged.unit_price != null)
      ? Math.round(Number(merged.delivery_shots) * Number(merged.unit_price) * 100) / 100
      : null;
  }
  merged.updated_at = new Date().toISOString();

  const sql = `UPDATE pi_warehouse_orders SET ${COLS.map(c => `${c}=@${c}`).join(', ')}, updated_at=@updated_at WHERE id=@id`;
  try {
    db.transaction(() => {
      validateOrderDelivery(merged, cur.id);
      db.prepare(sql).run({ ...merged, id: cur.id });
    })();
  } catch (e) {
    if (e instanceof ReviewError) return res.status(e.status).json({ message: e.message });
    throw e;
  }

  const updated = db.prepare('SELECT * FROM pi_warehouse_orders WHERE id = ?').get(cur.id);
  res.json(updated);
});

// ---- 删除 ----
router.delete('/:id', (req, res) => {
  const current = db.prepare('SELECT erp_return_token FROM pi_warehouse_orders WHERE id=?').get(req.params.id);
  if (current?.erp_return_token) return res.status(409).json({ message: 'ERP打回单保留原单历史，不能删除' });
  const info = db.prepare('DELETE FROM pi_warehouse_orders WHERE id = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ message: '不存在' });
  res.json({ ok: true });
});

// ---- 标记入库 / 取消入库 ----
router.post('/:id/check-in', (req, res) => {
  const current = db.prepare('SELECT erp_return_token FROM pi_warehouse_orders WHERE id=?').get(req.params.id);
  if (current?.erp_return_token) return res.status(409).json({ message: 'ERP打回单请从整单待办修改并重新送审，不能另行入库或撤回' });
  const { undo } = req.body || {};
  if (undo) {
    db.prepare("UPDATE pi_warehouse_orders SET status='pending', checked_in_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?").run(req.params.id);
  } else {
    db.prepare("UPDATE pi_warehouse_orders SET status='checked-in', checked_in_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=?").run(req.params.id);
  }
  const row = db.prepare('SELECT * FROM pi_warehouse_orders WHERE id = ?').get(req.params.id);
  res.json(row);
});

// ---- 已完成订单选项（入库单选模用） ----
// 返回 status='completed' 的订单，供新建入库单时选择哪套模入库
router.get('/_/completed-orders', (req, res) => {
  const workshop = req.query.workshop || 'B';
  const keyword = (req.query.keyword || '').trim();
  let sql = `SELECT id, product_code, mold_no, mold_name, material_name, color, color_powder_no,
                    material_type, shot_weight, material_kg, quantity_needed, accumulated,
                    cavity, order_no, packing_qty, order_notes
             FROM orders
             WHERE workshop = ? AND status = 'completed'`;
  const params = [workshop];
  if (keyword) {
    sql += ' AND (mold_no LIKE ? OR mold_name LIKE ? OR material_name LIKE ? OR product_code LIKE ? OR order_no LIKE ?)';
    const kw = `%${keyword}%`;
    params.push(kw, kw, kw, kw, kw);
  }
  sql += ' ORDER BY created_at DESC, id DESC LIMIT 300';
  res.json(db.prepare(sql).all(...params));
});

// 入库记录（包括待入库）在保存时即占用订单的待送啤数。
function validateOrderDelivery(row, excludeId = 0) {
  if (row.source_order_id == null) return;
  if (!Number.isSafeInteger(row.source_order_id) || row.source_order_id < 1)
    throw new ReviewError('关联订单无效', 400);
  const order = db.prepare('SELECT workshop, quantity_needed FROM orders WHERE id=?').get(row.source_order_id);
  if (!order || order.workshop !== row.workshop) throw new ReviewError('关联订单不存在或车间不一致');
  if (!Number.isSafeInteger(row.delivery_shots) || row.delivery_shots < 1)
    throw new ReviewError('请填写大于0的整数送货啤数', 400);
  const sent = db.prepare('SELECT COALESCE(SUM(delivery_shots), 0) AS total FROM pi_warehouse_orders WHERE source_order_id=? AND id<>?').get(row.source_order_id, excludeId).total;
  const remaining = Math.max(0, (Number(order.quantity_needed) || 0) - sent);
  if (row.delivery_shots > remaining) throw new ReviewError(`送货啤数超过订单剩余 ${remaining} 啤，请刷新后重试`);
}

router.get('/_/available-orders', (req, res) => {
  const workshop = req.query.workshop || 'B';
  const keyword = (req.query.keyword || '').trim();
  const kw = `%${keyword}%`;
  const rows = db.prepare(`SELECT o.id, o.product_code, o.mold_no, o.mold_name, o.material_name, o.color, o.color_powder_no,
      o.material_type, o.shot_weight, o.material_kg, o.quantity_needed, o.accumulated,
      o.cavity, o.order_no, o.packing_qty, o.order_notes,
      COALESCE((SELECT SUM(w.delivery_shots) FROM pi_warehouse_orders w WHERE w.source_order_id=o.id), 0) AS delivered_shots
    FROM orders o WHERE o.workshop=? AND (o.mold_no LIKE ? OR o.mold_name LIKE ? OR o.material_name LIKE ? OR o.product_code LIKE ? OR o.order_no LIKE ? OR ?='')
    ORDER BY o.created_at DESC, o.id DESC`).all(workshop, kw, kw, kw, kw, kw, keyword);
  res.json(rows.map(o => ({ ...o, remaining_shots: Math.max(0, (Number(o.quantity_needed) || 0) - o.delivered_shots) }))
    .filter(o => o.remaining_shots > 0));
});

// ---- PMC 选项（已用过的 + 外发供应商表里有的 PMC） ----
router.get('/_/pmc-options', (req, res) => {
  const workshop = req.query.workshop || 'B';
  const set = new Set();
  for (const r of db.prepare("SELECT DISTINCT pmc_follow FROM pi_warehouse_orders WHERE workshop=? AND pmc_follow IS NOT NULL AND pmc_follow != ''").all(workshop)) set.add(r.pmc_follow);
  for (const r of db.prepare("SELECT DISTINCT pmc_follow FROM outsource_orders WHERE pmc_follow IS NOT NULL AND pmc_follow != ''").all()) set.add(r.pmc_follow);
  res.json([...set].sort((a, b) => a.localeCompare(b, 'zh')));
});

module.exports = router;
