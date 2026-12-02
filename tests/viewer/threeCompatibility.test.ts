import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import * as OLD from 'three-compat-180';
import { GLTFLoader as OldLoader } from 'three-compat-180/addons/loaders/GLTFLoader.js';
import { PLYLoader as OldPlyLoader } from 'three-compat-180/addons/loaders/PLYLoader.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';
import { loadModel, disposeModelResources } from '../../src/viewer/loaders';
import * as current from '../../src/viewer/modelLoader';
import { readLegacyModelTargets } from '../../src/viewer/compat180/proof';
import { assertTargetTables, snapshotTargets, rememberTextureOrigin } from '../../src/viewer/compat180/sceneProof';

const obj=()=>new TextEncoder().encode('o part\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
const pointOptions = { preservePointRgb: true as const };
const pointHeader = ['ply', 'format ascii 1.0', 'element vertex 256',
  'property float x', 'property float y', 'property float z',
  'property uchar red', 'property uchar green', 'property uchar blue', 'end_header'].join('\n') + '\n';
const pointBytes = () => new TextEncoder().encode(pointHeader +
  Array.from({ length: 256 }, (_, n) => `${n} 0 0 ${n} ${255 - n} ${n}`).join('\n') + '\n');
afterEach(()=>vi.restoreAllMocks());
function scene(interleaved=false) {
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',interleaved
    ?new THREE.InterleavedBufferAttribute(new THREE.InterleavedBuffer(new Float32Array([0,0,0,77,1,0,0,88,0,1,0,99]),4),3,0)
    :new THREE.Float32BufferAttribute([0,0,0,1,0,0,0,1,0],3));
  const root=new THREE.Group(),material=new THREE.MeshBasicMaterial();root.add(new THREE.Mesh(geometry,material));
  return {root,geometry,material};
}
describe('07j private actual180 proof and checked186 display',()=>{
  it('keeps all 256 admitted Native RGB values at actual180 precision without changing the source', async () => {
    const bytes = pointBytes(), before = bytes.slice();
    const old = new OldPlyLoader().parse(before.buffer);
    const loaded = await loadModel('ply', bytes, pointOptions);
    try {
      const geometry = (loaded.root as THREE.Points).geometry;
      const color = geometry.getAttribute('color');
      expect(loaded.kind).toBe('points');
      expect(Object.keys(geometry.attributes).sort()).toEqual(['color', 'position']);
      expect(color.array).toBeInstanceOf(Float32Array);
      expect(color.normalized).toBe(false);
      expect(color.array).toEqual(old.getAttribute('color').array);
      expect(bytes).toEqual(before);
      expect(loaded.root).toBeInstanceOf(THREE.Points);
      expect(loaded.root).not.toBeInstanceOf(OLD.Points);
    } finally { disposeModelResources(loaded.root); old.dispose(); }
  });
  it('owns the Native color option and accepts admitted comments and CRLF without widening general PLY', async () => {
    const bytes = new TextEncoder().encode(new TextDecoder().decode(pointBytes())
      .replace('format ascii 1.0\n', 'comment source colors\nformat ascii 1.0\nobj_info point\n\n').replaceAll('\n', '\r\n'));
    const options = { ...pointOptions };
    const pending = loadModel('ply', bytes, options);
    delete (options as { preservePointRgb?: true }).preservePointRgb;
    const loaded = await pending;
    disposeModelResources(loaded.root);
    await expect(loadModel('ply', pointBytes())).rejects.toThrow('面・材質');
  });
  it.each([
    ['binary', (h: string) => h.replace('ascii', 'binary_little_endian')],
    ['face', (h: string) => h.replace('end_header', 'element face 0\nend_header')],
    ['alias', (h: string) => h.replace('uchar red', 'uchar diffuse_red')],
    ['float RGB', (h: string) => h.replaceAll('uchar', 'float')],
    ['RGBA', (h: string) => h.replace('end_header', 'property uchar alpha\nend_header')],
    ['no color', (h: string) => h.replace(/property uchar[^\n]*\n/g, '')],
    ['normal', (h: string) => h.replace('end_header', 'property float nx\nend_header')],
    ['long header', (h: string) => h.replace('end_header', 'comment ' + 'a'.repeat(65536) + '\nend_header')],
  ])('refuses %s before current PLY decoding when the Native option is used', async (_name, change) => {
    const parse = vi.spyOn(PLYLoader.prototype, 'parse');
    await expect(current.loadCurrentModel('ply', new TextEncoder().encode(change(pointHeader)), pointOptions)).rejects.toThrow('点群の色');
    expect(parse).not.toHaveBeenCalled();
  });
  it('rejects the Native option for other formats before either decoder starts', async () => {
    const decode = vi.spyOn(current, 'loadCurrentModel');
    await expect(loadModel('obj', obj(), pointOptions)).rejects.toThrow('点群の色');
    expect(decode).not.toHaveBeenCalled();
    await expect(current.loadCurrentModel('obj', obj(), pointOptions)).rejects.toThrow('点群の色');
  });
  it('disposes a current PLY result without unquantized RGB before it can escape', async () => {
    const geometry = new PLYLoader().parse(pointBytes().buffer);
    const dispose = vi.spyOn(geometry, 'dispose');
    vi.spyOn(PLYLoader.prototype, 'parse').mockReturnValue(geometry);
    await expect(loadModel('ply', pointBytes(), pointOptions)).rejects.toThrow('点群の色');
    expect(dispose).toHaveBeenCalledOnce();
  });
  it('refuses a different current working color space and frees its parsed geometry', async () => {
    const parse = PLYLoader.prototype.parse;
    let dispose: ReturnType<typeof vi.spyOn> | undefined;
    vi.spyOn(PLYLoader.prototype, 'parse').mockImplementation(function(this: PLYLoader, bytes) {
      const geometry = parse.call(this, bytes);
      dispose = vi.spyOn(geometry, 'dispose');
      return geometry;
    });
    const enabled = THREE.ColorManagement.enabled;
    try {
      THREE.ColorManagement.enabled = false;
      await expect(loadModel('ply', pointBytes(), pointOptions)).rejects.toThrow('点群の色');
      expect(dispose).toHaveBeenCalledOnce();
    } finally { THREE.ColorManagement.enabled = enabled; }
  });
  it.each(['color', 'position', 'options', 'cancel'] as const)('still rejects %s changes after current Point decoding and disposes the result', async change => {
    const decode = current.loadCurrentModel, controller = new AbortController();
    let geometryDispose: ReturnType<typeof vi.spyOn> | undefined, materialDispose: ReturnType<typeof vi.spyOn> | undefined;
    vi.spyOn(current, 'loadCurrentModel').mockImplementation(async (format, bytes, deps) => {
      const loaded = await decode(format, bytes, deps), points = loaded.root as THREE.Points;
      geometryDispose = vi.spyOn(points.geometry, 'dispose');
      materialDispose = vi.spyOn(points.material as THREE.Material, 'dispose');
      if (change === 'options') delete (deps as { preservePointRgb?: true }).preservePointRgb;
      else if (change === 'cancel') controller.abort();
      else points.geometry.getAttribute(change).setX(1, 0.5);
      return loaded;
    });
    await expect(loadModel('ply', pointBytes(), { ...pointOptions, signal: controller.signal })).rejects.toThrow();
    expect(geometryDispose).toHaveBeenCalledOnce();
    expect(materialDispose).toHaveBeenCalledOnce();
  });
  it('constructs180 loader/helpers with180 constructors, separate from186',async()=>{
    expect(THREE.REVISION).toBe('186');expect(OLD.REVISION).toBe('180');
    const old=await new OldLoader().parseAsync(JSON.stringify({asset:{version:'2.0'},scenes:[{}],scene:0}),'');
    expect(old.scene).toBeInstanceOf(OLD.Object3D);expect(old.scene).not.toBeInstanceOf(THREE.Object3D);
    const bytes=obj(),before=bytes.slice(),pending=readLegacyModelTargets('obj',bytes);bytes.fill(0);
    const rows=await pending;expect(rows).toHaveLength(1);expect(rows[0]!.kind).toBe('mesh');expect(rows[0]!.v1Key).toBe('m/part/0');
    const model=await loadModel('obj',before);expect(model.root).toBeInstanceOf(THREE.Object3D);expect(model.root).not.toBeInstanceOf(OLD.Object3D);disposeModelResources(model.root);
  });
  it('compares logical interleaved components, but rejects changed geometry',()=>{
    const a=scene(),b=scene(true);
    try{expect(()=>assertTargetTables(snapshotTargets(a.root),snapshotTargets(b.root))).not.toThrow();
      b.geometry.getAttribute('position').setX(1,2);expect(()=>assertTargetTables(snapshotTargets(a.root),snapshotTargets(b.root))).toThrow('面・材質');}
    finally{disposeModelResources(a.root);disposeModelResources(b.root);}
  });
  it('reads one shared position attribute once per snapshot and detects a later change', () => {
    const { root, geometry, material } = scene(), other = new THREE.BufferGeometry();
    const position = geometry.getAttribute('position'), read = vi.spyOn(position, 'getX');
    other.setAttribute('position', position);
    root.add(new THREE.Mesh(other, material));
    try {
      const before = snapshotTargets(root);
      expect(before.rows).toHaveLength(2);
      expect(read).toHaveBeenCalledTimes(position.count);
      position.setX(1, 2);
      expect(() => assertTargetTables(before, snapshotTargets(root))).toThrow('面・材質');
      expect(read).toHaveBeenCalledTimes(2 * position.count);
    } finally { disposeModelResources(root); }
  });
  it('checks the expected properties at each shared material slot and observes later edits', () => {
    const { root, geometry, material } = scene();
    root.add(new THREE.Mesh(geometry, material));
    try {
      material.opacity = 0.4;
      const before = snapshotTargets(root);
      const expected = before.rows.map((row, i) => i === 0 ? row : { ...row, materialKeys: row.materialKeys.filter(k => k !== 'opacity') });
      expect(() => snapshotTargets(root, expected)).toThrow('新しい材質');
      material.opacity = 0.6;
      expect(() => assertTargetTables(before, snapshotTargets(root))).toThrow('面・材質');
    } finally { disposeModelResources(root); }
  });
  it('retains cloned-UV image identity and refuses an absent/swapped image source',()=>{
    const a=scene(),b=scene();
    const first=new THREE.Texture({width:1,height:1}),other=new THREE.Texture({width:1,height:1});
    rememberTextureOrigin(first,'gltf-image:0');rememberTextureOrigin(other,'gltf-image:1');a.material.map=first;b.material.map=first.clone();
    try{expect(()=>assertTargetTables(snapshotTargets(a.root),snapshotTargets(b.root))).not.toThrow();
      b.material.map=other;expect(()=>assertTargetTables(snapshotTargets(a.root),snapshotTargets(b.root))).toThrow('面・材質');
      b.material.map=new THREE.Texture({width:1,height:1});expect(()=>snapshotTargets(b.root)).toThrow('元参照');}
    finally{disposeModelResources(a.root);disposeModelResources(b.root);other.dispose();}
  });
  it('detects inherited visibility and authored light changes',()=>{
    const a=scene(),b=scene(),light=new THREE.PointLight(0xffffff,1);b.root.add(light);
    try{expect(()=>assertTargetTables(snapshotTargets(a.root),snapshotTargets(b.root))).toThrow('照明');
      a.root.add(new THREE.PointLight(0xffffff,1));expect(()=>assertTargetTables(snapshotTargets(a.root),snapshotTargets(b.root))).not.toThrow();
      b.root.visible=false;expect(()=>assertTargetTables(snapshotTargets(a.root),snapshotTargets(b.root))).toThrow();}
    finally{disposeModelResources(a.root);disposeModelResources(b.root);}
  });
  it('disposes an unaccepted186 model and does not expose it',async()=>{
    const invalid=scene();invalid.root.children[0]!.name='wrong target';const geometry=vi.spyOn(invalid.geometry,'dispose'),material=vi.spyOn(invalid.material,'dispose');
    vi.spyOn(current,'loadCurrentModel').mockResolvedValue({root:invalid.root,materials:[],stats:{vertices:3,triangles:1,points:0,meshes:1},kind:'mesh',warnings:[]});
    await expect(loadModel('obj',obj())).rejects.toThrow();expect(geometry).toHaveBeenCalledOnce();expect(material).toHaveBeenCalledOnce();
  });
  it('does not start either decoder for a cancelled preparation',async()=>{
    const signal=AbortSignal.abort(),decode=vi.spyOn(current,'loadCurrentModel');
    await expect(loadModel('obj',obj(),{signal})).rejects.toMatchObject({name:'AbortError'});expect(decode).not.toHaveBeenCalled();
  });
  it('settles and closes unused MTL images before the next engine starts',async()=>{
    const bitmaps: {close:ReturnType<typeof vi.fn>}[]=[];
    function textureLoader(engine: typeof THREE | typeof OLD) {
      const mockedEngine=engine as unknown as typeof THREE;
      return vi.spyOn(mockedEngine.TextureLoader.prototype,'load').mockImplementation(function(this: THREE.TextureLoader, url, done?) {
        if(engine===THREE) expect(bitmaps.slice(0,2).every(image=>image.close.mock.calls.length===1)).toBe(true);
        const image={width:1,height:1,close:vi.fn()};bitmaps.push(image);
        const texture=new mockedEngine.Texture() as ReturnType<THREE.TextureLoader['load']>;this.manager.itemStart(url);
        queueMicrotask(()=>{texture.source.data=image as unknown as HTMLImageElement;done?.(texture);this.manager.itemEnd(url);});return texture;
      });
    }
    textureLoader(OLD);textureLoader(THREE);
    const bytes=new TextEncoder().encode('o part\nusemtl used\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
    const model=await loadModel('obj',bytes,{mtlText:'newmtl used\nmap_Kd data:image/png;base64,AA==\nnewmtl unused\nmap_Kd data:image/png;base64,AQ==\n'});
    expect(bitmaps).toHaveLength(4);expect(bitmaps.slice(2).every(image=>image.close.mock.calls.length===0)).toBe(true);
    disposeModelResources(model.root);expect(bitmaps.every(image=>image.close.mock.calls.length===1)).toBe(true);
  });
  it('owns a late MTL image through cancellation and never starts186',async()=>{
    const image={width:1,height:1,close:vi.fn()},controller=new AbortController();let finish=()=>{};
    vi.spyOn(OLD.TextureLoader.prototype,'load').mockImplementation(function(this:OLD.TextureLoader,url,done){
      const texture=new OLD.Texture();this.manager.itemStart(url);
      finish=()=>{texture.image=image;done?.(texture);this.manager.itemEnd(url);};return texture;
    });
    const currentDecode=vi.spyOn(current,'loadCurrentModel');let settled=false;
    const pending=loadModel('obj',obj(),{signal:controller.signal,mtlText:'newmtl unused\nmap_Kd data:image/png;base64,AA==\n'});
    const result=pending.catch(error=>{settled=true;return error;});
    await vi.waitFor(()=>expect(OLD.TextureLoader.prototype.load).toHaveBeenCalledOnce());controller.abort();
    await Promise.resolve();expect(settled).toBe(false);expect(currentDecode).not.toHaveBeenCalled();
    finish();expect(await result).toMatchObject({name:'AbortError'});expect(image.close).toHaveBeenCalledOnce();expect(currentDecode).not.toHaveBeenCalled();
  });
});
