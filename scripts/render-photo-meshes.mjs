import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const here=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const repo=here;
const require=createRequire(repo+'/package.json');
const { chromium }=require('@playwright/test');
const economy=process.argv.includes('--economy'),metricsOnly=process.argv.includes('--metrics-only');
const evidence=path.join(repo,'evidence/photo-mesh');await fs.mkdir(evidence,{recursive:true});
const server=http.createServer(async(req,res)=>{
 try{
  const url=new URL(req.url,'http://127.0.0.1'),p=decodeURIComponent(url.pathname);let file;
  if(p==='/')file=path.join(repo,'scripts/photo-mesh-viewer.html');
  else if(p.startsWith('/models/'))file=path.join(here,'public',p);
  else if(p.startsWith('/three/'))file=path.join(repo,'node_modules/three/build',p.slice(7));
  else if(p.startsWith('/addons/'))file=path.join(repo,'node_modules/three/examples/jsm',p.slice(8));
  else {res.writeHead(404);res.end();return;}
  const allowed=[here,path.join(repo,'node_modules/three')].some(root=>path.resolve(file).startsWith(path.resolve(root)+path.sep));
  if(!allowed){res.writeHead(403);res.end();return;}
  const data=await fs.readFile(file);res.setHeader('Content-Type',file.endsWith('.html')?'text/html':file.endsWith('.glb')?'model/gltf-binary':'text/javascript');res.end(data);
 }catch(e){res.writeHead(404);res.end(e.message);}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const port=server.address().port;
let browser;const results=[];
try{
 browser=await chromium.launch({headless:true,args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
 const page=await browser.newPage({viewport:{width:720,height:1000},deviceScaleFactor:1});
 await page.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
 const ids=process.argv.includes('--reverse')?['transparan','saten','kadife','pelerin']:['pelerin','kadife','saten','transparan'];
 for(const id of ids){
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(`http://127.0.0.1:${port}/?id=${id}${economy?'&economy=1':''}`,{waitUntil:'networkidle'});await page.waitForFunction(()=>window.meshReady===true,{timeout:60000});
  if(metricsOnly)await page.waitForFunction(()=>window.sceneEvidence().frameSamples>=60,{timeout:60000});
  for(const [view,angle] of [['front',0],['side',Math.PI/2],['back',Math.PI]]){
   await page.evaluate(a=>window.setMeshAngle(a),angle);await page.waitForTimeout(300);
   if(!metricsOnly)await page.screenshot({path:path.join(evidence,`${id}-${view}${economy?'-economy':''}.png`)});
  }
  const metrics=await page.evaluate(()=>window.sceneEvidence());
  results.push({id,...metrics,...(!metricsOnly?{screenshots:['front','side','back'].map(view=>`${id}-${view}${economy?'-economy':''}.png`)}:{}),pageErrors:errors});
  console.log(`${id}: ${metricsOnly?'metrics': 'front / side / back rendered'}, median ${metrics.medianFrameMs.toFixed(1)}ms, ${(1000/metrics.medianFrameMs).toFixed(1)}fps, ${metrics.drawCalls} draw calls`);
 }
 await fs.writeFile(path.join(evidence,economy?(process.argv.includes('--reverse')?'render-economy-reverse-report.json':'render-economy-report.json'):'render-report.json'),JSON.stringify({renderedAt:new Date().toISOString(),renderer:'Three WebGLRenderer with local Chromium SwiftShader',localOnly:true,models:results},null,2));
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
