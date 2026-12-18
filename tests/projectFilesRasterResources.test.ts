import {afterEach,describe,expect,it,vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {createRasterResources,RasterResourceError} from '../src/viewer/rasterResources';
import {createRasterDecoders} from '../src/projectFiles/rasterDecoders';
import {inspectProjectMedia,prepareProjectMedia,mediaDisplayDimensions} from '../src/projectFiles/media';
import {heicStructure} from '../src/projectFiles/heic';
import {photoFixtures} from './helpers/photoFixtures';
import {inspectValidationJpeg} from '../src/projectFiles/jpeg';
import {jpegBytes} from './helpers/jpegFixtures';
import {createMediaPreviewResources} from '../src/ui/projectScene/mediaPreviewResources';

const limits={maxFileBytes:64*1024*1024,maxJsonBytes:4*1024*1024,maxItems:100000,maxValues:8000000,maxPixels:16777216};
const heic=new Uint8Array(readFileSync(new URL('./fixtures/daily-media/owned-still.heic',import.meta.url)));
const shape=heicStructure(heic,limits),gate=<T=void>()=>{let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>{resolve=r;});return{promise,resolve};};
afterEach(()=>vi.unstubAllGlobals());

describe('existing still-image validation shares workspace resources (native codecs injected)',()=>{
  it('closes native texture checks before admitting the next image, including late abort and wrong dimensions', async () => {
    const bytes = jpegBytes('rgb-progressive');
    const raster = createRasterResources({cpuBytes: 8 * 4 * 4 + bytes.length * 2, gpuBytes:0});
    const decoder = createRasterDecoders(limits, raster).jpeg;
    const started = gate(), finish = gate(), controller = new AbortController();
    let live = 0, high = 0;
    const close = vi.fn(() => { live--; });
    const native = vi.fn(async () => {
      high = Math.max(high, ++live);
      if (native.mock.calls.length === 1) { started.resolve(); await finish.promise; }
      return { width:8, height:4, close };
    });
    vi.stubGlobal('createImageBitmap', native);
    const aborted = decoder(bytes, 'glb-texture', controller.signal);
    await started.promise;
    controller.abort();
    expect(raster.snapshot().cpuBytes).toBeGreaterThan(0);
    const next = Promise.all([decoder(bytes,'glb-texture'),decoder(bytes,'glb-texture')]);
    finish.resolve();
    await expect(aborted).rejects.toMatchObject({name:'AbortError'});
    const images = await next;
    expect(high).toBe(1);
    expect(live).toBe(0);
    expect(raster.snapshot().cpuBytes).toBe(0);
    images.forEach(image => image.close());
    expect(close).toHaveBeenCalledTimes(3);
    const badClose = vi.fn();
    native.mockResolvedValueOnce({width:0,height:0,close:badClose});
    await expect(inspectValidationJpeg(bytes,limits,'glb-texture',decoder)).rejects.toThrow('JPEGの画像を表示できません');
    expect(badClose).toHaveBeenCalledOnce();
    expect(raster.snapshot().cpuBytes).toBe(0);
    await raster.dispose();
  });
  it('returns control after closing a large texture without admitting the next image in the same turn', async () => {
    const raster = createRasterResources({cpuBytes: 40 * 1024 * 1024, gpuBytes:0});
    const decoder = createRasterDecoders(limits, raster).png;
    const header = Uint8Array.of(137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,8,0,0,0,8,0);
    const order: string[] = [];
    const native = vi.fn(async () => {
      order.push('start');
      return { width:2048, height:2048, close() {
        order.push('close');
        setTimeout(() => order.push('turn'), 0);
      } };
    });
    vi.stubGlobal('createImageBitmap', native);
    await Promise.all([decoder(header), decoder(header)]);
    expect(order).toEqual(['start','close','turn','start','close','turn']);
    expect(raster.snapshot().leases).toBe(0);
    await raster.dispose();
  });
  it('removes a queued photo-return texture before it can take the decoder from the next photo', async () => {
    const raster = createRasterResources({ cpuBytes: 20000000, gpuBytes: 0 });
    const decoder = createRasterDecoders(limits, raster).jpeg;
    const started = gate(), finish = gate(), controller = new AbortController(), close = vi.fn();
    const first = raster.decode('retry', async () => { started.resolve(); await finish.promise; }, () => {});
    await started.promise;
    const native = vi.fn(async () => ({ width: 8, height: 4, close }));
    vi.stubGlobal('createImageBitmap', native);
    const jpeg = jpegBytes('rgb-progressive');
    const pending = decoder(jpeg, 'glb-texture', controller.signal);
    expect(raster.snapshot().queued).toBe(1);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(raster.snapshot().queued).toBe(0);
    const photo = decoder(jpeg, 'photo');
    finish.resolve();
    await first;
    (await photo).close();
    expect(native).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    await raster.dispose();
    expect(raster.snapshot().cpuBytes).toBe(0);
  });
  it('retains a cancelled HEIC decode until native settlement, and serializes a queued GIF',async()=>{
    const raster=createRasterResources({cpuBytes:20000000,gpuBytes:0}),decoders=createRasterDecoders(limits,raster),started=gate(),finish=gate<ImageBitmap>(),closed=vi.fn();
    const gif=Uint8Array.from(atob(photoFixtures.find(p=>p.name==='gif-animated')!.base64),c=>c.charCodeAt(0));
    const native=vi.fn(async(blob:Blob)=>{if(blob.type==='image/heic'){started.resolve();return finish.promise;}return{width:8,height:4,close:closed} as unknown as ImageBitmap;});
    vi.stubGlobal('createImageBitmap',native);const controller=new AbortController();
    const first=inspectProjectMedia(heic,limits,decoders.png,decoders.jpeg,decoders.photo,decoders.media,controller.signal),rejected=expect(first).rejects.toMatchObject({name:'AbortError'});
    await started.promise;controller.abort();await rejected;
    expect(raster.snapshot().active).toBe(true);expect(raster.snapshot().cpuBytes).toBeGreaterThan(0);
    const next=decoders.photo(gif,'image/gif');expect(native).toHaveBeenCalledTimes(1);
    finish.resolve({width:shape.width,height:shape.height,close:closed} as unknown as ImageBitmap);
    const image=await next;expect(native).toHaveBeenCalledTimes(2);expect(closed).toHaveBeenCalledTimes(1);image.close();
    await raster.dispose();expect(closed).toHaveBeenCalledTimes(2);expect(raster.snapshot().cpuBytes).toBe(0);
  });
  it('refuses the HEIC item-copy parser before native work and keeps resource failures identifiable',async()=>{
    const raster=createRasterResources({cpuBytes:limits.maxValues-1,gpuBytes:0}),decoders=createRasterDecoders(limits,raster),native=vi.fn();vi.stubGlobal('createImageBitmap',native);
    await expect(inspectProjectMedia(heic,limits,decoders.png,decoders.jpeg,decoders.photo,decoders.media)).rejects.toBeInstanceOf(RasterResourceError);
    expect(native).not.toHaveBeenCalled();expect(raster.snapshot().cpuBytes).toBe(0);await raster.dispose();
  });
  it('owns the HEIC canvas until a late toBlob callback after cancellation',async()=>{
    const raster=createRasterResources({cpuBytes:20000000,gpuBytes:0}),decoders=createRasterDecoders(limits,raster),encoding=gate(),closed=vi.fn();let callback!:(blob:Blob|null)=>void;
    const bitmap={width:shape.width,height:shape.height,close:closed};
    const canvas={width:0,height:0,getContext:()=>({drawImage(source:unknown){expect(source).toBe(bitmap);}}),toBlob(done:typeof callback){callback=done;encoding.resolve();}};
    vi.stubGlobal('document',{createElement:()=>canvas});vi.stubGlobal('createImageBitmap',async()=>bitmap);
    const controller=new AbortController(),prepared=prepareProjectMedia(heic,limits,decoders.png,decoders.jpeg,decoders.photo,decoders.media,controller.signal),rejected=expect(prepared).rejects.toMatchObject({name:'AbortError'});
    await encoding.promise;controller.abort();await rejected;expect(raster.snapshot().active).toBe(true);expect(raster.snapshot().cpuBytes).toBeGreaterThan(0);expect(closed).not.toHaveBeenCalled();
    callback(null);await raster.decode('retry',async()=>{},()=>{});expect(canvas.width).toBe(0);expect(canvas.height).toBe(0);expect(closed).toHaveBeenCalledOnce();expect(raster.snapshot().cpuBytes).toBe(0);await raster.dispose();
  });
  it('uses the bounded host dimensions for old native-only HEIC thumbnails and original ownership',async()=>{
    const raster=createRasterResources({cpuBytes:20000000,gpuBytes:0}),derive=vi.fn(async()=>new Blob(['derived'],{type:'image/png'}));
    const nodes:{src:string;decode():Promise<void>;removeAttribute(name:string):void;remove():void}[]=[],document={createElement(){const node={src:'',naturalWidth:96,naturalHeight:64,decode:async()=>{},removeAttribute(){this.src='';},remove(){}};nodes.push(node);return node;}} as unknown as Document;
    const dimensions=vi.fn((bytes:Uint8Array,mime:string)=>mediaDisplayDimensions(bytes,mime,limits,raster)),manager=createMediaPreviewResources(document,raster,{derive,dimensions}),source=()=>Promise.resolve(new Blob([heic.slice().buffer],{type:'image/heic'}));
    const thumb=manager.thumbnail('old-unpaired',source);expect((await thumb.ready).type).toBe('image/png');expect(derive).toHaveBeenCalledOnce();expect(dimensions).toHaveBeenCalledOnce();
    const original=manager.original(source);await original.ready;expect(nodes[0]!.src).toMatch(/^blob:/);expect(raster.snapshot().cpuBytes).toBeGreaterThan(0);original.release();expect(nodes[0]!.src).toBe('');
    thumb.release();await manager.dispose();await raster.dispose();expect(raster.snapshot().cpuBytes).toBe(0);
  });
});
