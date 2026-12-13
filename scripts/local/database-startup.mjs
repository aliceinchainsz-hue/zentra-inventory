export class DatabaseStartupPending extends Error {
 constructor(pid){super('LOCAL_DATABASE_STARTUP_PENDING');this.pid=pid;}
}
// A pg_ctl wait timeout does not mean the owned postmaster stopped recovering.
// Never start twice, stop it, or renew the original recovery deadline.
export async function waitForOwnedDatabase({status,start,owned,ready,timeoutMs=180000,now=()=>performance.now(),wait=ms=>new Promise(done=>setTimeout(done,ms))}){
 const deadline=now()+timeoutMs;
 const existed=await status()===0;
 if(!existed)await start();
 for(;;){
  const identity=await owned();if(!identity)throw new Error('LOCAL_DATABASE_START_FAILED');
  if(await ready(identity))return identity;
  const remaining=deadline-now();if(remaining<=0)throw new DatabaseStartupPending(identity.pid);
  await wait(Math.min(1000,remaining));
 }
}
