import {ownedServer} from '../offline-e2e/server';
import { finishCaptionEditing, chooseHomeFiles, revealFileSurface, revealModelManagement, lookAlongFront } from './workspaceUi';
import {test,expect,type Page,type TestInfo} from '@playwright/test';
import {createHash} from 'node:crypto';
import {openAsBlob} from 'node:fs';
import * as A from '@automerge/automerge';
import {BackupArchive} from '../../src/projectPackage/backupArchive';
import {validationMetadataLimits} from '../../src/projectFiles/validation';
import {smallPng,texturedTriangleGlb} from './fixtures';


for (const [size,mime] of [[2048,'image/png'],[4096,'image/png'],[4096,'image/jpeg']] as const) test(mime === 'image/jpeg'
  ? 'A lost 2D JPEG source stops the first upload and retries in bounded bands'
  : size === 2048
  ? 'A single large PNG streams in bounded bands and releases the close-up on zoom out'
  : 'A 4K PNG uses visible pages without a full GPU image and releases the table on zoom out', async ({ page }) => {
  const server = await ownedServer('desktop-dist');
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.goto(server.url);
    const encoded = await page.evaluate(({size,mime}) => {
      const gl = WebGL2RenderingContext.prototype;
      const state = (window as any).uploads = { max: 0, transfers: 0, full: 0, pages: 0, retired: 0, grouped: 0, overview: [] as number[], bands: 0, runs: 0 };
      let clockOffset = 0;
      if (mime === 'image/jpeg') {
        const now = performance.now.bind(performance);
        performance.now = () => now() + clockOffset;
        const proto = CanvasRenderingContext2D.prototype, lost = proto.isContextLost;
        const draw = proto.drawImage;
        proto.drawImage = function (this: CanvasRenderingContext2D, ...args: any[]) {
          if (this.canvas.height === 136 && args[3] > 136 && args[3] === args[7]) state.grouped++;
          return Reflect.apply(draw, this, args);
        };
        proto.isContextLost = function () {
          if (this.canvas.width === size && this.canvas.height < size) {
            proto.isContextLost = lost;
            return true;
          }
          return lost.call(this);
        };
      }
      let queued = 0, sourceRows = 0;
      const fence = gl.fenceSync;
      gl.fenceSync = function (condition, flags) {
        if (queued) state.overview.push(queued);
        queued = 0;
        return fence.call(this,condition,flags);
      };
      const upload = gl.texSubImage2D, allocate = gl.texStorage2D, free = gl.deleteTexture;
      const large = new Set<WebGLTexture>();
      gl.texSubImage2D = function (this: WebGL2RenderingContext, ...args: any[]) {
        const raw = args[6] === this.RGBA && args[7] === this.UNSIGNED_BYTE && args[8] instanceof Uint8Array && args[8].byteLength > 4;
        const pixels = raw ? {width:args[4],height:args[5]} : args.at(-1);
        if (raw || pixels instanceof ImageBitmap || pixels instanceof ImageData || pixels instanceof HTMLCanvasElement) {
          if (pixels instanceof HTMLCanvasElement) clockOffset += 20;
          if (raw) {
            if (args.length === 10) state.runs++; else state.bands++;
            state.max = Math.max(state.max, args[8].byteLength);
          }
          if (pixels.width === size && sourceRows < size) {
            sourceRows += pixels.height;
            queued += pixels.width * pixels.height * 4;
          }
          state.max = Math.max(state.max, pixels.width * pixels.height * 4);
          state.transfers++;
        }
        return Reflect.apply(upload, this, args);
      };
      gl.texStorage2D = function (target, levels, format, width, height) {
        if (width === size && height === width && levels === Math.log2(size)+1) {
          state.full++;
          large.add(this.getParameter(this.TEXTURE_BINDING_2D));
        }
        if (width === 32 && height === 32 && format === this.RGBA32F) {
          state.pages++;
          large.add(this.getParameter(this.TEXTURE_BINDING_2D));
        }
        return allocate.call(this, target, levels, format, width, height);
      };
      gl.deleteTexture = function (texture) {
        if (texture && large.delete(texture)) state.retired++;
        return free.call(this, texture);
      };
      const image = document.createElement('canvas');
      image.width = image.height = size;
      const ctx = image.getContext('2d')!;
      ctx.fillStyle = '#187ba5'; ctx.fillRect(0, 0, size, size);
      ctx.fillStyle = '#feb721'; ctx.fillRect(0, size/2-23, size, 46);
      return image.toDataURL(mime).split(',')[1]!;
    },{size,mime});
    await chooseHomeFiles(page, { name:'帯.glb', mimeType:'model/gltf-binary', buffer:texturedTriangleGlb(Buffer.from(encoded,'base64'),mime) });
    await page.getByLabel('プロジェクト名',{exact:true}).fill('画像の細部');
    await page.getByRole('button',{name:'プロジェクトを作成',exact:true}).click();
    const canvas = page.locator('canvas[aria-label="3Dモデルの表示"]');
    if (mime === 'image/jpeg') {
      const retry = page.getByRole('button',{name:'3D表示を再試行',exact:true});
      await expect(retry).toBeVisible();
      expect(await page.evaluate(() => (window as any).uploads.transfers)).toBe(0);
      await retry.click();
    }
    await expect(canvas).toHaveAttribute('aria-busy','false');
    await lookAlongFront(page);
    await expect.poll(() => page.evaluate(() => (window as any).uploads.transfers)).toBeGreaterThanOrEqual(4);
    await expect(canvas).not.toHaveAttribute('data-texture-detail','pending');
    const before = await canvas.screenshot();
    if (size === 4096) {
      await page.evaluate(mime => {
        if (mime === 'image/png') {
          const crop = window.createImageBitmap;
          window.createImageBitmap = ((...args: unknown[]) => {
            if (args[0] instanceof ImageBitmap) {
              window.createImageBitmap = crop;
              return Promise.reject(new DOMException('crop failed'));
            }
            return Reflect.apply(crop, window, args);
          }) as typeof createImageBitmap;
          return;
        }
        const proto = CanvasRenderingContext2D.prototype, lost = proto.isContextLost;
        proto.isContextLost = function () {
          if (this.canvas.height === 136) {
            proto.isContextLost = lost;
            return true;
          }
          return lost.call(this);
        };
      }, mime);
    }
    await canvas.hover();
    await page.mouse.wheel(0,-2000);
    await expect.poll(() => page.evaluate(size => size === 2048 ? (window as any).uploads.full : (window as any).uploads.pages,size)).toBeGreaterThan(0);
    if (size === 4096) {
      await expect(canvas).toHaveAttribute('data-texture-detail','limited');
      await expect(canvas).toHaveAttribute('data-texture-detail-failure','source');
      await expect(canvas).toHaveAttribute('aria-busy','false');
      await expect(page.getByText(/細部を読み込めませんでした。/)).toBeVisible();
      const retry = page.getByRole('button',{name:'3D表示を再試行',exact:true});
      const retained = await canvas.screenshot();
      expect(retained).not.toEqual(before);
      expect(await page.evaluate(() => (window as any).uploads)).toMatchObject({ pages:1, retired:1 });
      const grouped = await page.evaluate(() => (window as any).uploads.grouped);
      await retry.click();
      await expect.poll(() => page.evaluate(() => (window as any).uploads.pages)).toBe(2);
      await expect(canvas).not.toHaveAttribute('data-texture-detail', /.+/);
      await expect(retry).toBeHidden();
      await expect(canvas).not.toHaveAttribute('data-texture-detail-failure', /.+/);
      if (mime === 'image/jpeg') {
        const upload = await page.evaluate(() => (window as any).uploads);
        expect(upload.grouped).toBeGreaterThan(grouped);
        expect(upload.bands).toBeGreaterThan(0);
        expect(upload.runs).toBeGreaterThan(0);
      }
    }
    await expect(canvas).not.toHaveAttribute('data-texture-detail','pending');
    expect(await canvas.screenshot()).not.toEqual(before);
    await page.mouse.wheel(0,2400);
    await expect.poll(() => page.evaluate(() => (window as any).uploads.retired)).toBeGreaterThan(size === 4096 ? 1 : 0);
    await expect(canvas).not.toHaveAttribute('data-texture-detail','pending');
    await expect(canvas).toHaveAttribute('aria-busy','false');
    if (size === 4096) {
      const { full, pages, retired, overview } = await page.evaluate(() => (window as any).uploads);
      expect(overview[0]).toBeLessThanOrEqual(2*1024*1024);
      expect(Math.max(...overview)).toBeLessThanOrEqual(8*1024*1024);
      expect(overview.reduce((n:number,b:number)=>n+b,0)).toBe(size*size*4);
      expect(full).toBe(0);
      expect(retired).toBe(pages);
      // A contradictory crop or a driver error must never leave a false
      // indication that the retained view is safe.
      await page.evaluate(mime => {
        if (mime === 'image/png') {
          const crop = window.createImageBitmap;
          window.createImageBitmap = ((...args: unknown[]) => {
            if (args[0] instanceof ImageBitmap) {
              window.createImageBitmap = crop;
              return crop(args[0], 0, 0, 1, 1);
            }
            return Reflect.apply(crop, window, args);
          }) as typeof createImageBitmap;
        } else {
          const proto = WebGL2RenderingContext.prototype, allocate = proto.texStorage2D;
          proto.texStorage2D = function (...args) {
            const result = allocate.apply(this, args);
            if (args[2] === this.RGBA32F && args[3] === 32 && args[4] === 32) {
              proto.texStorage2D = allocate;
              const read = proto.getError;
              proto.getError = function () {
                proto.getError = read;
                (window as any).uploads.gpuError = true;
                return this.OUT_OF_MEMORY;
              };
            }
            return result;
          };
        }
      }, mime);
      await canvas.hover();
      await page.mouse.wheel(0, -2400);
      if (mime === 'image/jpeg') await expect.poll(() => page.evaluate(() => (window as any).uploads.gpuError)).toBe(true);
      await expect(page.locator('.lv-project-viewport-status')).toContainText('3D表示を停止しました。');
      await expect(canvas).not.toHaveAttribute('data-texture-detail','limited');
    }
    expect(await page.evaluate(() => (window as any).uploads.max)).toBeLessThanOrEqual(4*1024*1024);
    expect(errors).toEqual([]);
  } finally { await server.stop(); }
});

