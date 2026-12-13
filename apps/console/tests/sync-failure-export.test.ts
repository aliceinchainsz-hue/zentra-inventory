import test from 'node:test';
import assert from 'node:assert/strict';
import {REPORT_STATUSES,reportSelection,failurePicker,failureDownload,failureReportBlob} from '../lib/sync-failure-export.ts';
const companyId='a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd',actorId='00000000-0000-4000-8000-000000000099',one='00000000-0000-4000-8000-000000000001',two='00000000-0000-4000-8000-000000000002';
const owner={companyId,actorId,asOf:'2026-10-25T22:00:00.000Z',source:'stored_queue_snapshot',providerContacted:false};
const counts={FAILED:0,PARTIAL_FAILED:0,BLOCKED:0,UNKNOWN:1,MANUAL_REVIEW:0,SAFETY_STOPPED:0};
const picker={...owner,total:1,items:[{id:one,kind:'publish',status:'UNKNOWN',statusLabel:'Dış sonuç belirsiz',modelCode:'M1',productName:'Synthetic dress',sku:'SKU1',barcode:'000001'}],hasMore:false,selectionLimit:300,reportLimit:10000};
const file={...owner,selection:{mode:'selected',jobIds:[one]},format:'csv',filename:'zentra-sync-issues.csv',rows:1,rowUnit:'sync_job',counts,recordsChanged:false,formulaCellsEscaped:true,csv:'\uFEFF"status"\r\n"UNKNOWN"\r\n'};

test('read-only export selection is canonical exact and rejects duplicate/malformed/over-cap selections',()=>{
 assert.deepEqual(reportSelection('selected',[two.toUpperCase(),one]),{mode:'selected',jobIds:[one,two]});assert.deepEqual(reportSelection('all-failed',[one]),{mode:'all-failed'});
 for(const ids of [[],[one,one.toUpperCase()],['not-id'],Array(301).fill(one)])assert.throws(()=>reportSelection('selected',ids));
});
test('picker rejects another actor/company, untrusted provider responses, duplicate jobs and inaccurate totals',()=>{
 assert.equal(failurePicker(picker,companyId,actorId).items[0].barcode,'000001');
 for(const changes of [{companyId:one},{actorId:one},{providerContacted:true},{source:'provider_response'},{total:0},{total:2},{items:[...picker.items,...picker.items],total:2},{items:[{...picker.items[0],status:'SUCCEEDED'}]},{items:[{...picker.items[0],modelCode:'bad\u0000text'}]},{asOf:'invalid'}])assert.throws(()=>failurePicker({...picker,...changes},companyId,actorId));
 assert.equal(failurePicker({...picker,total:10001,hasMore:true},companyId,actorId).total,10001);
});
test('CSV download is bound to exact owner/selection, honest counts and read-only report metadata',async()=>{
 const selected=reportSelection('selected',[one]),result=failureDownload(file,companyId,actorId,selected,'csv');assert.equal(result.counts.UNKNOWN,1);const blob=failureReportBlob(result);assert.equal(blob.type,'text/csv;charset=utf-8');assert.ok((await blob.text()).includes('UNKNOWN'));
 for(const changes of [{actorId:two},{companyId:two},{rows:2},{selection:{mode:'all-failed'}},{selection:{mode:'selected',jobIds:[two]}},{recordsChanged:true},{formulaCellsEscaped:false},{rowUnit:'product'},{counts:{...counts,FAILED:1}},{counts:{...counts,EXTRA:0}},{filename:'../../private.csv'},{csv:'no BOM'},{format:'xlsx'}])assert.throws(()=>failureDownload({...file,...changes},companyId,actorId,selected,'csv'));
});
test('XLSX files require bounded canonical base64 and ZIP identity; wrong file format cannot trigger a download',async()=>{
 const base64=Buffer.from([80,75,3,4,0,0,0,0]).toString('base64'),selected=reportSelection('selected',[one]);const valid={...file,format:'xlsx',filename:'zentra-sync-issues.xlsx',csv:undefined,base64},result=failureDownload(valid,companyId,actorId,selected,'xlsx');assert.equal(failureReportBlob(result).type,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
 for(const value of ['bad','UEsD<script>','UEsD'+('A'.repeat(12_000_000))])assert.throws(()=>failureDownload({...valid,base64:value},companyId,actorId,selected,'xlsx'));assert.throws(()=>failureReportBlob({...result,base64:Buffer.from('not a zip').toString('base64')}));
});
test('empty all-problem report is valid and uncertain classifications remain separate',()=>{
 const all=reportSelection('all-failed'),zero=Object.fromEntries(REPORT_STATUSES.map(status=>[status,0]));assert.equal(failureDownload({...file,selection:all,rows:0,counts:zero},companyId,actorId,all,'csv').rows,0);assert.throws(()=>failureDownload({...file,selection:all,rows:10001,counts:{...counts,UNKNOWN:10001}},companyId,actorId,all,'csv'));
});
