import test from 'node:test';
import assert from 'node:assert/strict';
import {planManagedOrderLine,type ManagedPrior} from '../src/managed-orders.js';
import type {NormalizedOrderPackage,NormalizedOrderLine} from '../src/orders.js';
const pkg=(time=1000):NormalizedOrderPackage=>({sellerId:'123',orderNumber:'synthetic-order',packageId:'synthetic-package',status:'Created',lastModifiedAt:time,orderDate:900,createdBy:'order-creation',originPackageIds:[],lines:[]});
const line=(status='Created',quantity=1):NormalizedOrderLine=>({lineId:'line-1',barcode:'ZI-00000000000040008000000000000001',quantity,status,unitPriceCents:10000});
const prior=(status='Created',held=1,fulfilled=0):ManagedPrior=>({status,held,fulfilled,quantity:1,modified:1000,barcode:line().barcode!});
test('shared stock 2 -> one created order reserves one; shipment consumes the hold exactly once',()=>{
 const created=planManagedOrderLine(line(),pkg(),null,{balance:2,reserved:0});assert.deepEqual(created,{held:1,fulfilled:0,balanceDelta:0,reservedDelta:1,review:null,stale:false});
 assert.equal(2-created.reservedDelta,1);
 const shipped=planManagedOrderLine(line('Shipped'),pkg(2000),prior(),{balance:2,reserved:1});assert.equal(shipped.balanceDelta,-1);assert.equal(shipped.reservedDelta,-1);assert.equal(shipped.held,0);assert.equal(shipped.fulfilled,1);
 const duplicate=planManagedOrderLine(line('Shipped'),pkg(3000),prior('Shipped',0,1),{balance:1,reserved:0});assert.equal(duplicate.balanceDelta,0);assert.equal(duplicate.reservedDelta,0);
});
test('awaiting, created and picking are a single canonical reservation',()=>{for(const status of ['Awaiting','Created','Picking','Invoiced']){const plan=planManagedOrderLine(line(status),pkg(2000),prior(),{balance:2,reserved:1});assert.equal(plan.reservedDelta,0);assert.equal(plan.balanceDelta,0);assert.equal(plan.held,1);}});
test('cancellation releases the reservation, never adds physical stock twice',()=>{
 const result=planManagedOrderLine(line('Cancelled'),pkg(2000),prior(),{balance:2,reserved:1});assert.equal(result.reservedDelta,-1);assert.equal(result.balanceDelta,0);
 const duplicate=planManagedOrderLine(line('Cancelled'),pkg(3000),prior('Cancelled',0),{balance:2,reserved:0});assert.equal(duplicate.reservedDelta,0);assert.equal(duplicate.balanceDelta,0);
});
test('returned or cancelled after shipment requires inspection and does not restock',()=>{for(const status of ['Returned','Cancelled']){const result=planManagedOrderLine(line(status),pkg(2000),prior('Shipped',0,1),{balance:1,reserved:0});assert.equal(result.balanceDelta,0);assert.equal(result.reservedDelta,0);assert.equal(result.review,'cancellation_or_package_review');}});
test('stale, timestamp conflicts, identity change and package lineage do not add a second hold',()=>{
 assert.equal(planManagedOrderLine(line(),pkg(999),prior(),{balance:2,reserved:1}).stale,true);
 assert.equal(planManagedOrderLine(line('Shipped'),pkg(),prior(),{balance:2,reserved:1}).review,'conflicting_order_snapshot');
 assert.equal(planManagedOrderLine({...line(),barcode:'OTHER'},pkg(2000),prior(),{balance:2,reserved:1}).review,'order_line_identity_changed');
 assert.equal(planManagedOrderLine(line(),{...pkg(),createdBy:'split',originPackageIds:['original']},null,{balance:2,reserved:0}).review,'package_lineage_review');
});
test('external oversell cannot make physical balance negative; terminal event cannot reopen stock',()=>{
 const shortage=planManagedOrderLine(line('Shipped',3),pkg(2000),null,{balance:2,reserved:0});assert.equal(shortage.balanceDelta,0);assert.equal(shortage.review,'trendyol_sale_stock_shortfall');assert.equal(shortage.held,3);
 assert.equal(planManagedOrderLine(line('Created'),pkg(2000),prior('Cancelled',0),{balance:2,reserved:0}).review,'terminal_order_reopened');
});
