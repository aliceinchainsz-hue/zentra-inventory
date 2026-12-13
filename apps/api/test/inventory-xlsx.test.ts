import test from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException } from '@nestjs/common';
import { zipSync, unzipSync, strToU8, strFromU8, Zip, ZipDeflate } from 'fflate';
import { decodeInventoryWorkbook, encodeInventoryWorkbook, WORKBOOK_MAX_EXPANDED } from '../src/inventory-xlsx.js';
import { IMPORT_COLUMNS, csvDocument, parseCsv } from '../src/inventory-operations-input.js';

const NS='http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const OFFICE='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const sample={modelCode:'MODEL-01',name:'Şık "İpek", abiye',brand:'Zentra Inventory',category:'Elbise',sku:'MODEL-01-SIYAH-M',barcode:'0000001234567',color:'Siyah',size:'M',webPrice:'1234.50',webListPrice:'1500',trendyolPrice:'1400',trendyolListPrice:'1700',stock:'12',vatRate:'10',origin:'TR',description:'İlk satır\nİkinci satır & <ayrıntı>\rÜçüncü satır 😃 _x0041_',images:'/images/synthetic.png'};
const csv=(rows:Record<string,string>[]=[sample])=>csvDocument(IMPORT_COLUMNS,rows.map(row=>IMPORT_COLUMNS.map(key=>row[key]??'')));
const original=()=>encodeInventoryWorkbook(csv());
const read=(encoded:string)=>{const result=parseCsv(decodeInventoryWorkbook(encoded).csv);assert.deepEqual(result.errors,[]);return result.rows;};
const entries=()=>unzipSync(Buffer.from(original(),'base64'));
const pack=(files:Record<string,Uint8Array>,level:0|6=6)=>Buffer.from(zipSync(files,{level})).toString('base64');
function altered(name:string,change:(value:string)=>string){const files=entries();files[name]=strToU8(change(strFromU8(files[name])));return pack(files);}
const invalid=(encoded:string)=>assert.throws(()=>decodeInventoryWorkbook(encoded),error=>error instanceof BadRequestException&&error.getStatus()===400);
function cell(encoded:string,reference:string,value:string){const files=unzipSync(Buffer.from(encoded,'base64'));files['xl/worksheets/sheet1.xml']=strToU8(strFromU8(files['xl/worksheets/sheet1.xml']).replace(new RegExp(`<c r="${reference}"[\\s\\S]*?<\\/c>`),value));return pack(files);}
function directory(bytes:Buffer){const end=bytes.length-22;assert.equal(bytes.readUInt32LE(end),0x06054b50);let at=bytes.readUInt32LE(end+16);const values:Array<{at:number;offset:number;name:string}>=[];for(let i=0;i<bytes.readUInt16LE(end+10);i++){const size=bytes.readUInt16LE(at+28),extra=bytes.readUInt16LE(at+30),comment=bytes.readUInt16LE(at+32);values.push({at,offset:bytes.readUInt32LE(at+42),name:bytes.toString('utf8',at+46,at+46+size)});at+=46+size+extra+comment;}return values;}

test('real OOXML archive round-trips all 17 columns, Unicode, quotes, line breaks and leading-zero barcode',()=>{
 const encoded=original(),files=unzipSync(Buffer.from(encoded,'base64'));
 assert.deepEqual(Object.keys(files).sort(),['[Content_Types].xml','_rels/.rels','xl/_rels/workbook.xml.rels','xl/styles.xml','xl/workbook.xml','xl/worksheets/sheet1.xml'].sort());
 assert.equal(Buffer.from(encoded,'base64').readUInt32LE(),0x04034b50);assert.match(strFromU8(files['xl/worksheets/sheet1.xml']),/t="inlineStr"/);
 assert.deepEqual(read(encoded),[sample]);assert.ok(!strFromU8(files['xl/worksheets/sheet1.xml']).includes('<f>'));
 assert.ok(strFromU8(files['xl/worksheets/sheet1.xml']).includes('&#13;'));
});

test('an empty definedNames collection from standard producers is benign; populated named formula remains rejected',()=>{
 assert.deepEqual(read(altered('xl/workbook.xml',value=>value.replace('</workbook>','<definedNames/></workbook>'))),[sample]);
 invalid(altered('xl/workbook.xml',value=>value.replace('</workbook>','<definedNames>unexpected</definedNames></workbook>')));
});

