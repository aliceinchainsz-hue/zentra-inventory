/** Only the separately admitted new-product cohort is processed. No ports,
 * subprocesses, historical queue claims or credential discovery are owned here. */
export function startManagedChannelLoop(service,{interval=5000}={}){
 if(!service||!Number.isSafeInteger(interval)||interval<5000)throw new Error('MANAGED_CHANNEL_LOOP_CONFIGURATION');
 let stopping=false,timer,wake;
 const done=(async()=>{while(!stopping){try{await service.ordersTick();if(!stopping)await service.tick();}catch{process.stderr.write('Yeni ürün eşitleme döngüsü tamamlanamadı; kayıtlar korunuyor.\n');}if(!stopping)await new Promise(resolve=>{wake=resolve;timer=setTimeout(resolve,interval);});}})();
 return{async stop(){stopping=true;clearTimeout(timer);wake?.();await done;}};
}
