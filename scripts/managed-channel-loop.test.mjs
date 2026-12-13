import test from 'node:test';import assert from 'node:assert/strict';
import {startManagedChannelLoop} from './local/managed-channel-loop.mjs';
test('managed loop shutdown waits for its own in-flight read and never starts a later write',async()=>{
 let release,entered;const ready=new Promise(done=>{entered=done;}),read=new Promise(done=>{release=done;}),calls=[];
 const loop=startManagedChannelLoop({async ordersTick(){calls.push('orders');entered();await read;},async tick(){calls.push('write');}});
 await ready;let stopped=false;const stopping=loop.stop().then(()=>{stopped=true;});await Promise.resolve();assert.equal(stopped,false);release();await stopping;assert.deepEqual(calls,['orders']);
});
test('managed loop validates interval before invoking services',()=>{
 let touched=false;const service={ordersTick(){touched=true;},tick(){touched=true;}};for(const interval of [0,4999,NaN,1.5])assert.throws(()=>startManagedChannelLoop(service,{interval}));assert.equal(touched,false);
});