test('string cells cannot become formulas, CSV injection is hardened exactly once',()=>{
 const row={...sample,name:'=HYPERLINK("https://example.invalid","x")',description:'@SUM(1,2)'};
 const output=read(encodeInventoryWorkbook(csv([row])))[0];assert.equal(output.name,"'"+row.name);assert.equal(output.description,"'"+row.description);assert.equal(output.barcode,sample.barcode);
 const files=unzipSync(Buffer.from(encodeInventoryWorkbook(csv([row])),'base64'));assert.ok(!strFromU8(files['xl/worksheets/sheet1.xml']).includes('<f>'));
});

test('standard shared strings, rich text and general numeric cells are read without floating-point rounding',()=>{
 const files=entries();let sheet=strFromU8(files['xl/worksheets/sheet1.xml']);
 sheet=sheet.replace(/<c r="B2"[\s\S]*?<\/c>/,'<c r="B2" t="s"><v>0</v></c>').replace(/<c r="F2"[\s\S]*?<\/c>/,'<c r="F2" t="s"><v>1</v></c>').replace(/<c r="I2"[\s\S]*?<\/c>/,'<c r="I2"><v>1.23450E+3</v></c>').replace(/<c r="M2"[\s\S]*?<\/c>/,'<c r="M2"><v>2E+1</v></c>');
 files['xl/worksheets/sheet1.xml']=strToU8(sheet);files['xl/styles.xml']=strToU8(strFromU8(files['xl/styles.xml']).replace('numFmtId="49"','numFmtId="0"'));
 files['xl/sharedStrings.xml']=strToU8(`<sst xmlns="${NS}" count="2" uniqueCount="2"><si><r><rPr><b/></rPr><t>Şık </t></r><r><t>&amp; renkli</t></r></si><si><t>0000001234567</t></si></sst>`);
 files['xl/_rels/workbook.xml.rels']=strToU8(strFromU8(files['xl/_rels/workbook.xml.rels']).replace('</Relationships>',`<Relationship Id="strings" Type="${OFFICE}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`));
 files['[Content_Types].xml']=strToU8(strFromU8(files['[Content_Types].xml']).replace('</Types>','<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>'));
 const result=read(pack(files))[0];assert.equal(result.name,'Şık & renkli');assert.equal(result.barcode,'0000001234567');assert.equal(result.webPrice,'1234.5');assert.equal(result.stock,'20');
});

test('valid namespace prefixes do not change worksheet meaning',()=>{
 const encoded=altered('xl/worksheets/sheet1.xml',value=>value.replace(/(<\/?)([A-Za-z][A-Za-z0-9]*)(?=[\s/>])/g,'$1x:$2').replace('<x:worksheet ',`<x:worksheet xmlns:x="${NS}" `));assert.deepEqual(read(encoded),[sample]);
});

test('stored ZIP entries and standard streaming data descriptors are supported',()=>{
 assert.deepEqual(read(pack(entries(),0)),[sample]);
 const chunks:Uint8Array[]=[];let finished=false;const zip=new Zip((error,bytes,final)=>{if(error)throw error;chunks.push(bytes);finished=final;});
 for(const[name,data]of Object.entries(entries())){const file=new ZipDeflate(name,{level:6});zip.add(file);file.push(data,true);}zip.end();assert.equal(finished,true);
 assert.deepEqual(read(Buffer.concat(chunks).toString('base64')),[sample]);
});

test('500 data rows import intact; 501 rows are rejected rather than truncated',()=>{
 const rows=Array.from({length:500},(_,i)=>({...sample,modelCode:'MODEL-'+i,sku:'SKU-'+i,barcode:String(i).padStart(13,'0')}));assert.equal(read(encodeInventoryWorkbook(csv(rows))).length,500);
 invalid(encodeInventoryWorkbook(csv([...rows,{...sample,sku:'EXTRA'}])));
});

test('generic exports preserve all metadata/error columns and text values without pretending report columns are importable',()=>{
 const headers=[...IMPORT_COLUMNS,'location','shelf','criticalQuantity','supplier','purchasedOn','unitCost','webEstimatedProfit','trendyolEstimatedProfit'];
 const values=headers.map((name,i)=>name==='barcode'?'000123':i===18?'RAF-ÖZEL':String(i));const encoded=encodeInventoryWorkbook(csvDocument(headers,[values])),xml=strFromU8(unzipSync(Buffer.from(encoded,'base64'))['xl/worksheets/sheet1.xml']);
 assert.match(xml,/<dimension ref="A1:Y2"/);for(const value of ['location','trendyolEstimatedProfit','RAF-ÖZEL','000123'])assert.ok(xml.includes(value));invalid(encoded);
 const errors=encodeInventoryWorkbook(csvDocument(['row','column','message'],[[2,'barcode','Eksik barkod']]));assert.ok(strFromU8(unzipSync(Buffer.from(errors,'base64'))['xl/worksheets/sheet1.xml']).includes('Eksik barkod'));
});

