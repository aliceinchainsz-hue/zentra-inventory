import { BadRequestException } from '@nestjs/common';
import { inflateRawSync } from 'node:zlib';
import { zipSync, strToU8 } from 'fflate';
import { IMPORT_COLUMNS, parseCsv, csvDocument } from './inventory-operations-input.js';

export const WORKBOOK_MAX_COMPRESSED=4*1024*1024;
export const WORKBOOK_MAX_EXPANDED=8*1024*1024;
export const WORKBOOK_EXPORT_MAX_EXPANDED=32*1024*1024;
export const WORKBOOK_EXPORT_MAX_COMPRESSED=8*1024*1024;
const MAX_ENTRIES=50,MAX_ROWS=501,MAX_COLUMNS=IMPORT_COLUMNS.length,MAX_CELL=32767;
const SHEET='http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const OFFICE='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE='http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT='http://schemas.openxmlformats.org/package/2006/content-types';
const XML='http://www.w3.org/XML/1998/namespace';
const invalid=(message:string)=>new BadRequestException({code:'INVENTORY_WORKBOOK_INVALID',message});
function check(value:unknown,message:string):asserts value{if(!value)throw invalid(message);}
const crcTable=Array.from({length:256},(_,n)=>{let c=n;for(let i=0;i<8;i++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
const crc32=(bytes:Uint8Array)=>{let c=0xffffffff;for(const byte of bytes)c=crcTable[(c^byte)&255]^(c>>>8);return(c^0xffffffff)>>>0;};
type Entry={name:string;flags:number;method:number;crc:number;size:number;compressed:number;offset:number;start:number;end:number};
const allowedPart=(name:string)=>/^(?:\[Content_Types\]\.xml|_rels\/\.rels|xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|theme\/theme[1-9][0-9]*\.xml|worksheets\/sheet[1-9][0-9]*\.xml)|docProps\/(?:core|app)\.xml)$/.test(name);
function extraFields(bytes:Buffer,start:number,length:number){
 const end=start+length;check(end<=bytes.length,'ZIP ek alanı tamamlanmamış.');
 while(start<end){check(start+4<=end,'ZIP ek alanı geçersiz.');const kind=bytes.readUInt16LE(start),size=bytes.readUInt16LE(start+2);start+=4;check(start+size<=end&&[0x000a,0x5455,0x5855].includes(kind),'ZIP64 veya desteklenmeyen ZIP ek alanı.');start+=size;}
}

/** Validate the central AND local directory before bounded decompression. */
function archive(base64:string):Map<string,string>{
 check(typeof base64==='string'&&base64.length>0&&base64.length%4===0&&base64.length<=Math.ceil(WORKBOOK_MAX_COMPRESSED/3)*4&&/^[A-Za-z0-9+/]*={0,2}$/.test(base64),'XLSX dosyası en fazla 4 MB ve geçerli Base64 olmalı.');
 const bytes=Buffer.from(base64,'base64');check(bytes.length<=WORKBOOK_MAX_COMPRESSED&&bytes.toString('base64')===base64&&bytes.length>=22,'XLSX dosyası veya boyutu geçersiz.');
 const ends:number[]=[];for(let at=bytes.length-22;at>=Math.max(0,bytes.length-65557);at--)if(bytes.readUInt32LE(at)===0x06054b50&&at+22+bytes.readUInt16LE(at+20)===bytes.length)ends.push(at);
 check(ends.length===1,'Tek bir tamamlanmış ZIP dizini gerekli.');const end=ends[0];
 const count=bytes.readUInt16LE(end+10),directorySize=bytes.readUInt32LE(end+12),directory=bytes.readUInt32LE(end+16);
 check(bytes.readUInt16LE(end+4)===0&&bytes.readUInt16LE(end+6)===0&&bytes.readUInt16LE(end+8)===count&&count>0&&count<=MAX_ENTRIES&&directory+directorySize===end,'Bölünmüş/ZIP64 veya aşırı parçalı Excel dosyası desteklenmiyor.');
 const entries:Entry[]=[],names=new Set<string>();let at=directory,total=0;
 for(let i=0;i<count;i++){
  check(at+46<=end&&bytes.readUInt32LE(at)===0x02014b50,'ZIP dizini bozuk.');
  const flags=bytes.readUInt16LE(at+8),method=bytes.readUInt16LE(at+10),crc=bytes.readUInt32LE(at+16),compressed=bytes.readUInt32LE(at+20),size=bytes.readUInt32LE(at+24),nameSize=bytes.readUInt16LE(at+28),extra=bytes.readUInt16LE(at+30),comment=bytes.readUInt16LE(at+32),offset=bytes.readUInt32LE(at+42);
  check(nameSize>0&&nameSize<=200&&extra<=1024&&comment<=1024&&at+46+nameSize+extra+comment<=end,'ZIP parça başlığı geçersiz.');
  check((flags&~0x080e)===0&&[0,8].includes(method)&&!(method===0&&(flags&8)),'Şifreli veya desteklenmeyen ZIP sıkıştırması.');
  check(bytes.readUInt16LE(at+34)===0&&size!==0xffffffff&&compressed!==0xffffffff&&offset!==0xffffffff,'ZIP64/bölünmüş dosya desteklenmiyor.');
  const mode=bytes.readUInt32LE(at+38)>>>16;check((mode&0xf000)!==0xa000&&(mode&0xf000)!==0x4000,'Bağlantılı veya dizin ZIP girdisi kabul edilmez.');
  const name=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(at+46,at+46+nameSize));
  check(allowedPart(name)&&!names.has(name.toLowerCase()),'Tekrarlı, güvensiz veya desteklenmeyen Excel parçası.');names.add(name.toLowerCase());
  extraFields(bytes,at+46+nameSize,extra);total+=size;check(size<=WORKBOOK_MAX_EXPANDED&&total<=WORKBOOK_MAX_EXPANDED&&compressed<=WORKBOOK_MAX_COMPRESSED,'Excel açılmış dosya boyutu en fazla 8 MB olabilir.');
  entries.push({name,flags,method,crc,size,compressed,offset,start:0,end:0});at+=46+nameSize+extra+comment;
 }
 check(at===end,'ZIP dizininde açıklanmayan veri var.');entries.sort((a,b)=>a.offset-b.offset);check(entries[0].offset===0,'ZIP ön eki desteklenmiyor.');
 for(let i=0;i<entries.length;i++){
  const entry=entries[i],offset=entry.offset,next=entries[i+1]?.offset??directory;
  check(offset+30<=directory&&bytes.readUInt32LE(offset)===0x04034b50,'ZIP yerel başlığı bozuk.');
  const nameSize=bytes.readUInt16LE(offset+26),extra=bytes.readUInt16LE(offset+28);
  check(bytes.readUInt16LE(offset+6)===entry.flags&&bytes.readUInt16LE(offset+8)===entry.method&&nameSize>0&&offset+30+nameSize+extra<=directory,'ZIP başlıkları uyuşmuyor.');
  check(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(offset+30,offset+30+nameSize))===entry.name,'ZIP parça adı uyuşmuyor.');extraFields(bytes,offset+30+nameSize,extra);
  const localCrc=bytes.readUInt32LE(offset+14),localCompressed=bytes.readUInt32LE(offset+18),localSize=bytes.readUInt32LE(offset+22);
  check((entry.flags&8)?[0,entry.crc].includes(localCrc)&&[0,entry.compressed].includes(localCompressed)&&[0,entry.size].includes(localSize):localCrc===entry.crc&&localCompressed===entry.compressed&&localSize===entry.size,'ZIP boyut veya CRC başlıkları uyuşmuyor.');
  entry.start=offset+30+nameSize+extra;entry.end=entry.start+entry.compressed;check(entry.end<=next,'ZIP parçaları çakışıyor.');let blockEnd=entry.end;
  if(entry.flags&8){if(blockEnd+4<=next&&bytes.readUInt32LE(blockEnd)===0x08074b50)blockEnd+=4;check(blockEnd+12===next&&bytes.readUInt32LE(blockEnd)===entry.crc&&bytes.readUInt32LE(blockEnd+4)===entry.compressed&&bytes.readUInt32LE(blockEnd+8)===entry.size,'ZIP veri tanımlayıcısı geçersiz.');blockEnd+=12;}
  check(blockEnd===next,'ZIP içinde açıklanmayan veya gizlenmiş parça var.');
 }
 const parts=new Map<string,string>();
 for(const entry of entries){
  let data:Buffer;if(entry.method===0)data=bytes.subarray(entry.start,entry.end);else{
   const result=inflateRawSync(bytes.subarray(entry.start,entry.end),{maxOutputLength:Math.max(1,entry.size),info:true})as unknown as{buffer:Buffer;engine:{bytesWritten:number}};
   check(result.engine.bytesWritten===entry.compressed,'Sıkıştırılmış parçada fazla veri var.');data=result.buffer;
  }
  check(data.length===entry.size&&crc32(data)===entry.crc,'Excel parçasının boyut veya CRC doğrulaması başarısız.');
  parts.set(entry.name,new TextDecoder('utf-8',{fatal:true}).decode(data));
 }
 return parts;
}

