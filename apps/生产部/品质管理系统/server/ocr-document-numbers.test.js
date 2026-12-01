'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const test=require('node:test');
const source=fs.readFileSync(path.join(__dirname,'server.js'),'utf8');
const block=source.slice(source.indexOf('const OCR_READ_PROMPT ='),source.indexOf('/* ── 记录表列顺序'));
function runtime(responses=[]) {
  let calls=0;
  const ctx=vm.createContext({AI:{ready:true,baseURL:'https://synthetic.invalid/v1',apiKey:'synthetic',ocrModel:'synthetic'},
    console:{warn(){}},setTimeout:fn=>fn(),AbortSignal,fetch:async()=>{
      calls++;assert.ok(responses.length,'unexpected model request');
      return{status:200,text:async()=>JSON.stringify({choices:[{finish_reason:'stop',message:{content:responses.shift()}}]})};
    }});
  vm.runInContext(block+';this.actual={parseDeliveryNote,_explicitOcrHeaders,aiVisionExtract};',ctx);
  const plain=x=>JSON.parse(JSON.stringify(x));
  return{parse:text=>plain(ctx.actual.parseDeliveryNote(text)),headers:text=>plain(ctx.actual._explicitOcrHeaders(text)),
    extract:async()=>plain(await ctx.actual.aiVisionExtract('data:image/png;base64,c3ludGhldGlj')),calls:()=>calls};
}
const goods='|序号|产品名称|物料编号|数量/KG|累计/KG|备注|\n|1|合成轻泥甲|系列-TEST|80|80|20KG*4箱|\n|2|合成轻泥乙|系列-TEST|100|100|20KG*5箱|';
const countedGoods='|货号|品名|数量|单位|\n|SKU-001|合成甲零件|80|PCS|\n|SKU-002|合成乙零件|100|PCS|';
const prefix='合成供应商有限公司\n日期：2026-11-12\n客户订单\n编号PO.NO: PO2026/S019\n';
const delivery='送货单号\nNO: 20261112HD0123\n';
test('a customer PO.NO preceding the bilingual delivery number keeps the two identities separate through extraction',async()=>{
  const raw=prefix+delivery+goods,r=runtime([raw]);
  const fields=r.parse(raw),extracted=await r.extract();
  assert.equal(fields.deliveryNo,'20261112HD0123'); assert.equal(fields.orderNo,'PO2026/S019');
  assert.equal(fields.items.length,2); assert.deepEqual(fields.items.map(i=>i.qty),['80','100']);
  assert.equal(extracted.fields.deliveryNo,fields.deliveryNo); assert.equal(extracted.fields.orderNo,fields.orderNo);
  assert.equal(extracted.rawText,raw); assert.equal(r.calls(),1);
});
for(const label of ['PO.NO','PO NO','PO No.','P.O. NO.','P.O.NO','PO','PURCHASE ORDER NO.','订单号','訂單編號','客户订单编号','订单号(PO#)','PO#','PO号']) {
  test('order label '+label+' cannot supply delivery identity',()=>{
    const fields=runtime().parse(label+': PO2026/S019\n'+goods);
    assert.equal(fields.orderNo,'PO2026/S019'); assert.equal(fields.deliveryNo,'');
  });
}
for(const label of ['送货单号\nNO:','送貨單號\nNO.:','送货单号：','送貨單編號：','发货单编号：','DELIVERY NOTE NO:','D.O.No.:']) {
  test('explicit delivery label '+JSON.stringify(label)+' wins over earlier generic NO and PO text',()=>{
    const fields=runtime().parse('NO: OLD-9999\n'+prefix+label+' 20261112HD0123\n'+goods);
    assert.equal(fields.deliveryNo,'20261112HD0123'); assert.equal(fields.orderNo,'PO2026/S019');
  });
}
test('two explicit conflicting delivery numbers stay blank instead of falling back to the PO or another bare number',()=>{
  const fields=runtime().parse(prefix+'送货单号: DN-1111\n发货单号: DN-2222\n888888\n'+goods);
  assert.equal(fields.deliveryNo,''); assert.equal(fields.orderNo,'PO2026/S019');
});
test('an isolated numeric customer order on its next line is not an unlabeled delivery number',()=>{
  const fields=runtime().parse('客户订单号\n123456\n'+goods);
  assert.equal(fields.orderNo,'123456'); assert.equal(fields.deliveryNo,'');
});
test('a missing delivery number never copies a customer PO, including split PO labels',()=>{
  for(const label of ['PO\nNO:', '客户订单\n编号PO.NO:']) {
    const fields=runtime().parse(label+' PO2026/S019\n送货单号\nNO:\n'+goods);
    assert.equal(fields.orderNo,'PO2026/S019'); assert.equal(fields.deliveryNo,'');
  }
});
test('supplemental headers use the same explicit bilingual classification and ignore order numbers',()=>{
  const r=runtime(),fields=r.headers(prefix+delivery);
  assert.equal(fields.deliveryNo,'20261112HD0123');
  assert.equal(r.headers(prefix).deliveryNo,'');
  assert.equal(r.headers('NO: 20261112HD0123').deliveryNo,'','bare NO alone is not explicit supplemental evidence');
  assert.equal(r.headers(prefix+goods+'\n'+delivery).deliveryNo,'','a table body is not a header');
});