test('report export supports the declared 10000 rows and 64 columns; exceeding either limit fails explicitly',()=>{
 const headers=Array.from({length:25},(_,i)=>'column'+i),rows=Array.from({length:10000},(_,i)=>headers.map((_key,j)=>j===0?'ROW-'+i:''));
 const encoded=encodeInventoryWorkbook(csvDocument(headers,rows)),sheet=strFromU8(unzipSync(Buffer.from(encoded,'base64'))['xl/worksheets/sheet1.xml']);assert.match(sheet,/<dimension ref="A1:Y10001"/);assert.match(sheet,/<row r="10001">/);
 assert.throws(()=>encodeInventoryWorkbook(csvDocument(headers,[...rows,headers.map(()=>'*')])) ,BadRequestException);
 const wide=Array.from({length:64},(_,i)=>'column'+i);assert.match(strFromU8(unzipSync(Buffer.from(encodeInventoryWorkbook(csvDocument(wide,[wide])),'base64'))['xl/worksheets/sheet1.xml']),/<dimension ref="A1:BL2"/);
 assert.throws(()=>encodeInventoryWorkbook(csvDocument([...wide,'tooWide'],[[...wide,'x']])),BadRequestException);
});

test('oversized cells, malformed CSV, duplicate headers and invalid Unicode are rejected on export',()=>{
 assert.throws(()=>encodeInventoryWorkbook(csvDocument(['name'],[['x'.repeat(32768)]])),BadRequestException);
 for(const value of ['"name\nvalue','a,a\n1,2','a,b\n1','a\n"closed"tail'])assert.throws(()=>encodeInventoryWorkbook(value),BadRequestException);
 assert.throws(()=>encodeInventoryWorkbook(csvDocument(['name'],[['\ud800']])),BadRequestException);
});

test('canonical Base64, complete EOCD, CRC and matching local/central headers are mandatory',()=>{
 for(const value of ['',original().slice(0,-1),original()+'AAAA',original().replace(/.$/,'!')])invalid(value);
 const stored=Buffer.from(pack(entries(),0),'base64'),entry=directory(stored).find(value=>value.name==='xl/worksheets/sheet1.xml')!,name=stored.readUInt16LE(entry.offset+26),extra=stored.readUInt16LE(entry.offset+28);stored[entry.offset+30+name+extra+20]^=1;invalid(stored.toString('base64'));
 const disagree=Buffer.from(original(),'base64'),first=directory(disagree)[0];disagree.writeUInt32LE(123,first.offset+22);invalid(disagree.toString('base64'));
});

test('encrypted flags, unsupported compression, symlinks, traversal and duplicate part names are rejected',()=>{
 for(const flag of [1,0x40,0x2000]){const bytes=Buffer.from(original(),'base64'),entry=directory(bytes)[0];bytes.writeUInt16LE(bytes.readUInt16LE(entry.at+8)|flag,entry.at+8);bytes.writeUInt16LE(bytes.readUInt16LE(entry.offset+6)|flag,entry.offset+6);invalid(bytes.toString('base64'));}
 const compressed=Buffer.from(original(),'base64'),c=directory(compressed)[0];compressed.writeUInt16LE(99,c.at+10);compressed.writeUInt16LE(99,c.offset+8);invalid(compressed.toString('base64'));
 const link=Buffer.from(original(),'base64'),l=directory(link)[0];link.writeUInt32LE(0xa1ff0000,l.at+38);invalid(link.toString('base64'));
 for(const path of ['../outside.xml','/xl/evil.xml','xl/../workbook.xml','xl/vbaProject.bin']){const files=entries();files[path]=strToU8('x');invalid(pack(files));}
 const files=entries();files['xl/worksheets/sheet2.xml']=files['xl/worksheets/sheet1.xml'];const duplicate=Buffer.from(pack(files),'base64'),from=Buffer.from('xl/worksheets/sheet2.xml'),to=Buffer.from('xl/worksheets/sheet1.xml');let offset=0;while((offset=duplicate.indexOf(from,offset))>=0){to.copy(duplicate,offset);offset+=from.length;}invalid(duplicate.toString('base64'));
});

test('declared and actual ZIP bombs are bounded before unbounded expansion',()=>{
 const declared=Buffer.from(original(),'base64'),entry=directory(declared)[0];declared.writeUInt32LE(WORKBOOK_MAX_EXPANDED+1,entry.at+24);declared.writeUInt32LE(WORKBOOK_MAX_EXPANDED+1,entry.offset+22);invalid(declared.toString('base64'));
 const files=entries();files['xl/styles.xml']=strToU8('A'.repeat(1024*1024));const forged=Buffer.from(pack(files),'base64'),item=directory(forged).find(value=>value.name==='xl/styles.xml')!;forged.writeUInt32LE(1,item.at+24);forged.writeUInt32LE(1,item.offset+22);invalid(forged.toString('base64'));
 const many=entries();for(let i=1;i<=50;i++)many['xl/theme/theme'+i+'.xml']=strToU8('<x/>');invalid(pack(many));
});

