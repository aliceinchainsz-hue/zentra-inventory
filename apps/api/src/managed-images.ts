import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash,randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath,rename,unlink } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { Db } from './db.js';
import { settings } from './config.js';
import { imageRoot } from './company-files.js';

export const IMAGE_LIMIT=10*1024*1024;
const writes=new Map<string,Promise<void>>();
async function exclusiveImage<T>(target:string,action:()=>Promise<T>):Promise<T>{
 const previous=writes.get(target)??Promise.resolve();let release!:()=>void;
 const gate=new Promise<void>(done=>{release=done;}),tail=previous.catch(()=>{}).then(()=>gate);writes.set(target,tail);
 await previous.catch(()=>{});
 try{return await action();}finally{release();if(writes.get(target)===tail)writes.delete(target);}
}
const crcTable=Array.from({length:256},(_,n)=>{let c=n;for(let i=0;i<8;i++)c=(c&1)?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
function crc32(bytes:Buffer){let c=0xffffffff;for(const byte of bytes)c=crcTable[(c^byte)&255]^(c>>>8);return (c^0xffffffff)>>>0;}
function jpegDimensions(bytes:Buffer){
 let offset=2,dimensions=false;
 while(offset<bytes.length-2){
  if(bytes[offset++]!==255)return false;while(bytes[offset]===255)offset++;
  const marker=bytes[offset++];if(marker===217)return false;if(marker===218)return dimensions;
  if(offset+2>bytes.length)return false;const length=bytes.readUInt16BE(offset);
  if(length<2||offset+length>bytes.length)return false;
  if([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker)){
   if(length<8)return false;const height=bytes.readUInt16BE(offset+3),width=bytes.readUInt16BE(offset+5);
   if(!width||!height||width>12000||height>12000||width*height>24_000_000)return false;dimensions=true;
  }
  offset+=length;
 }
 return false;
}
export function imageKind(bytes:Buffer,contentType:string):'png'|'jpg'{
 const mime=contentType.split(';')[0].trim().toLowerCase();
 if(bytes.length<24||bytes.length>IMAGE_LIMIT)throw new BadRequestException('Görsel boyutu geçersiz; sınır 10 MB.');
 if(mime==='image/png'&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))&&bytes.toString('ascii',12,16)==='IHDR'&&bytes.subarray(-8,-4).toString('ascii')==='IEND'){
  const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);
  if(!width||!height||width>12000||height>12000||width*height>24_000_000)throw new BadRequestException('Görsel çözünürlüğü en fazla 24 megapiksel olmalı.');
  let offset=8,idat=false,ended=false;
  while(offset+12<=bytes.length){const length=bytes.readUInt32BE(offset),type=bytes.toString('ascii',offset+4,offset+8);if(length>IMAGE_LIMIT||offset+12+length>bytes.length||crc32(bytes.subarray(offset+4,offset+8+length))!==bytes.readUInt32BE(offset+8+length))throw new BadRequestException('PNG dosyası hasarlı.');if(offset===8&&(type!=='IHDR'||length!==13))throw new BadRequestException('PNG başlığı geçersiz.');if(type==='IDAT')idat=true;offset+=length+12;if(type==='IEND'){ended=length===0&&offset===bytes.length;break;}}
  if(!idat||!ended)throw new BadRequestException('PNG dosyası tamamlanmamış.');
  return 'png';
 }
 if(mime==='image/jpeg'&&bytes[0]===255&&bytes[1]===216&&bytes[bytes.length-2]===255&&bytes[bytes.length-1]===217&&jpegDimensions(bytes))return 'jpg';
 throw new BadRequestException('Geçerli PNG veya JPEG görseli seçin.');
}
@Injectable()
export class ManagedImagesService {
 constructor(@Inject(Db)private readonly db:Db){}
 async save(body:unknown,contentType:string){
  if(!Buffer.isBuffer(body))throw new BadRequestException('Görsel dosyası gerekli.');
  const kind=imageKind(body,contentType);
  if(!settings.companyFilesRoot||!isAbsolute(settings.companyFilesRoot))throw new ServiceUnavailableException('Yerel görsel dizini henüz yapılandırılmadı.');
  const profile=await this.db.companyProfile();
  const root=imageRoot(profile.id,settings.companyFilesRoot,'');
  await mkdir(root,{recursive:true,mode:0o700});
  if(!(await lstat(root)).isDirectory()||await realpath(root)!==resolve(root))throw new ServiceUnavailableException('Yerel görsel dizini doğrulanamadı.');
  const sha256=createHash('sha256').update(body).digest('hex'),name=`${sha256}.${kind}`,target=resolve(root,name);
  await exclusiveImage(target,async()=>{
   try{
    const stat=await lstat(target);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==body.length||createHash('sha256').update(await readFile(target)).digest('hex')!==sha256)throw new ServiceUnavailableException('Mevcut görsel dosyası doğrulanamadı.');
    return;
   }catch(error){if(!(error&&typeof error==='object'&&'code'in error&&error.code==='ENOENT'))throw error;}
   const temporary=resolve(root,`${name}.upload-${randomUUID()}.tmp`);let handle,created=false;
   try{handle=await open(temporary,'wx',0o600);created=true;await handle.writeFile(body);await handle.sync();await handle.close();handle=undefined;await rename(temporary,target);}
   finally{await handle?.close();if(created)await unlink(temporary).catch(()=>{});}
  });
  return {url:`/images/${name}`,sha256,bytes:body.length,contentType:kind==='png'?'image/png':'image/jpeg'};
 }
}
