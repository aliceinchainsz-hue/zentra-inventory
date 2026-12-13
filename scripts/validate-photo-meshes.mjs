import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

// Independent, offline validation. Only reads staged assets and installed Three.js;
// writes this script's JSON evidence in the authorized task workspace.
const stageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const modelsDir = path.join(stageRoot, 'public/models');
const evidenceDir = path.join(stageRoot, 'evidence/photo-mesh');
const ids = ['pelerin', 'kadife', 'saten', 'transparan'];
const expectedComponents = {
  pelerin: [/sweetheart fitted gown/i, /sheer floor.length open cape/i, /high.neck cape collar/i],
  kadife: [/velvet fitted mermaid gown/i, /left fitted velvet sleeve/i, /right fitted velvet sleeve/i, /offset crystal cascade/i],
  saten: [/off.shoulder satin fitted gown/i, /left off.shoulder satin sleeve/i, /right off.shoulder satin sleeve/i, /rear satin train/i],
  transparan: [/asymmetric black bodice/i, /sheer split outer skirt/i, /left dotted sheer forearm glove/i, /right dotted sheer forearm glove/i],
};
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const normalizedName = name => name.replaceAll('_', ' ');
const rounded = values => values.map(value => Number(value.toFixed(7)));
const describeBox = box => ({min: rounded(box.min.toArray()), max: rounded(box.max.toArray()), size: rounded(box.getSize(new THREE.Vector3()).toArray())});
const bytes = attribute => Buffer.from(attribute.array.buffer, attribute.array.byteOffset, attribute.array.byteLength);

function readGlb(buffer) {
  if (buffer.readUInt32LE(0) !== 0x46546c67) throw new Error('Invalid GLB magic');
  if (buffer.readUInt32LE(4) !== 2) throw new Error('GLB must be version 2');
  if (buffer.readUInt32LE(8) !== buffer.length) throw new Error('GLB header byte count mismatch');
  let offset = 12, json, binaryBytes = 0;
  const chunks = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32LE(offset), type = buffer.readUInt32LE(offset + 4);
    if (length % 4 || offset + 8 + length > buffer.length) throw new Error('Invalid GLB chunk boundary');
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    chunks.push({type, length});
    if (type === 0x4e4f534a) json = JSON.parse(data.toString('utf8').trim());
    if (type === 0x004e4942) binaryBytes += length;
    offset += 8 + length;
  }
  if (!json || offset !== buffer.length) throw new Error('Missing JSON or inconsistent GLB chunks');
  for (const view of json.bufferViews ?? []) {
    if ((view.buffer ?? 0) !== 0 || (view.byteOffset ?? 0) + view.byteLength > binaryBytes) throw new Error('Buffer view exceeds embedded binary');
  }
  return {json, binaryBytes, chunks};
}

