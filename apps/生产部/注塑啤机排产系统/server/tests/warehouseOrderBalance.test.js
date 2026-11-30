const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paiji-warehouse-balance-'));
process.env.DATA_PATH = dataDir;
const { initDatabase } = require('../db/init');
const db = require('../db/connection');
initDatabase();
const app = express();
app.use(express.json());
app.use('/api/orders', require('../routes/orders'));
app.use('/api/warehouse-orders', require('../routes/warehouseOrders'));
let server, origin;
test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
async function request(route, method = 'GET', body) {
  const response = await fetch(origin + '/api/warehouse-orders' + route, {
    method, headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}
function addOrder(status, workshop = 'A') {
  return Number(db.prepare("INSERT INTO orders(workshop,status,quantity_needed,mold_no) VALUES(?,?,100,'test-mold')").run(workshop, status).lastInsertRowid);
}
async function options(workshop = 'A') {
  return (await request('/_/available-orders?workshop=' + workshop)).body;
}
test('订单按实际送货啤数分批扣减，修改和删除后余额恢复', async () => {
  const pending = addOrder('pending');
  const scheduled = addOrder('scheduled');
  const completed = addOrder('completed');
  const other = addOrder('pending', 'B');
  let list = await options();
  assert.deepEqual(new Set(list.map(x => x.id)), new Set([pending, scheduled, completed]));
  assert.equal(list.find(x => x.id === pending).remaining_shots, 100);
  assert.equal((await request('', 'POST', { workshop: 'A', source_order_id: other, delivery_shots: 1 })).status, 409);
  assert.equal((await request('', 'POST', { workshop: 'A', source_order_id: pending })).status, 400);
  const first = await request('', 'POST', { workshop: 'A', source_order_id: pending, delivery_shots: 40 });
  assert.equal(first.status, 200);
  assert.equal((await options()).find(x => x.id === pending).remaining_shots, 60);
  assert.equal((await request('', 'POST', { workshop: 'A', source_order_id: pending, delivery_shots: 61 })).status, 409);
  const second = await request('', 'POST', { workshop: 'A', source_order_id: pending, delivery_shots: 60 });
  assert.equal(second.status, 200);
  assert.equal((await options()).some(x => x.id === pending), false);
  assert.equal((await request(`/${second.body.id}`, 'PUT', { ...second.body, delivery_shots: 30 })).status, 200);
  assert.equal((await options()).find(x => x.id === pending).remaining_shots, 30);
  assert.equal((await request(`/${first.body.id}`, 'PUT', { ...first.body, delivery_shots: 71 })).status, 409);
  assert.equal((await request(`/${second.body.id}`, 'DELETE')).status, 200);
  assert.equal((await options()).find(x => x.id === pending).remaining_shots, 60);
  await request(`/${first.body.id}/check-in`, 'POST', {});
  assert.equal((await options()).find(x => x.id === pending).remaining_shots, 60);
});
test('并发保存不能超过余额，手填历史单不猜测关联', async () => {
  const id = addOrder('pending', 'C');
  await request('', 'POST', { workshop: 'C', order_no: 'same', mold_no: 'test-mold', delivery_shots: 100 });
  assert.equal((await options('C')).find(x => x.id === id).remaining_shots, 100);
  const results = await Promise.all([1, 2].map(() => request('', 'POST', { workshop: 'C', source_order_id: id, delivery_shots: 60 })));
  assert.deepEqual(results.map(x => x.status).sort(), [200, 409]);
  assert.equal((await options('C')).find(x => x.id === id).remaining_shots, 40);
});

test('已关联的订单不能删除或减到已送数量以下，车间清空须保持整批一致', async () => {
  const spare = addOrder('pending', 'W');
  const id = addOrder('pending', 'W');
  const receipt = await request('', 'POST', { workshop: 'W', source_order_id: id, delivery_shots: 40 });
  assert.equal(receipt.status, 200);
  async function change(path, method, data) {
    const res = await fetch(origin + '/api/orders/' + path, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
    return res.status;
  }
  assert.equal(await change(id, 'PUT', { quantity_needed: 39 }), 409);
  assert.equal(await change(id, 'DELETE'), 409);
  assert.equal(await change('?workshop=W', 'DELETE'), 409);
  assert.deepEqual(new Set((await options('W')).map(row => row.id)), new Set([spare, id]));
  assert.equal(await change(id, 'PUT', { quantity_needed: 40 }), 200);
  assert.equal((await options('W')).some(row => row.id === id), false);
  assert.equal((await request('/' + receipt.body.id, 'DELETE')).status, 200);
  assert.equal(await change('?workshop=W', 'DELETE'), 200);
  assert.deepEqual(await options('W'), []);
});
