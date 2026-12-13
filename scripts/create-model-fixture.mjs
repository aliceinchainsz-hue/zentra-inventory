import fs from 'node:fs/promises'
const rows=[[0,.65],[.5,.4],[1.2,.23],[1.7,.35]],segments=24,positions=[],indices=[]
for(const [y,r] of rows)for(let i=0;i<=segments;i++){const a=i/segments*Math.PI*2;positions.push(Math.sin(a)*r,y,Math.cos(a)*r*.7)}
for(let j=0;j<rows.length-1;j++)for(let i=0;i<segments;i++){const a=j*(segments+1)+i,b=a+segments+1;indices.push(a,a+1,b,b,a+1,b+1)}
const pos=Buffer.from(new Float32Array(positions).buffer),idx=Buffer.from(new Uint16Array(indices).buffer),bin=Buffer.concat([pos,idx])
const document={asset:{version:'2.0',generator:'ZENTRA INVENTORY local test fixture, not a product model'},scene:0,scenes:[{nodes:[0]}],nodes:[{mesh:0,name:'FixtureDress'}],meshes:[{primitives:[{attributes:{POSITION:0},indices:1,material:0}]}],materials:[{pbrMetallicRoughness:{baseColorFactor:[.03,.25,.17,1],metallicFactor:0,roughnessFactor:.5},doubleSided:true}],buffers:[{byteLength:bin.length}],bufferViews:[{buffer:0,byteOffset:0,byteLength:pos.length,target:34962},{buffer:0,byteOffset:pos.length,byteLength:idx.length,target:34963}],accessors:[{bufferView:0,componentType:5126,count:positions.length/3,type:'VEC3',min:[-.65,0,-.455],max:[.65,1.7,.455]},{bufferView:1,componentType:5123,count:indices.length,type:'SCALAR'}]}
const raw=Buffer.from(JSON.stringify(document)),json=Buffer.concat([raw,Buffer.alloc((4-raw.length%4)%4,32)]),binary=Buffer.concat([bin,Buffer.alloc((4-bin.length%4)%4)])
const header=Buffer.alloc(12),jsonHeader=Buffer.alloc(8),binHeader=Buffer.alloc(8)
header.writeUInt32LE(0x46546c67,0);header.writeUInt32LE(2,4);header.writeUInt32LE(12+8+json.length+8+binary.length,8);jsonHeader.writeUInt32LE(json.length,0);jsonHeader.writeUInt32LE(0x4e4f534a,4);binHeader.writeUInt32LE(binary.length,0);binHeader.writeUInt32LE(0x004e4942,4)
await fs.mkdir('public/models',{recursive:true});await fs.writeFile('public/models/test-dress.glb',Buffer.concat([header,jsonHeader,json,binHeader,binary]))