test('optional bilingual header recovery fills delivery identity without copying or replacing the original PO',async()=>{
  const raw='客户订单\n编号PO.NO: PO2026/S019\n'+countedGoods;
  const r=runtime([raw,'合成供应商有限公司\n日期：2026-11-12\n客户订单\n编号PO.NO: OTHER-1234\n'+delivery]);
  const result=await r.extract();
  assert.equal(result.fields.orderNo,'PO2026/S019'); assert.equal(result.fields.deliveryNo,'20261112HD0123');
  assert.equal(result.rawText,raw); assert.equal(result.fields.items.length,2); assert.equal(r.calls(),2);
});

test('weight quantities still require manual confirmation and do not trigger optional header recovery',async()=>{
  const raw='客户订单\n编号PO.NO: PO2026/S019\n'+goods;
  const r=runtime([raw,'合成供应商有限公司\n日期：2026-11-12\n'+delivery]);
  const result=await r.extract();
  assert.equal(r.calls(),1); assert.equal(result.needsManualReview,true);
  assert.equal(result.fields.orderNo,'PO2026/S019'); assert.equal(result.fields.deliveryNo,'');
  assert.equal(result.rawText,raw); assert.equal(result.fields.items.length,2);
  assert.deepEqual(result.fields.items.map(i=>[i.qty,i.unit,i.quantityNeedsReview]),[['80','KG',true],['100','KG',true]]);
});

for(const [kind,table] of [['counted',countedGoods],['weight',goods]]) {
  test(kind+' delivery conflict preserves all primary rows and cannot be filled from a later one-number header',async()=>{
    const raw=prefix+'送货单号: DN-1111\n发货单号: DN-2222\n'+table;
    const r=runtime([raw,'合成供应商有限公司\n日期：2026-11-12\n送货单号: DN-1111']);
    const initial=r.parse(raw),result=await r.extract();
    assert.equal(result.fields.deliveryNo,''); assert.equal(result.fields.orderNo,'PO2026/S019');
    assert.equal(result.fields.manualReviewRequired,true); assert.equal(result.needsManualReview,true);
    assert.equal(result.rawText,raw); assert.deepEqual(result.fields.items,initial.items);
    assert.equal(result.fields.items.length,2); assert.equal(r.calls(),1);
  });
}

test('explicit corrected source text is reparsed afresh without carrying the previous delivery conflict',()=>{
  const r=runtime(),conflicting=prefix+'送货单号: DN-1111\n发货单号: DN-2222\n'+countedGoods;
  const before=r.parse(conflicting); assert.equal(before.deliveryNo,''); assert.equal(before.manualReviewRequired,true);
  const corrected=r.parse(conflicting.replace('发货单号: DN-2222\n',''));
  assert.equal(corrected.deliveryNo,'DN-1111'); assert.equal(corrected.orderNo,'PO2026/S019');
  assert.equal(corrected.manualReviewRequired,undefined); assert.deepEqual(corrected.items,before.items);
  assert.equal(r.calls(),0,'Manual source parsing does not invoke a model');
});