async function validate(id) {
  const filepath = path.join(modelsDir, `${id}-photo-mesh.glb`);
  const buffer = await fs.readFile(filepath);
  const {json, binaryBytes, chunks} = readGlb(buffer);
  const errors = [], warnings = [];
  const textureCount = (json.textures ?? []).length, imageCount = (json.images ?? []).length;
  const externalUris = [...(json.buffers ?? []), ...(json.images ?? [])].filter(item => item.uri).map(item => item.uri);
  if (textureCount || imageCount) errors.push('Contains textures/images; image-free garment mesh requirement failed');
  if (externalUris.length) throw new Error(`${id}: external asset URI rejected before GLTFLoader parse`);
  const arrayBuffer = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  const gltf = await new GLTFLoader().parseAsync(arrayBuffer, '');
  const scene = gltf.scene;
  scene.updateMatrixWorld(true);
  const garmentBox = new THREE.Box3(), meshReports = [], garmentHash = crypto.createHash('sha256');
  const totals = {meshes: 0, garmentMeshes: 0, vertices: 0, triangles: 0, nonFinitePositions: 0, nonFiniteNormals: 0, nonFiniteUvs: 0, invalidIndices: 0, missingNormals: 0, zeroLengthNormals: 0, nonUnitNormals: 0, degenerateTriangles: 0, textureMaterialSlots: 0, photoPlaneCandidates: 0};
  scene.traverse(object => {
    if (!object.isMesh) return;
    const geometry = object.geometry, position = geometry.getAttribute('position');
    const normal = geometry.getAttribute('normal'), uv = geometry.getAttribute('uv'), index = geometry.index;
    const name = normalizedName(object.name ?? ''), isGarment = !/^mannequin\b/i.test(name);
    const stats = {nonFinitePositions: 0, nonFiniteNormals: 0, nonFiniteUvs: 0, invalidIndices: 0, missingNormals: 0, zeroLengthNormals: 0, nonUnitNormals: 0, degenerateTriangles: 0, textureMaterialSlots: 0, photoPlaneCandidates: 0};
    if (!name) errors.push('Unnamed mesh');
    if (!position || position.itemSize !== 3 || !position.count) { errors.push(`${name}: invalid position attribute`); return; }
    for (let i = 0; i < position.array.length; i++) if (!Number.isFinite(position.array[i])) stats.nonFinitePositions++;
    if (!normal || normal.itemSize !== 3 || normal.count !== position.count) stats.missingNormals++;
    else for (let i = 0; i < normal.count; i++) {
      const nx = normal.getX(i), ny = normal.getY(i), nz = normal.getZ(i);
      if (![nx, ny, nz].every(Number.isFinite)) stats.nonFiniteNormals++;
      const length = Math.hypot(nx, ny, nz);
      if (length < 1e-8) stats.zeroLengthNormals++;
      else if (Math.abs(length - 1) > 1e-4) stats.nonUnitNormals++;
    }
    if (uv) for (const value of uv.array) if (!Number.isFinite(value)) stats.nonFiniteUvs++;
    let maxIndex = null;
    if (index) {
      maxIndex = -1;
      if (index.count % 3) errors.push(`${name}: index count is not divisible by three`);
      for (const value of index.array) {
        maxIndex = Math.max(maxIndex, value);
        if (!Number.isInteger(value) || value < 0 || value >= position.count) stats.invalidIndices++;
      }
    } else if (position.count % 3) errors.push(`${name}: non-indexed vertex count is not divisible by three`);
    const triangles = (index?.count ?? position.count) / 3;
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    const ab = new THREE.Vector3(), ac = new THREE.Vector3();
    for (let i = 0; i < triangles; i++) {
      a.fromBufferAttribute(position, index ? index.getX(i * 3) : i * 3);
      b.fromBufferAttribute(position, index ? index.getX(i * 3 + 1) : i * 3 + 1);
      c.fromBufferAttribute(position, index ? index.getX(i * 3 + 2) : i * 3 + 2);
      const doubleAreaSquared = ab.subVectors(b, a).cross(ac.subVectors(c, a)).lengthSq();
      if (doubleAreaSquared <= 1e-24) stats.degenerateTriangles++;
    }
    const box = new THREE.Box3().setFromObject(object), size = box.getSize(new THREE.Vector3());
    // A photographic billboard would require image sampling. This also catches
    // the common low-poly flat quad even if it has no texture currently bound.
    if (/photo.?plane|billboard/i.test(name) || (position.count <= 6 && triangles <= 2 && Math.min(size.x, size.y, size.z) < 1e-6)) stats.photoPlaneCandidates++;
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) for (const value of Object.values(material)) if (value?.isTexture) stats.textureMaterialSlots++;
    if (isGarment) {
      garmentBox.union(box);
      totals.garmentMeshes++;
      // Hash geometry and transforms only, so differing labels cannot make
      // otherwise identical garment geometry appear distinct.
      garmentHash.update(bytes(position));
      if (index) garmentHash.update(bytes(index));
      garmentHash.update(JSON.stringify(object.matrixWorld.elements));
    }
    totals.meshes++; totals.vertices += position.count; totals.triangles += triangles;
    for (const key of Object.keys(stats)) totals[key] += stats[key];
    meshReports.push({name, isGarment, vertices: position.count, triangles, indexed: !!index, maxIndex, bounds: describeBox(box), ...stats});
  });
  const garmentSize = garmentBox.getSize(new THREE.Vector3());
  if (!(garmentSize.x > .5 && garmentSize.y > 2 && garmentSize.z > .3)) errors.push('Garment requires substantive x/y/z extents');
  for (const key of ['nonFinitePositions', 'nonFiniteNormals', 'nonFiniteUvs', 'invalidIndices', 'missingNormals', 'nonUnitNormals', 'textureMaterialSlots', 'photoPlaneCandidates']) {
    if (totals[key]) errors.push(`${key}: ${totals[key]}`);
  }
  if (totals.zeroLengthNormals) warnings.push(`${totals.zeroLengthNormals} zero-length normals`);
  if (totals.degenerateTriangles) warnings.push(`${totals.degenerateTriangles} triangles with double-area squared <= 1e-24`);
  const garmentNames = meshReports.filter(mesh => mesh.isGarment).map(mesh => mesh.name);
  const requiredComponents = expectedComponents[id].map(pattern => ({pattern: pattern.source, found: garmentNames.filter(name => pattern.test(name))}));
  for (const component of requiredComponents) if (!component.found.length) errors.push(`Missing garment component matching ${component.pattern}`);
  return {id, passed: errors.length === 0, file: filepath, bytes: buffer.length, fileSha256: digest(buffer), garmentGeometrySha256: garmentHash.digest('hex'),
    glb: {version: 2, chunks, embeddedBinaryBytes: binaryBytes, accessors: (json.accessors ?? []).length, bufferViews: (json.bufferViews ?? []).length, materials: (json.materials ?? []).length, textures: textureCount, images: imageCount, externalUris},
    sceneBounds: describeBox(new THREE.Box3().setFromObject(scene)), garmentBounds: describeBox(garmentBox), garmentDepthToWidthRatio: Number((garmentSize.z / garmentSize.x).toFixed(7)),
    totals, requiredComponents, garmentComponentNames: garmentNames, errors, warnings, meshes: meshReports};
}