const ply=Buffer.from('ply\nformat ascii 1.0\nelement vertex 5\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n0 0 0 255 0 0\n-1 -1 0 0 255 0\n1 -1 0 0 0 255\n-1 1 0 255 255 0\n1 1 0 255 0 255\n');
async function backup(page:Page,info:TestInfo,name:string){
 const menu=page.locator('details.lv-project-files');if(!await menu.evaluate(n=>(n as HTMLDetailsElement).open))await menu.locator(':scope > summary').click();
 const files=page.getByRole('region',{name:'ファイル',exact:true});if(!await revealFileSurface(page,'保存')) await files.getByRole('button',{name:'保存',exact:true}).click();
 const primary=files.getByRole('button',{name:'ファイルに保存',exact:true});await expect(primary).toBeEnabled({timeout:90_000});
 const [download]=await Promise.all([page.waitForEvent('download'),primary.click()]);const path=info.outputPath(name+'.zip');await download.saveAs(path);
 await expect(files.locator('.lv-operation-status')).toHaveAttribute('data-busy','false',{timeout:90_000});
 return BackupArchive.inspect(await openAsBlob(path),validationMetadataLimits);
}
test('PCでモデル読込中も記録を検索・閲覧し、準備済み点群を操作でき、完了後の保存内容が変わらない',async({page,context},info)=>{
 test.setTimeout(300_000);A.getHeads(A.init());const server=await ownedServer('offline-desktop-dist');try{const errors:string[]=[],remote:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 await context.route('**/*',route=>{const url=new URL(route.request().url());if(url.origin===new URL(server.url).origin||['blob:','data:'].includes(url.protocol))return route.continue();remote.push(url.origin);return route.abort();});
 await context.addInitScript(()=>{
  const original=window.createImageBitmap.bind(window) as(...args:any[])=>Promise<ImageBitmap>;const pending:(()=>void)[]=[];
  (window as any).__heldBitmaps=0;(window as any).__releaseBitmaps=()=>{sessionStorage.removeItem('lv-test-hold-bitmaps');for(const release of pending.splice(0))release();};
  window.createImageBitmap=((...args:any[])=>{if(!sessionStorage.getItem('lv-test-hold-bitmaps'))return original(...args);
   (window as any).__heldBitmaps++;return new Promise<ImageBitmap>((resolve,reject)=>{pending.push(()=>{original(...args).then(resolve,reject);});});}) as typeof createImageBitmap;
 });
 await page.goto(server.url+'?timings=1');await chooseHomeFiles(page, {name:'先に見える点群.ply',mimeType:'application/ply',buffer:ply});
 await page.getByLabel('プロジェクト名',{exact:true}).fill('読み込み中の作業');await page.getByRole('button',{name:'プロジェクトを作成',exact:true}).click();
 const status=page.locator('.lv-project-viewport-status'),canvas=page.getByLabel('3Dモデルの表示',{exact:true});await expect(status).toHaveAttribute('data-busy','false',{timeout:90_000});
 await lookAlongFront(page);await page.getByRole('button',{name:'新規ピンを追加',exact:true}).click();const box=(await canvas.boundingBox())!;await canvas.click({position:{x:box.width/2,y:box.height/2}});
 await page.getByRole('button',{name:'ここに記録を作る',exact:true}).click();await expect(page.getByText('ピンの位置を確定しました。',{exact:true})).toBeVisible();
 const detail=page.getByRole('region',{name:'記録の詳細',exact:true});await detail.getByLabel('タイトル',{exact:true}).fill('先に読める記録');await detail.getByLabel('本文',{exact:true}).fill('読み込み途中もこの文章を読めます');await finishCaptionEditing(page, {});
 const image=page.waitForEvent('filechooser');await page.getByLabel('メディアを追加',{exact:true}).click();await(await image).setFiles({name:'写真.png',mimeType:'image/png',buffer:smallPng()});await finishCaptionEditing(page, {});
 await page.getByRole('tab',{name:'モデル',exact:true}).click();const model=page.waitForEvent('filechooser');await revealModelManagement(page); await page.getByRole('button',{name:'3Dモデルを追加',exact:true}).click();await(await model).setFiles({name:'後から表示する面.glb',mimeType:'model/gltf-binary',buffer:texturedTriangleGlb()});await expect(page.getByText('モデルを追加しました。',{exact:true})).toBeVisible({timeout:90_000});
 const before=await backup(page,info,'before-loading');await page.evaluate(()=>sessionStorage.setItem('lv-test-hold-bitmaps','1'));await page.reload();
 await expect(page.getByRole('heading',{name:'プロジェクト名',exact:true})).toHaveText('読み込み中の作業',{timeout:90_000});await expect.poll(()=>page.evaluate(()=>(window as any).__heldBitmaps)).toBeGreaterThan(0);
 const search=page.getByRole('searchbox',{name:'検索',exact:true}),row=page.getByRole('list',{name:'記録一覧',exact:true}).locator('.lv-caption-select');
 await search.fill('存在しない言葉');await expect(row).toHaveCount(0);await search.fill('先に読める');await expect(row).toHaveCount(1);await row.click();await expect(detail.getByLabel('本文',{exact:true})).toHaveValue('読み込み途中もこの文章を読めます');
 await expect(detail.getByLabel('タイトル',{exact:true})).not.toBeEditable();await expect(detail.getByRole('button',{name:'変更を適用',exact:true,includeHidden:true})).toBeDisabled();await expect(page.getByRole('button',{name:'新規ピンを追加',exact:true})).toBeDisabled();await expect(status).toHaveAttribute('data-busy','true');await expect(canvas).toHaveAttribute('aria-busy','true');
 const pixels=await canvas.screenshot();expect(await canvas.evaluate(async(_node,png)=>{const image=new Image();image.src='data:image/png;base64,'+png;await image.decode();
  const copy=document.createElement('canvas');copy.width=image.width;copy.height=image.height;const context=copy.getContext('2d')!;context.drawImage(image,0,0);const bytes=context.getImageData(0,0,copy.width,copy.height).data;let red=0;for(let i=0;i<bytes.length;i+=4)if(bytes[i]!>200&&bytes[i+1]!<80&&bytes[i+2]!<80)red++;return red;},pixels.toString('base64'))).toBeGreaterThan(0);
 const initial=await canvas.screenshot();await lookAlongFront(page);const rotated=await canvas.screenshot();expect(createHash('sha256').update(rotated).digest('hex')).not.toBe(createHash('sha256').update(initial).digest('hex'));
 const axes=page.locator('.lv-camera-axes'),hand=page.getByRole('button',{name:'平行移動',exact:true});await expect(hand).toBeEnabled();for(const [control,dx,dy]of [[axes,35,15],[hand,20,-10]]as const){const prior=await canvas.screenshot();const rect=(await control.boundingBox())!;await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);await page.mouse.down();await page.mouse.move(rect.x+rect.width/2+dx,rect.y+rect.height/2+dy,{steps:5});await page.mouse.up();const next=await canvas.screenshot();expect(createHash('sha256').update(next).digest('hex')).not.toBe(createHash('sha256').update(prior).digest('hex'));}await expect(status).toHaveAttribute('data-busy','true');
 const menu=page.locator('details.lv-project-files');await menu.locator(':scope > summary').click();await expect(menu.getByRole('tablist',{name:'ファイルの操作',exact:true}).getByRole('tab',{name:'保存',exact:true})).toBeDisabled();
 await menu.locator(':scope > summary').click();
 expect(await status.evaluate(n=>getComputedStyle(n,'::before').animationName)).toBe('lv-operation-spin');await page.emulateMedia({reducedMotion:'reduce'});expect(await status.evaluate(n=>getComputedStyle(n,'::before').animationName)).toBe('none');await page.emulateMedia({reducedMotion:'no-preference'});
 await page.screenshot({path:info.outputPath('usable-while-loading.png'),fullPage:true});
 await page.evaluate(()=>(window as any).__releaseBitmaps());await expect(status).toHaveAttribute('data-busy','false',{timeout:90_000});await expect(status).toBeEmpty();await expect(detail.getByLabel('タイトル',{exact:true})).toBeEditable();await expect(search).toHaveValue('先に読める');await expect(detail.getByLabel('タイトル',{exact:true})).toHaveValue('先に読める記録');
 const after=await backup(page,info,'after-loading');expect(after.source.token).toBe(before.source.token);expect(after.source.originalChanges()).toEqual(before.source.originalChanges());
 await page.screenshot({path:info.outputPath('loaded-workspace.png'),fullPage:true});expect(errors).toEqual([]);expect(remote).toEqual([]);
 }finally{await server.stop();}
});