const checkedWeights='合成供应商有限公司\n客户订单编号PO.NO: PO2026/S024\n送货单号：DN-WEIGHT-0024\n日期：2026-12-01\n'+
 '|序号|产品名称|物料编号|数量/KG|累计/KG|备注|\n'+
 '|1|合成软陶片甲|合成系列-Sky Castle|2.2√|8.0|2.2KG*1袋(备品0.2KG)|\n'+
 '|2|合成软陶片乙|合成系列-Sky Castle|3.8√|8.0|2.5KG*1袋+1.38KG*1袋|\n'+
 '|3|合成软陶片丙|合成系列-Sky Castle|1.0√|7.5|1KG*1袋|\n'+
 '|4|合成软陶片丁|合成系列-Sky Castle|15.0√|15.0|2.5KG*6袋|';
test('trailing checkmarks in exact weight quantity cells do not erase product identity or borrow accumulated weights',async()=>{
 const r=runtime([checkedWeights]),result=await r.extract(),fields=result.fields;
 assert.equal(r.calls(),1);assert.equal(result.rawText,checkedWeights);assert.equal(fields.orderNo,'PO2026/S024');assert.equal(fields.deliveryNo,'DN-WEIGHT-0024');
 assert.equal(fields.items.length,4);assert.deepEqual(fields.items.map(i=>[i.productNo,i.productName,i.qty,i.unit,i.quantityNeedsReview]),[
  ['合成系列-Sky Castle','合成软陶片甲','2.2','KG',true],['合成系列-Sky Castle','合成软陶片乙','3.8','KG',true],
  ['合成系列-Sky Castle','合成软陶片丙','1.0','KG',true],['合成系列-Sky Castle','合成软陶片丁','15.0','KG',true],
 ]);
 assert.equal(fields.items[0].sourceRemark,'2.2KG*1袋(备品0.2KG)');assert.equal(fields.items[1].sourceRemark,'2.5KG*1袋+1.38KG*1袋');
 assert.equal(fields.manualReviewRequired,true);assert.equal(result.needsManualReview,true);
});
for(const mark of ['√','✓','✔','✔️'])test('weight quantity accepts only one trailing check annotation: '+mark,()=>{
 const fields=runtime().parse(checkedWeights.replace('2.2√','2.2 '+mark));assert.equal(fields.items[0].qty,'2.2');assert.equal(fields.items[0].productName,'合成软陶片甲');
});
test('unknown marks, missing weight values and multiple decimal separators still require row review',()=>{
 for(const value of ['√','2.2?','2√.2','√2.2','2.2√√','1.2.3√','2.2×']) {
  const fields=runtime().parse(checkedWeights.replace('2.2√',value));assert.equal(fields.items[0].productNo,'',value);assert.equal(fields.items[0].qty,'',value);assert.equal(fields.items[0].quantityNeedsReview,true,value);
 }
});

