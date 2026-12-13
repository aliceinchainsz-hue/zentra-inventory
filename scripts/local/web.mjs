import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { loadProfile,watchStop,codeRoot,inside } from './profile.mjs';
import {secureMaterial} from './secure-material.mjs';
const [file,runId,mode]=process.argv.slice(2),profile=await loadProfile(file);
const material=await secureMaterial(profile);
if(!['console','store'].includes(mode))throw new Error('INVALID_LOCAL_WEB_MODE');
let nextApp,handle;
if(mode==='console'){
 const require=createRequire(path.join(codeRoot,'apps/console/package.json'));
 nextApp=require('next')({dev:false,dir:path.join(codeRoot,'apps/console'),hostname:'127.0.0.1',port:profile.ports.console});
 await nextApp.prepare();handle=nextApp.getRequestHandler();
}
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.webp':'image/webp','.woff2':'font/woff2','.ico':'image/x-icon'};
const handler=async(req,res)=>{
 if(/^\/(?:api|images)(?:\/|$)/.test(req.url??'')){
  const headers={...req.headers,host:`127.0.0.1:${profile.ports.api}`};for(const key of Object.keys(headers))if(key.startsWith('x-forwarded-'))delete headers[key];
  const upstream=(material?https:http).request({hostname:'127.0.0.1',port:profile.ports.api,path:req.url,method:req.method,headers,timeout:180000,...(material?{ca:material.cert,rejectUnauthorized:true,servername:'localhost',checkServerIdentity:material.checkServerIdentity}:{})},reply=>{res.writeHead(reply.statusCode??502,reply.headers);reply.pipe(res);});
  upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502,{'Content-Type':'application/json'});res.end(JSON.stringify({message:'Yerel API bağlantısı tamamlanamadı.'}));});
  upstream.on('timeout',()=>upstream.destroy());req.on('aborted',()=>upstream.destroy());req.pipe(upstream);return;
 }
 if(mode==='console'){await handle(req,res);return;}
 try{
  if(!['GET','HEAD'].includes(req.method)){res.writeHead(405);res.end();return;}
  const pathname=decodeURIComponent(new URL(req.url,'http://localhost').pathname);
  if(pathname.includes('\\')||pathname.includes('\0'))throw new Error('INVALID_PATH');
  const root=path.join(codeRoot,'dist'),requested=path.resolve(root,'.'+pathname);
  if(!inside(root,requested))throw new Error('OUTSIDE_STORE_ROOT');
  let target=requested;try{if(!(await fsp.stat(target)).isFile())target=path.join(root,'index.html');}catch{if(path.extname(pathname))throw new Error('ASSET_MISSING');target=path.join(root,'index.html');}
  const stat=await fsp.stat(target);res.writeHead(200,{'Content-Type':types[path.extname(target)]??'application/octet-stream','Content-Length':stat.size,'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'strict-origin-when-cross-origin','Cache-Control':path.extname(target)==='.html'?'no-cache':'public, max-age=3600'});
  if(req.method==='HEAD')res.end();else fs.createReadStream(target).pipe(res);
 }catch{res.writeHead(404,{'Content-Type':'text/plain'});res.end('Dosya bulunamadı.');}
};
const server=material?https.createServer({cert:material.cert,key:material.key},handler):http.createServer(handler);material?.key.fill(0);
await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(profile.ports[mode],'127.0.0.1',resolve);});
watchStop(profile,runId,async()=>{await new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();});await nextApp?.close();if(process.connected)process.disconnect();process.exit(0);});
if(process.send)process.send({type:'ready',kind:mode,profileId:profile.id});