await fs.mkdir(evidenceDir, {recursive: true});
const models = [];
for (const id of ids) {
  const model = await validate(id);
  models.push(model);
  await fs.writeFile(path.join(evidenceDir, `validation-${id}.json`), JSON.stringify(model, null, 2));
  console.log(`${id}: ${model.passed ? 'PASS' : 'FAIL'}, ${model.totals.meshes} meshes, ${model.totals.vertices} vertices, ${model.totals.triangles} triangles, garment extent ${model.garmentBounds.size.join(' x ')}, warnings ${model.warnings.length}`);
}
const allFileHashesDistinct = new Set(models.map(model => model.fileSha256)).size === ids.length;
const allGarmentGeometryHashesDistinct = new Set(models.map(model => model.garmentGeometrySha256)).size === ids.length;
const report = {validatedAt: new Date().toISOString(), validator: 'Independent local Three.js GLTFLoader + raw GLB and BufferGeometry checks',
  scope: 'Four staged photo-informed handmade approximations. Volume means substantive garment extents in x/y/z; cloth is a surface mesh, not asserted to be a watertight solid.',
  assumptions: 'Back, depth, dimensions, hidden construction and mannequin pose are estimated. This validates assets and does not claim photo reconstruction accuracy.',
  passed: models.every(model => model.passed) && allFileHashesDistinct && allGarmentGeometryHashesDistinct,
  allFileHashesDistinct, allGarmentGeometryHashesDistinct, textureImagesTotal: models.reduce((sum, model) => sum + model.glb.textures + model.glb.images, 0),
  photoPlaneCandidatesTotal: models.reduce((sum, model) => sum + model.totals.photoPlaneCandidates, 0), models};
await fs.writeFile(path.join(evidenceDir, 'validation-photo-meshes.json'), JSON.stringify(report, null, 2));
if (!report.passed) process.exitCode = 1;