test('checked weight column values flow into forms and save decimals directly without using cumulative or packaging values',async()=>{
 const app=path.join(__dirname,'..'),front=fs.readFileSync(path.join(app,'frontend-ocr-rotation.test.js'),'utf8'),end=front.indexOf("test('manual rotations");
 const context={require,__dirname:app,Buffer,AbortController,setImmediate,console};vm.runInNewContext(front.slice(0,end)+';this.make=fixture;',context);
 const fields=runtime().parse(checkedWeights),x=context.make();x.upload();x.responses.push({ok:true,fields,rawText:checkedWeights,needsManualReview:true});x.b.ctx.openAddModal();
 await x.b.ctx.startOcr();x.b.ctx.getSupplierOptions=()=>['合成供应商有限公司'];x.b.ctx.applyOcrToForm();
 assert.equal(x.b.ctx.__qcAiResult.items.length,4);assert.match(x.b.elements.get('ocrItemsPreview').innerHTML,/合成软陶片甲/);
 for(const [index,quantity]of ['2.2','3.8','1.0','15.0'].entries()) {
  assert.equal(x.b.elements.get('f_qty').value,quantity);assert.equal(x.b.elements.get('f_qty').step,'any');
  assert.doesNotMatch(x.b.elements.get('f_qty').value,/[√✓✔]/);assert.match(x.b.elements.get('f_remark').value,new RegExp(quantity+' KG'));
  assert.equal(x.b.ctx.saveRecord({continueEntry:index<3}),true,JSON.stringify(x.b.messages));
 }
 assert.deepEqual(JSON.parse(JSON.stringify(x.b.json('state.records.map(r=>r.qty)'))),[2.2,3.8,1,15]);
 assert.match(x.b.json('state.records')[0].remark,/备品0.2KG/);assert.match(x.b.json('state.records')[1].remark,/1.38KG/);
 const first=x.b.json('state.records')[0];x.b.ctx.openEditModal(first.id);assert.equal(x.b.elements.get('f_qty').value,'2.2');
 x.b.elements.get('f_qty').value='2.25';assert.equal(x.b.ctx.saveRecord(),true,JSON.stringify(x.b.messages));
 assert.equal(x.b.json('state.records.find(r=>r.id==='+first.id+')').qty,2.25);
 x.b.ctx.openAddModal();assert.notEqual(x.b.elements.get('f_qty').dataset.ocrDecimalQuantity,'1');
 x.b.ctx._markOcrQuantity('2.2','PCS',true);assert.equal(x.b.elements.get('f_qty').dataset.ocrNeedsReview,'1');
});
test('a single verified weight item uses the same decimal form path while malformed edits remain blocked',async()=>{
 const app=path.join(__dirname,'..'),front=fs.readFileSync(path.join(app,'frontend-ocr-rotation.test.js'),'utf8'),end=front.indexOf("test('manual rotations");
 const context={require,__dirname:app,Buffer,AbortController,setImmediate,console};vm.runInNewContext(front.slice(0,end)+';this.make=fixture;',context);
 const x=context.make(),fields=runtime().parse(checkedWeights);fields.items=fields.items.slice(0,1);x.upload();x.responses.push({ok:true,fields,rawText:checkedWeights,needsManualReview:true});x.b.ctx.openAddModal();
 await x.b.ctx.startOcr();x.b.ctx.getSupplierOptions=()=>['合成供应商有限公司'];x.b.ctx.applyOcrToForm();
 assert.equal(x.b.elements.get('f_qty').value,'2.2');assert.equal(x.b.elements.get('f_qty').dataset.ocrNeedsReview,'');
 for(const invalid of ['', '2.2√','1.2.3','-2','1e3']) {x.b.elements.get('f_qty').value=invalid;assert.equal(x.b.ctx.saveRecord(),false,invalid);assert.equal(x.b.json('state.records').length,0);}
 x.b.elements.get('f_qty').value='0.650';assert.equal(x.b.ctx.saveRecord(),true,JSON.stringify(x.b.messages));assert.equal(x.b.json('state.records')[0].qty,0.65);
});

test('saved fractional KG uses the same AQL band as the inspection report', async () => {
 const app=path.join(__dirname,'..'),front=fs.readFileSync(path.join(app,'frontend-ocr-rotation.test.js'),'utf8');
 const context={require,__dirname:app,Buffer,AbortController,setImmediate,console};
 vm.runInNewContext(front.slice(0,front.indexOf("test('manual rotations"))+';this.make=fixture;',context);
 for (const [qty,sample] of [['0.65',2],['8.5',3],['15.1',5]]) {
  const x=context.make(),fields=runtime().parse(checkedWeights.replace('2.2√',qty+'√'));
  fields.items=fields.items.slice(0,1);
  x.upload();x.responses.push({ok:true,fields,rawText:checkedWeights,needsManualReview:true});x.b.ctx.openAddModal();
  await x.b.ctx.startOcr();x.b.ctx.getSupplierOptions=()=>['合成供应商有限公司'];x.b.ctx.applyOcrToForm();
  assert.equal(x.b.ctx.saveRecord(),true);
  assert.equal(x.b.json('state.records')[0].sampleQty,sample);
  assert.equal(x.b.json('state.records')[0].qty,Number(qty));
 }
});