test('XML node budget applies across the entire package and namespace prototypes are not declarations',()=>{
 const files=entries();for(let i=1;i<=16;i++)files['xl/theme/theme'+i+'.xml']=strToU8('<theme>'+('<x/>'.repeat(7000))+'</theme>');invalid(pack(files));
 invalid(altered('xl/worksheets/sheet1.xml',value=>value.replace('<sheetData>','<toString:sheetData>').replace('</sheetData>','</toString:sheetData>')));
 invalid(altered('[Content_Types].xml',value=>value.replace('</Types>','<Default Extension="xml" ContentType="application/xml"/></Types>')));
});

test('DTD, entity expansion, invalid XML characters, CDATA and processing instructions cannot be evaluated',()=>{
 for(const prefix of ['<!DOCTYPE worksheet [<!ENTITY xxe SYSTEM "file:///C:/never-read">]>','<!DOCTYPE worksheet [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;">]>','<?xml-stylesheet href="https://example.invalid"?>'])invalid(altered('xl/worksheets/sheet1.xml',value=>prefix+value.replace(/^<\?xml[^?]*\?>/,'')));
 for(const value of ['&unknown;','&#0;','\u0000','<![CDATA[raw]]>'])invalid(altered('xl/worksheets/sheet1.xml',xml=>xml.replace('MODEL-01',value)));
 invalid(altered('xl/worksheets/sheet1.xml',value=>value.replace('version="1.0"','version="1.1"')));
});

test('cell formulas, macros, external relations and named formulas are rejected even with cached values',()=>{
 invalid(cell(original(),'I2','<c r="I2"><f>1+1</f><v>2</v></c>'));
 invalid(altered('[Content_Types].xml',value=>value.replace('spreadsheetml.sheet.main+xml','ms-excel.sheet.macroEnabled.main+xml')));
 invalid(altered('xl/_rels/workbook.xml.rels',value=>value.replace('</Relationships>',`<Relationship Id="evil" Type="${OFFICE}/externalLink" Target="https://example.invalid" TargetMode="External"/></Relationships>`)));
 invalid(altered('xl/workbook.xml',value=>value.replace('</workbook>','<definedNames><definedName name="hidden">http://example.invalid</definedName></definedNames></workbook>')));
 invalid(altered('xl/worksheets/sheet1.xml',value=>value.replace('</worksheet>','<hyperlinks><hyperlink ref="A2" location="x"/></hyperlinks></worksheet>')));
});

test('ambiguous sheets, duplicate cells, gaps, undefined shared strings and unsupported numeric formats are rejected',()=>{
 invalid(altered('xl/workbook.xml',value=>value.replace('</sheets>','<sheet name="Other" sheetId="2" r:id="other"/></sheets>')));
 invalid(altered('xl/workbook.xml',value=>value.replace('sheetId="1"','sheetId="1" state="hidden"')));
 invalid(altered('xl/worksheets/sheet1.xml',value=>value.replace('<c r="B2"','<c r="A2"')));
 invalid(altered('xl/worksheets/sheet1.xml',value=>value.replace('<row r="2">','<row r="3">')));
 invalid(cell(original(),'F2','<c r="F2" t="s"><v>99999</v></c>'));
 invalid(cell(original(),'I2','<c r="I2" t="b"><v>1</v></c>'));
 invalid(cell(original(),'I2','<c r="I2" s="999"><v>123</v></c>'));
 const date=unzipSync(Buffer.from(cell(original(),'I2','<c r="I2"><v>45209</v></c>'),'base64'));date['xl/styles.xml']=strToU8(strFromU8(date['xl/styles.xml']).replace('numFmtId="49"','numFmtId="14"'));invalid(pack(date));
});

test('missing required columns, unknown columns and header-only files cannot masquerade as importable products',()=>{
 invalid(encodeInventoryWorkbook(csvDocument(['name','barcode'],[['Incomplete','0001']])));
 invalid(encodeInventoryWorkbook(csvDocument(IMPORT_COLUMNS,[])));
 const unknown=[...IMPORT_COLUMNS,'unknown'];invalid(encodeInventoryWorkbook(csvDocument(unknown,[[...IMPORT_COLUMNS.map(key=>sample[key]),'x']])));
});