type Node={name:string;ns:string;attrs:Record<string,string>;namespaces:Record<string,string>;children:Node[];text:string};
function entity(value:string):string{
 check(!/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(value),'XML varlığı desteklenmiyor.');
 return value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g,(_all,code:string)=>{
  const known:Record<string,string>={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"};if(known[code])return known[code];
  const point=code.startsWith('#x')?parseInt(code.slice(2),16):Number(code.slice(1));check(Number.isSafeInteger(point)&&(point===9||point===10||point===13||point>=0x20&&point<=0xd7ff||point>=0xe000&&point<=0xfffd||point>=0x10000&&point<=0x10ffff),'XML karakteri geçersiz.');return String.fromCodePoint(point);
 });
}
function xml(value:string,budget:{nodes:number}):Node{
 check(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/.test(value)&&!/<!(?:DOCTYPE|ENTITY)|<!\[CDATA\[/i.test(value),'DTD, entity, CDATA veya geçersiz XML karakteri kabul edilmez.');
 const text=value.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n'),stack:Node[]=[],roots:Node[]=[];let at=0,count=0;
 const addText=(raw:string)=>{const decoded=entity(raw);if(stack.length)stack[stack.length-1].text+=decoded;else check(!decoded.trim(),'XML kökü dışında veri var.');};
 while(at<text.length){
  const open=text.indexOf('<',at);if(open<0){addText(text.slice(at));break;}addText(text.slice(at,open));
  if(text.startsWith('<!--',open)){const close=text.indexOf('-->',open+4);check(close>=0&&!text.slice(open+4,close).includes('--'),'XML yorumu bozuk.');at=close+3;continue;}
  if(text.startsWith('<?',open)){const close=text.indexOf('?>',open+2),declaration=text.slice(open+2,close);check(open===0&&close>0&&/^xml\s+version\s*=\s*(['"])1\.0\1(?:\s+encoding\s*=\s*(['"])UTF-8\2)?(?:\s+standalone\s*=\s*(['"])(?:yes|no)\3)?\s*$/i.test(declaration),'Yalnız UTF-8 XML 1.0 bildirimi desteklenir.');at=close+2;continue;}
  let close=open+1,quote='';for(;close<text.length;close++){const ch=text[close];if(quote){if(ch===quote)quote='';}else if(ch==='"'||ch==="'")quote=ch;else if(ch==='>')break;}
  check(close<text.length,'XML etiketi kapanmamış.');let tag=text.slice(open+1,close);at=close+1;
  if(tag.startsWith('/')){const name=tag.slice(1).trim(),node=stack.pop();check(node&&node.attrs['__qname']===name,'XML kapanış etiketi uyuşmuyor.');continue;}
  const self=/\/\s*$/.test(tag);if(self)tag=tag.replace(/\/\s*$/,'');const match=/^([A-Za-z_][A-Za-z0-9_.:-]*)/.exec(tag);check(match,'XML etiketi geçersiz.');const qname=match[1],attrs:Record<string,string>=Object.create(null);let rest=tag.slice(qname.length);
  while(rest.length){if(!rest.trim())break;const a=/^\s+([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(['"])([\s\S]*?)\2/.exec(rest);check(a&&a[1]!=='__qname'&&!Object.hasOwn(attrs,a[1])&&!a[3].includes('<'),'XML özniteliği geçersiz veya tekrarlı.');attrs[a[1]]=entity(a[3]);rest=rest.slice(a[0].length);check(Object.keys(attrs).length<=64,'XML öznitelik sınırı aşıldı.');}
  const namespaces:Record<string,string>=Object.assign(Object.create(null),stack[stack.length-1]?.namespaces??{xml:XML});for(const[key,val]of Object.entries(attrs)){if(key==='xmlns')namespaces['']=val;else if(key.startsWith('xmlns:')){const prefix=key.slice(6);check(prefix!=='xmlns'&&(prefix!=='xml'||val===XML),'XML ad alanı geçersiz.');namespaces[prefix]=val;}}
  const expanded=(name:string,attribute=false)=>{const parts=name.split(':');check(parts.length<=2,'XML adı geçersiz.');const prefix=parts.length===2?parts[0]:attribute?null:'';check(prefix===null||Object.hasOwn(namespaces,prefix)||prefix==='','XML ad alanı tanımsız.');return{local:parts.at(-1)!,ns:prefix===null?'':namespaces[prefix]??''};};
  const name=expanded(qname),seen=new Set<string>();for(const attr of Object.keys(attrs)){if(attr==='xmlns'||attr.startsWith('xmlns:'))continue;const a=expanded(attr,true),key=a.ns+'|'+a.local;check(!seen.has(key),'XML öznitelik ad alanı tekrarlı.');seen.add(key);}
  check(++count<=100000&&++budget.nodes<=100000&&stack.length<64,'XML yapı sınırı aşıldı.');attrs['__qname']=qname;const node:Node={name:name.local,ns:name.ns,attrs,namespaces,children:[],text:''};if(stack.length)stack[stack.length-1].children.push(node);else roots.push(node);if(!self)stack.push(node);
 }
 check(stack.length===0&&roots.length===1,'Tek ve tamamlanmış XML kökü gerekli.');return roots[0];
}
const child=(node:Node,name:string)=>node.children.filter(value=>value.name===name&&value.ns===node.ns);
function attribute(node:Node,name:string,namespace=''):string|undefined{
 for(const[key,value]of Object.entries(node.attrs)){if(key==='xmlns'||key.startsWith('xmlns:')||key==='__qname')continue;const parts=key.split(':'),ns=parts.length===2?node.namespaces[parts[0]]:'';if(parts.at(-1)===name&&ns===namespace)return value;}return undefined;
}
function walk(node:Node,visit:(node:Node)=>void){visit(node);for(const item of node.children)walk(item,visit);}
function packageTarget(base:string,value:string){check(/^[A-Za-z0-9_./\[\]-]+$/.test(value)&&!value.includes('..')&&!value.startsWith('//'),'Excel parça bağlantısı güvenli değil.');const path=(value.startsWith('/')?value.slice(1):base+value);check(allowedPart(path),'Excel parça bağlantısı desteklenmiyor.');return path;}
function relationships(node:Node,base:string,parts:Map<string,Node>){
 check(node.name==='Relationships'&&node.ns===PACKAGE,'Excel ilişki belgesi geçersiz.');const values=new Map<string,{type:string;target:string}>();
 for(const entry of node.children){check(entry.name==='Relationship'&&entry.ns===PACKAGE,'Excel ilişki öğesi geçersiz.');const id=attribute(entry,'Id'),type=attribute(entry,'Type'),target=attribute(entry,'Target'),mode=attribute(entry,'TargetMode');check(id&&type&&target&&!values.has(id)&&(!mode||mode==='Internal'),'Dış bağlantı veya tekrarlı Excel ilişkisi.');const path=packageTarget(base,target);check(parts.has(path),'Excel ilişkisinin parçası eksik.');values.set(id,{type,target:path});}return values;
}
function spreadsheetString(value:string){
 const decoded=value.replace(/_x([0-9a-fA-F]{4})_/g,(_all,hex:string)=>String.fromCharCode(parseInt(hex,16)));
 check(decoded.length<=MAX_CELL&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(decoded),'Excel hücre metni veya uzunluğu geçersiz.');return decoded;
}
function stringItem(node:Node){
 check(!node.children.some(n=>n.name==='t')||node.children.length===1,'Hücrede tek metin ya da açık zengin metin dizisi gerekli.');
 let result='';for(const item of node.children){check(item.ns===SHEET,'Hücre metninin ad alanı geçersiz.');if(item.name==='t'){check(item.children.length===0,'Hücre metni iç içe olamaz.');result+=item.text;}else if(item.name==='r'){const texts=child(item,'t');check(texts.length===1&&item.children.every(n=>n.ns===SHEET&&['rPr','t'].includes(n.name))&&texts[0].children.length===0,'Zengin metin hücresi desteklenmiyor.');result+=texts[0].text;}else throw invalid('Hücre metninde desteklenmeyen öğe var.');}return spreadsheetString(result);
}
function numeric(value:string){
 const m=/^(-?)(\d+)(?:\.(\d+))?(?:[Ee]([+-]?\d+))?$/.exec(value.trim());check(m&&value.length<=120,'Sayısal Excel hücresi geçersiz.');const exponent=Number(m[4]??0);check(Number.isInteger(exponent)&&Math.abs(exponent)<=100,'Sayısal hücrenin üssü desteklenmiyor.');let digits=m[2]+(m[3]??''),point=m[2].length+exponent;
 if(point<=0){digits='0'.repeat(-point)+digits;point=0;}else if(point>=digits.length)digits=digits+'0'.repeat(point-digits.length);
 const integer=(point===0?'0':digits.slice(0,point)).replace(/^0+(?=\d)/,''),fraction=point<digits.length?digits.slice(point).replace(/0+$/,''):'';const result=integer+(fraction?'.'+fraction:'');return(m[1]&&/[1-9]/.test(result)?'-':'')+result;
}

export function decodeInventoryWorkbook(base64:string):{csv:string}{
 try{
  const raw=archive(base64),parts=new Map<string,Node>(),budget={nodes:0};for(const[name,value]of raw){const node=xml(value,budget);walk(node,n=>check(!['f','formula','definedName','externalReference','externalReferences','hyperlink','hyperlinks','oleObject','oleObjects','control','controls','drawing','legacyDrawing','mergeCells','extLst'].includes(n.name)&&(n.name!=='definedNames'||n.children.length===0&&!n.text.trim()),'Formül, bağlantı, birleştirme veya etkin içerik kabul edilmez.'));parts.set(name,node);}
  const required=(name:string)=>{const part=parts.get(name);check(part,'Gerekli Excel parçası eksik.');return part;};
  const types=required('[Content_Types].xml');check(types.name==='Types'&&types.ns===CONTENT,'Excel içerik türleri geçersiz.');const overrides=new Map<string,string>(),defaults=new Set<string>();
  for(const item of types.children){check(item.ns===CONTENT&&['Default','Override'].includes(item.name),'Excel içerik türü desteklenmiyor.');const content=attribute(item,'ContentType');check(content&&!/macro|vba|activex|oleobject|encrypted/i.test(content),'Etkin veya şifreli Excel içeriği kabul edilmez.');if(item.name==='Override'){const name=attribute(item,'PartName');check(name&&name.startsWith('/')&&!overrides.has(name.slice(1)),'Tekrarlı Excel içerik türü.');check(parts.has(name.slice(1)),'İçerik türünün parçası eksik.');overrides.set(name.slice(1),content);}else{const extension=attribute(item,'Extension')?.toLowerCase();check(extension&&['xml','rels'].includes(extension)&&!defaults.has(extension)&&content===(extension==='xml'?'application/xml':'application/vnd.openxmlformats-package.relationships+xml'),'Tekrarlı veya desteklenmeyen varsayılan içerik türü.');defaults.add(extension);}}
  check(defaults.has('xml')&&defaults.has('rels'),'Excel XML/ilişki içerik türleri eksik.');
  check(overrides.get('xl/workbook.xml')==='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml','Yalnız normal XLSX çalışma kitabı kabul edilir.');
  const rootRels=relationships(required('_rels/.rels'),'',parts),rootBooks=[...rootRels.values()].filter(r=>r.type===OFFICE+'/officeDocument');check(rootBooks.length===1&&rootBooks[0].target==='xl/workbook.xml','Çalışma kitabı ilişkisi belirsiz.');
  for(const rel of rootRels.values())check([OFFICE+'/officeDocument',OFFICE+'/extended-properties',PACKAGE+'/metadata/core-properties'].includes(rel.type),'Kök Excel ilişkisi desteklenmiyor.');
  const workbook=required('xl/workbook.xml');check(workbook.name==='workbook'&&workbook.ns===SHEET,'Çalışma kitabı XML geçersiz.');const collections=child(workbook,'sheets');check(collections.length===1&&collections[0].children.length===1,'Tek bir görünür çalışma sayfası gerekli.');const sheet=collections[0].children[0];check(sheet.name==='sheet'&&sheet.ns===SHEET&&(!attribute(sheet,'state')||attribute(sheet,'state')==='visible'),'Gizli veya desteklenmeyen çalışma sayfası.');
  const rels=relationships(required('xl/_rels/workbook.xml.rels'),'xl/',parts);for(const rel of rels.values())check([OFFICE+'/worksheet',OFFICE+'/sharedStrings',OFFICE+'/styles',OFFICE+'/theme'].includes(rel.type),'Dış veri veya desteklenmeyen çalışma kitabı ilişkisi.');
  const sheets=[...rels.values()].filter(r=>r.type===OFFICE+'/worksheet'),selected=rels.get(attribute(sheet,'id',OFFICE)??'');check(sheets.length===1&&selected===sheets[0]&&[...parts.keys()].filter(name=>/^xl\/worksheets\//.test(name)).length===1,'Çalışma sayfası seçimi belirsiz.');
  check(overrides.get(selected.target)==='application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml','Çalışma sayfası türü geçersiz.');
  const sharedRelations=[...rels.values()].filter(r=>r.type===OFFICE+'/sharedStrings');check(sharedRelations.length<=1&&raw.has('xl/sharedStrings.xml')===(sharedRelations.length===1),'Ortak metin tablosu ilişkisi geçersiz.');
  const styleRelations=[...rels.values()].filter(r=>r.type===OFFICE+'/styles');check(styleRelations.length<=1&&raw.has('xl/styles.xml')===(styleRelations.length===1),'Stil tablosu ilişkisi geçersiz.');
  let numberFormats=[0];if(styleRelations.length){check(styleRelations[0].target==='xl/styles.xml','Stil yolu desteklenmiyor.');const style=required('xl/styles.xml'),tables=child(style,'cellXfs');check(style.name==='styleSheet'&&style.ns===SHEET&&tables.length===1&&tables[0].children.length>0&&tables[0].children.length<=256,'Stil tablosu geçersiz.');numberFormats=tables[0].children.map(xf=>{const format=attribute(xf,'numFmtId')??'0';check(xf.name==='xf'&&xf.ns===SHEET&&/^\d{1,5}$/.test(format),'Sayısal stil geçersiz.');return Number(format);});}
  const strings:string[]=[];if(sharedRelations.length){check(sharedRelations[0].target==='xl/sharedStrings.xml','Ortak metin yolu desteklenmiyor.');const table=required('xl/sharedStrings.xml');check(table.name==='sst'&&table.ns===SHEET&&table.children.length<=16384&&table.children.every(n=>n.name==='si'&&n.ns===SHEET),'Ortak metin tablosu geçersiz.');for(const item of table.children)strings.push(stringItem(item));}
  const worksheet=required(selected.target);check(worksheet.name==='worksheet'&&worksheet.ns===SHEET,'Çalışma sayfası XML geçersiz.');const data=child(worksheet,'sheetData');check(data.length===1&&data[0].children.length<=MAX_ROWS,'Başlıkla birlikte en fazla 501 Excel satırı desteklenir.');
  const rows:string[][]=[];let expectedRow=1;
  for(const row of data[0].children){check(row.name==='row'&&row.ns===SHEET&&attribute(row,'r')===String(expectedRow),'Satırlar A1’den başlayıp kesintisiz ilerlemeli.');const values=Array<string>(MAX_COLUMNS).fill(''),seen=new Set<number>();
   for(const cell of row.children){check(cell.name==='c'&&cell.ns===SHEET,'Satırda desteklenmeyen öğe var.');const reference=/^([A-Q])([1-9][0-9]{0,2})$/.exec(attribute(cell,'r')??'');check(reference&&Number(reference[2])===expectedRow,'Excel veri alanı A1:Q501 olmalı.');const column=reference[1].charCodeAt(0)-65;check(!seen.has(column),'Aynı hücre birden çok kez tanımlanmış.');seen.add(column);const type=attribute(cell,'t')??'n',style=attribute(cell,'s')??'0';check(/^(?:0|[1-9]\d*)$/.test(style)&&Number(style)<numberFormats.length,'Hücre stil indisi geçersiz.');let value='';
    if(type==='inlineStr'){const items=child(cell,'is');check(items.length===1&&cell.children.length===1,'Satır içi metin hücresi geçersiz.');value=stringItem(items[0]);}
    else{check(['s','n'].includes(type)&&cell.children.every(n=>n.name==='v'&&n.ns===SHEET),'Yalnız metin veya sayısal hücre desteklenir; formül/boole/tarih/hata hücresi kabul edilmez.');const vs=child(cell,'v');check(vs.length<=1,'Hücre değeri tekrarlı.');if(vs.length){check(vs[0].children.length===0,'Hücre değeri geçersiz.');if(type==='s'){check(/^(?:0|[1-9]\d*)$/.test(vs[0].text),'Ortak metin indisi geçersiz.');const index=Number(vs[0].text);check(Number.isSafeInteger(index)&&index<strings.length,'Ortak metin indisi bulunamadı.');value=strings[index];}else{check([0,1,2,3,4,11,48].includes(numberFormats[Number(style)]),'Tarih/yüzde/özel sayı biçimi yerine genel sayı veya metin kullanın.');value=numeric(vs[0].text);}}}
    values[column]=value;
   }
   rows.push(values);expectedRow++;
  }
  check(rows.length>=2,'Başlık ve en az bir ürün satırı gerekli.');let width=rows[0].length;while(width>0&&rows[0][width-1]==='')width--;check(width>0&&rows.slice(1).every(row=>row.slice(width).every(value=>value==='')),'Başlıksız veri sütunu var.');const csv=csvDocument(rows[0].slice(0,width),rows.slice(1).map(row=>row.slice(0,width))),parsed=parseCsv(csv);check(parsed.errors.length===0,'Excel başlıkları/satırları ürün içe aktarım şablonuna uymuyor.');return{csv};
 }catch(error){if(error instanceof BadRequestException)throw error;throw invalid('Excel dosyası bozuk, güvenli sınırı aşıyor veya desteklenmeyen özellik içeriyor.');}
}

const escapeXml=(text:string)=>text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&apos;');
function cellText(value:string){check(value.length<=MAX_CELL&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value),'Excel hücre metni veya boyutu geçersiz.');return escapeXml(value.replace(/_x[0-9a-fA-F]{4}_/g,match=>'_x005F_'+match.slice(1))).replace(/\r/g,'&#13;');}

// Export reports have additional stock/cost/error columns. This parser only
// reads bounded CSV syntax; import still uses the strict parseCsv contract.
function exportRows(csv:string):string[][]{
 check(typeof csv==='string'&&Buffer.byteLength(csv,'utf8')<=4*1024*1024,'Excel dışa aktarım CSV verisi en fazla 4 MB olabilir.');const text=csv.replace(/^\uFEFF/,''),rows:string[][]=[];let row:string[]=[],field='',quoted=false,closed=false;
 check(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text),'CSV kontrol karakteri desteklenmiyor.');
 const finish=()=>{row.push(field);if(row.some(value=>value!==''))rows.push(row);check(rows.length<=10001&&row.length<=64,'Excel raporu en fazla 10000 veri satırı ve 64 sütun olabilir.');row=[];field='';closed=false;};
 for(let i=0;i<text.length;i++){const ch=text[i];if(quoted){if(ch==='"'){if(text[i+1]==='"'){field+='"';i++;}else{quoted=false;closed=true;}}else field+=ch;continue;}
  if(ch==='"'&&field===''&&!closed){quoted=true;continue;}if(ch===','){row.push(field);check(row.length<64,'Excel raporu en fazla 64 sütun olabilir.');field='';closed=false;continue;}if(ch==='\r'||ch==='\n'){if(ch==='\r'&&text[i+1]==='\n')i++;finish();continue;}check(!closed&&ch!=='"','CSV tırnak/ayırıcı yapısı geçersiz.');field+=ch;
 }
 check(!quoted,'CSV tırnağı kapanmamış.');finish();check(rows.length>=1&&rows[0].length>0&&rows[0].every(value=>value.trim())&&new Set(rows[0]).size===rows[0].length&&rows.every(row=>row.length===rows[0].length),'Excel rapor başlığı veya sütun sayısı geçersiz.');return rows;
}
const columnName=(index:number)=>{let text='';for(let n=index+1;n>0;n=Math.floor((n-1)/26))text=String.fromCharCode(65+(n-1)%26)+text;return text;};

export function encodeInventoryWorkbook(csv:string):string{
 const parsed=exportRows(csv);
 // Apply the same formula-safe text policy as the existing CSV exporter;
 // every OOXML cell is also explicitly inlineStr, including all barcodes.
 const rows=exportRows(csvDocument(parsed[0],parsed.slice(1)));let expanded=0;
 const sheetData=rows.map((row,index)=>{const markup=`<row r="${index+1}">${row.map((value,column)=>`<c r="${columnName(column)}${index+1}" t="inlineStr" s="0"><is><t xml:space="preserve">${cellText(value)}</t></is></c>`).join('')}</row>`;expanded+=Buffer.byteLength(markup);check(expanded<=WORKBOOK_EXPORT_MAX_EXPANDED,'Excel raporu açılmış boyut sınırını aşıyor.');return markup;}).join('');
 const declaration='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
 const files:Record<string,Uint8Array>={
  '[Content_Types].xml':strToU8(declaration+`<Types xmlns="${CONTENT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`),
  '_rels/.rels':strToU8(declaration+`<Relationships xmlns="${PACKAGE}"><Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
  'xl/workbook.xml':strToU8(declaration+`<workbook xmlns="${SHEET}" xmlns:r="${OFFICE}"><sheets><sheet name="Inventory" sheetId="1" r:id="rId1"/></sheets></workbook>`),
  'xl/_rels/workbook.xml.rels':strToU8(declaration+`<Relationships xmlns="${PACKAGE}"><Relationship Id="rId1" Type="${OFFICE}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${OFFICE}/styles" Target="styles.xml"/></Relationships>`),
  'xl/styles.xml':strToU8(declaration+`<styleSheet xmlns="${SHEET}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`),
  'xl/worksheets/sheet1.xml':strToU8(declaration+`<worksheet xmlns="${SHEET}"><dimension ref="A1:${columnName(rows[0].length-1)}${rows.length}"/><sheetData>${sheetData}</sheetData></worksheet>`),
 };
 check(Object.values(files).reduce((sum,data)=>sum+data.length,0)<=WORKBOOK_EXPORT_MAX_EXPANDED,'Excel raporu açılmış boyut sınırını aşıyor.');const zipped=zipSync(files,{level:6});check(zipped.length<=WORKBOOK_EXPORT_MAX_COMPRESSED,'Excel raporu en fazla 8 MB olabilir.');return Buffer.from(zipped).toString('base64');
}
