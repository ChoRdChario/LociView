import { watchCandidatePolicy } from '../e2e/candidatePolicy';
import {test, createBrowserProfile} from '../helpers/browserProfile';
import { finishCaptionEditing, chooseHomeFiles, revealReviewFiles, chooseSharedScene, selectShareOutput, revealCaptionList, revealCoordinateAdd, revealFileSurface, revealProjectSelection, revealOfflineUtilities } from '../e2e/workspaceUi';
import {expect,chromium,type BrowserContext,type Page,type TestInfo} from '@playwright/test';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import * as A from '@automerge/automerge';
import {ownedServer} from './server';
import {triangleGlb,smallPng,nativeConversionBackup,nativeSpatialBackup} from '../e2e/fixtures';
import {largeGsFixture} from '../helpers/largeGsFixture';
import {WorkspaceArchive} from '../../src/projectPackage/workspaceArchive';
import {BackupArchive} from '../../src/projectPackage/backupArchive';
import {ReviewArchive} from '../../src/projectPackage/reviewArchive';
import {validationMetadataLimits as limits} from '../../src/projectFiles/validation';

const builds=()=>process.env.LOCIVIEW_OFFLINE_BUILDS!;
const offline=(p:Page)=>p.getByRole('region',{name:'オフライン利用',exact:true});
const detail=(p:Page)=>p.getByRole('region',{name:'記録の詳細',exact:true});
async function selected(p:Page,title:string){await expect(p.getByRole('heading',{name:'プロジェクト名',exact:true})).toHaveText(title,{timeout:180_000});await expect(p.getByLabel('3Dモデルの表示',{exact:true})).toHaveAttribute('aria-busy','false',{timeout:180_000});await expect(p.locator('.lv-project-viewport-status')).toBeEmpty({timeout:180_000});}
async function selectedWithStage(p:Page,title:string){
  await expect(p.getByRole('heading',{name:'プロジェクト名',exact:true})).toHaveText(title,{timeout:180_000});
  const stage=p.getByRole('button',{name:'3D',exact:true});
  if(await stage.isVisible()&&await stage.getAttribute('aria-pressed')!=='true')await stage.click();
  await selected(p,title);
}
async function ready(p:Page,text:string){await expect(p.getByText(text,{exact:true})).toBeVisible({timeout:180_000});await expect(p.locator('main.lv-project-workspace > header > p.lv-operation-status')).toHaveAttribute('data-busy','false');}
async function file(p:Page,path:string){await expect(p.getByLabel('ファイルを選択',{exact:true})).toBeEnabled();await chooseHomeFiles(p, path);}
async function home(p:Page){await revealProjectSelection(p);await p.getByRole('button',{name:/^(?:プロジェクトを選ぶ|ファイルを開く|別のプロジェクトを開く)$/}).click();await expect(p.getByRole('button', { name: 'ファイルを開く', exact: true })).toBeVisible();await expect(p.locator('.lv-validation-status')).toHaveAttribute('data-busy','false');}
async function output(p:Page,info:TestInfo,name:string){
  const menu=p.locator('details.lv-project-files');if(!await menu.evaluate(n=>(n as HTMLDetailsElement).open))await menu.locator(':scope > summary').click();
  const area=p.getByRole('region',{name:'ファイル',exact:true});if(!await revealFileSurface(p,'共有'))await area.getByRole('button',{name:'相手に渡す',exact:true}).click();await selectShareOutput(area, 'teamWorkspace');
  const [download]=await Promise.all([p.waitForEvent('download',{timeout:180_000}),area.locator('button.lv-file-primary').click()]);const path=info.outputPath(name+'.zip');await download.saveAs(path);expect(await download.failure()).toBeNull();await expect(area.locator('.lv-operation-status')).toHaveAttribute('data-busy','false',{timeout:180_000});await menu.getByRole('button',{name:'閉じる',exact:true}).click();return path;
}
async function changes(path:string){return(await WorkspaceArchive.inspect(new Blob([Uint8Array.from(await readFile(path)).buffer]),limits)).source.originalChanges();}
async function backup(p:Page,info:TestInfo,name:string){
  await revealFileSurface(p,'保存');const area=p.getByRole('region',{name:'ファイル',exact:true});
  const [download]=await Promise.all([p.waitForEvent('download',{timeout:180_000}),area.locator('button.lv-file-primary').click()]);
  const path=info.outputPath(name+'.zip');await download.saveAs(path);expect(await download.failure()).toBeNull();
  await expect(area.locator('.lv-operation-status')).toHaveAttribute('data-busy','false',{timeout:180_000});
  await p.locator('details.lv-project-files').getByRole('button',{name:'閉じる',exact:true}).click();return path;
}
async function launch(profile:string,url:string,disconnected=false,errors:string[]=[],touch=false){
  const context=await chromium.launchPersistentContext(profile,{channel:'chromium',headless:true,viewport:{width:1440,height:1000},...(touch?{hasTouch:true,isMobile:true,deviceScaleFactor:2}:{}),serviceWorkers:'allow',acceptDownloads:true,offline:disconnected});context.setDefaultTimeout(20_000);
  await watchCandidatePolicy(context, errors);
  await context.route('**/*',route=>{const u=new URL(route.request().url());return u.origin===new URL(url).origin||['blob:','data:'].includes(u.protocol)?route.continue():route.abort('blockedbyclient');});
  context.on('page',page=>page.on('pageerror',error=>errors.push(error.message)));for(const page of context.pages())page.on('pageerror',error=>errors.push(error.message));
  const page=context.pages()[0]??await context.newPage();return{context,page};
}
async function profile(){return await createBrowserProfile('of');}
const offlineStatus=(p:Page)=>offline(p).locator('[role="status"]');
async function prepare(p:Page){await revealOfflineUtilities(p);await expect(offlineStatus(p)).toContainText('アプリを保存しました。',{timeout:90_000});await expect(offline(p).getByRole('button',{name:'オフラインで使う準備',exact:true})).toHaveCount(0);}
async function utilities(p:Page){await revealOfflineUtilities(p);const settings=offline(p).locator(':scope > details');if(!await settings.evaluate(n=>(n as HTMLDetailsElement).open))await settings.locator(':scope > summary').click();return settings;}
async function repair(p:Page){const settings=await utilities(p);await settings.getByRole('button',{name:/^(?:更新を確認|再試行)$/}).click();}
async function dismissHeader(p:Page){for(const selector of ['details.lv-project-files','details[aria-label="ヘルプ"]','details[aria-label="設定"]']){const d=p.locator(selector);if(await d.count()&&await d.evaluate(n=>(n as HTMLDetailsElement).open))await d.locator(':scope > summary').click();}}
async function recheck(p:Page){const settings=await utilities(p);const diagnostics=settings.locator('details');if(!await diagnostics.evaluate(n=>(n as HTMLDetailsElement).open))await diagnostics.locator(':scope > summary').click();await settings.getByRole('button',{name:'準備状態を確認',exact:true}).click();}
async function cacheInventory(p:Page){return p.evaluate(async()=>{const result:Record<string,string[]>={};for(const name of await caches.keys())result[name]=(await(await caches.open(name)).keys()).map(r=>r.url).sort();return result;});}
async function controllerBuild(p:Page){return p.evaluate(async()=>{const worker=navigator.serviceWorker.controller;if(!worker)return null;return await new Promise<string>(resolve=>{const c=new MessageChannel();c.port1.onmessage=e=>{c.port1.close();resolve(e.data.build);};worker.postMessage('lociview-desktop-offline-state-1',[c.port2]);});});}

test('static data survives prepared cold offline Mesh/Point/500k SH4/Proxy/media work, initial conversion and same-address static return',async({},info)=>{
  test.setTimeout(1_200_000);A.getHeads(A.init());const server=await ownedServer('desktop-dist'),owned=await profile(),firstRecipient=await profile(),errors:string[]=[],stages:string[]=[];let context:BrowserContext|undefined,recipientContext:BrowserContext|undefined;
  const open=async(disconnected=false)=>{const result=await launch(owned,server.url,disconnected,errors,true);context=result.context;const response=await result.page.goto(server.url);if(disconnected)expect(response?.fromServiceWorker()).toBe(true);return result.page;};
  const close=async()=>{await context?.close();context=undefined;};
  const mark=(text:string)=>{stages.push(text);console.log(text);};
  try{
    let p=await open();const mesh=info.outputPath('基準.glb'),point=info.outputPath('点群.ply'),photo=info.outputPath('現地.png');await writeFile(mesh,triangleGlb());await writeFile(photo,smallPng());
    await writeFile(point,'ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n0 0 0 255 0 0\n-1 0 0 0 255 0\n1 0 0 0 0 255\n');
    const source=await largeGsFixture();await expect(p.getByLabel('ファイルを選択',{exact:true})).toBeEnabled();await chooseHomeFiles(p, [mesh,point,source]);await p.getByLabel('プロジェクト名',{exact:true}).fill('オフライン現地作業');await p.getByRole('button',{name:'プロジェクトを作成',exact:true}).click();await selected(p,'オフライン現地作業');mark('static: mixed500k Project created');
    await p.getByRole('tab',{name:'モデル',exact:true}).click();const models=p.getByRole('tabpanel',{name:'モデル',exact:true});await models.locator('.lv-model-select').filter({hasText:'500k'}).click();
    const chooser=p.waitForEvent('filechooser');await models.getByRole('button',{name:'ピン配置用モデルを追加',exact:true}).click();await(await chooser).setFiles(mesh);await models.getByRole('button',{name:'ピン配置用モデルを設定',exact:true}).click();await ready(p,'ピン配置用モデルを登録しました。');
    await p.getByRole('tab',{name:'記録',exact:true}).click();await revealCoordinateAdd(p);await p.getByLabel('追加先モデル',{exact:true}).focus();await p.getByLabel('追加先モデル',{exact:true}).selectOption({label:'基準.glb'});await p.getByRole('button',{name:'このモデルに追加',exact:true}).click();for(const[axis,value]of [['X','0'],['Y','.5'],['Z','0']])await p.getByRole('region', { name: '位置の調整', exact: true }).getByLabel(`位置 ${axis}`,{exact:true}).fill(value!);await p.getByRole('button',{name:'ここに記録を作る',exact:true}).click();await ready(p,'ピンの位置を確定しました。');
    await p.getByLabel('タイトル',{exact:true}).fill('現地の記録');await p.getByLabel('本文',{exact:true}).fill('通信前の本文');await finishCaptionEditing(p, {}, 180_000);const media=p.waitForEvent('filechooser');await p.getByLabel('メディアを追加',{exact:true}).click();await(await media).setFiles(photo);await finishCaptionEditing(p, {}, 180_000);
    const before=await changes(await output(p,info,'static-before'));await close();server.setRoot(resolve(builds(),'a'));
    const preparedRecipient=await launch(firstRecipient,server.url,false,errors,true);recipientContext=preparedRecipient.context;
    await preparedRecipient.page.goto(server.url);await prepare(preparedRecipient.page);await recipientContext.close();recipientContext=undefined;
    p=await open();await selected(p,'オフライン現地作業');expect(await changes(await output(p,info,'offline-build-before'))).toEqual(before);await prepare(p);expect(await controllerBuild(p)).toBeNull();mark('prepared: same namespace/history; first page uncontrolled');
    // Preserve unrelated cache/registration and an original-route local body as exact bytes.
    await p.evaluate(async()=>{await(await caches.open('unrelated-retain')).put('/sentinel',new Response('untouched'));await navigator.serviceWorker.register('/foreign/worker.js',{scope:'/foreign/'});const base=await navigator.storage.getDirectory(),dir=await base.getDirectoryHandle('legacy-retain',{create:true}),handle=await dir.getFileHandle('original.zip',{create:true}),writer=await handle.createWritable();await writer.write('owned legacy source sentinel');await writer.close();});
    const prepared=await cacheInventory(p);await close();await server.stop();p=await open(true);await selected(p,'オフライン現地作業');await revealOfflineUtilities(p);await expect(offlineStatus(p)).toContainText('オフラインで起動できます');expect(await controllerBuild(p)).toMatch(/^offline-test-a-/);expect(await changes(await output(p,info,'cold-before'))).toEqual(before);mark('cold offline: server stopped; Mesh/Point/500k SH4/Proxy loaded');
    await p.locator('.lv-caption-select').filter({hasText:'現地の記録'}).click();await detail(p).getByLabel('本文',{exact:true}).fill('通信なしで更新');await finishCaptionEditing(p, {}, 180_000);await expect(p.getByRole('region',{name:'現地の記録',exact:true}).getByRole('region',{name:'添付メディア',exact:true}).locator('img')).toBeVisible();
    const showPhoto=p.getByRole('region',{name:'現地の記録',exact:true}).getByRole('region',{name:'添付メディア',exact:true}).getByRole('button',{name:'画像を表示',exact:true});
    await showPhoto.click();const photoDialog=p.getByRole('dialog',{name:'メディアビューア',exact:true});await expect.poll(()=>photoDialog.locator('img').evaluate(n=>(n as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await expect(p.getByLabel('3Dモデルの表示',{exact:true})).toHaveAttribute('aria-busy','true');await photoDialog.getByRole('button',{name:'閉じる',exact:true}).click();await expect(showPhoto).toBeFocused();await selected(p,'オフライン現地作業');mark('cold offline touch: photo/native-GS release and same-view reconstruction');
    const edited=await changes(await output(p,info,'cold-edited'));await p.screenshot({path:info.outputPath('cold-offline.png'),fullPage:true});await close();p=await open(true);await selected(p,'オフライン現地作業');expect(await changes(await output(p,info,'cold-reopened'))).toEqual(edited);mark('cold offline: edit/save/full-close reopen exact history');
    await home(p);const native=info.outputPath('admitted-native.zip');await writeFile(native,await nativeConversionBackup(triangleGlb(),smallPng()));await file(p,native);await p.getByRole('button',{name:'新しいプロジェクトに変換',exact:true}).click();await selected(p,'Nativeから引き継ぐ記録');await p.locator('.lv-caption-select').filter({hasText:'既存のピン'}).click();await detail(p).getByLabel('本文',{exact:true}).fill('オフライン変換後');await finishCaptionEditing(p, {}, 180_000);const converted=await changes(await output(p,info,'converted-offline'));
    const firstFile=await backup(p,info,'first-offline-backup');
    expect((await BackupArchive.inspect(new Blob([Uint8Array.from(await readFile(firstFile)).buffer]),limits)).source.originalChanges()).toEqual(converted);
    await close();
    let recipient=await launch(firstRecipient,server.url,true,errors,true);recipientContext=recipient.context;
    await recipientContext.addInitScript(()=>{
      let blocked=false,release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
      const state={held:0,release(){blocked=false;release();}};(window as any).firstRestoreGate=state;
      const measure=Performance.prototype.measure,createWritable=FileSystemFileHandle.prototype.createWritable;
      Performance.prototype.measure=function(name:string,...args:any[]){const result=Reflect.apply(measure,this,[name,...args]);if(name==='lociview.restore.first.initialize.start')blocked=true;return result;};
      FileSystemFileHandle.prototype.createWritable=async function(...args){if(blocked){state.held++;await gate;}return Reflect.apply(createWritable,this,args);};
    });
    let receiver=recipient.page;expect((await receiver.goto(server.url+'?timings=1'))?.fromServiceWorker()).toBe(true);await receiver.setViewportSize({width:390,height:844});
    await file(receiver,firstFile);await receiver.getByRole('button',{name:'このファイルから再開',exact:true}).click();
    const reading=receiver.getByRole('region',{name:'復元中の記録',exact:true});await expect(reading).toBeVisible();
    await expect.poll(()=>receiver.evaluate(()=>(window as any).firstRestoreGate.held)).toBeGreaterThan(0);
    await expect(receiver.locator('main.lv-project-workspace')).toHaveCount(0);await expect(reading.locator('textarea,input[type=file],canvas,img')).toHaveCount(0);
    await reading.getByRole('searchbox',{name:'検索',exact:true}).fill('既存');await reading.getByRole('button',{name:'既存のピン',exact:true}).click();
    await expect(reading.getByText('オフライン変換後',{exact:true})).toBeVisible();await receiver.screenshot({path:info.outputPath('offline-first-restore-reading.png')});
    await receiver.evaluate(()=>(window as any).firstRestoreGate.release());await selectedWithStage(receiver,'Nativeから引き継ぐ記録');
    await revealCaptionList(receiver);
    await receiver.locator('.lv-caption-select').filter({hasText:'既存のピン'}).click();await detail(receiver).getByLabel('本文',{exact:true}).fill('別端末のオフライン復元後');
    await finishCaptionEditing(receiver, {}, 180_000);
    const received=await changes(await output(receiver,info,'first-offline-edited'));await recipientContext.close();recipientContext=undefined;
    recipient=await launch(firstRecipient,server.url,true,errors,true);recipientContext=recipient.context;receiver=recipient.page;
    await receiver.setViewportSize({width:390,height:844});
    expect((await receiver.goto(server.url))?.fromServiceWorker()).toBe(true);await selectedWithStage(receiver,'Nativeから引き継ぐ記録');
    expect(await changes(await output(receiver,info,'first-offline-reopened'))).toEqual(received);await recipientContext.close();recipientContext=undefined;
    mark('cold offline first backup: pre-initialize text, edit/save/full-close reopen in empty recipient');
    p=await open(true);await selected(p,'Nativeから引き継ぐ記録');expect(await changes(await output(p,info,'converted-reopened'))).toEqual(converted);mark('cold offline: admitted initial conversion/edit/save/reopen');
    await home(p);const count=await p.getByRole('button',{name:'編集で開く',exact:true}).count(),bad=info.outputPath('unsupported-native.zip');await writeFile(bad,await nativeConversionBackup(Buffer.from('invalid model'),smallPng()));await file(p,bad);await expect(p.locator('.lv-validation-status')).toHaveAttribute('data-busy','false');await expect(p.locator('.lv-validation-status')).not.toHaveText('');await expect(p.getByRole('button',{name:'新しいプロジェクトに変換',exact:true})).toBeHidden();expect(await p.getByRole('button',{name:'編集で開く',exact:true}).count()).toBe(count);mark('unsupported original: no partial Project');
    await context!.setOffline(false);await server.start();await revealOfflineUtilities(p);await utilities(p);await offline(p).getByRole('button',{name:'オフライン準備を解除',exact:true}).click();await expect(offline(p).getByText(/解除すると、すべての画面/)).toBeVisible();await offline(p).getByRole('button',{name:'準備を解除',exact:true}).click();await expect(offlineStatus(p)).toContainText('準備を解除しました。');
    expect(await cacheInventory(p)).toEqual(prepared);expect(await p.evaluate(async()=>(await navigator.serviceWorker.getRegistrations()).map(r=>new URL(r.scope).pathname))).toEqual(['/foreign/']);
    await close();server.setRoot('desktop-dist');p=await open();await expect(p.locator('.lv-validation-status')).toHaveAttribute('data-busy','false');if(await p.getByRole('heading',{name:'プロジェクト名',exact:true}).count())await home(p);
    await expect(p.getByRole('button',{name:'以前のプロジェクトを開く',exact:true})).toBeVisible();await p.getByRole('group',{name:'オフライン現地作業',exact:true}).getByRole('button',{name:'編集で開く',exact:true}).click();await selected(p,'オフライン現地作業');expect(await changes(await output(p,info,'static-return'))).toEqual(edited);
    await home(p);await p.getByRole('group',{name:'Nativeから引き継ぐ記録',exact:true}).getByRole('button',{name:'編集で開く',exact:true}).click();await selected(p,'Nativeから引き継ぐ記録');expect(await changes(await output(p,info,'static-native-return'))).toEqual(converted);
    expect(await p.evaluate(async()=>{const dir=await(await navigator.storage.getDirectory()).getDirectoryHandle('legacy-retain');return(await(await dir.getFileHandle('original.zip')).getFile()).text();})).toBe('owned legacy source sentinel');mark('own unregister: all windows closed; reachable static same address; source/history/foreign cache retained');
    await home(p);await p.getByRole('button',{name:'以前のプロジェクトを開く',exact:true}).click();await expect(p.getByRole('button',{name:'プロジェクトを選ぶ',exact:true})).toBeVisible();await expect.poll(()=>p.evaluate(()=>document.documentElement.classList.contains('lv-project-page'))).toBe(false);expect(errors).toEqual([]);
  }finally{if(context)await context.pages()[0]?.screenshot({path:info.outputPath('last-state.png'),fullPage:true}).catch(()=>{});if(recipientContext)await recipientContext.pages()[0]?.screenshot({path:info.outputPath('first-recipient-last-state.png'),fullPage:true}).catch(()=>{});await recipientContext?.close();await close();await server.stop();await info.attach('stages',{body:JSON.stringify({owned,url:server.url,stages,errors}),contentType:'application/json'});}
});

test('two-window update preserves unapplied input, rejects wrong200/missing resources, retries, and waits for full close',async({},info)=>{
  const server=await ownedServer(resolve(builds(),'a')),owned=await profile();let context:BrowserContext|undefined;const errors:string[]=[];
  try{
    let live=await launch(owned,server.url,false,errors);context=live.context;let p=live.page;await p.goto(server.url);await prepare(p);await context.close();context=undefined;
    live=await launch(owned,server.url,false,errors);context=live.context;p=live.page;await p.goto(server.url);await revealOfflineUtilities(p);await expect(offlineStatus(p)).toContainText('オフラインで起動できます');
    // Explicit same-build repair: an unchanged script update alone cannot refill this entry.
    const damaged=await p.evaluate(async()=>{const name=(await caches.keys()).find(n=>n.startsWith('lociview-desktop-offline-1:'))!,cache=await caches.open(name),key=(await cache.keys()).find(r=>r.url.includes('/assets/gsRender-'))!;await cache.put(key,new Response('wrong cached bytes'));return{name,url:key.url};});
    await recheck(p);await expect(offlineStatus(p)).toContainText('必要なアプリ資源を確認できません');
    const worker=context.serviceWorkers().find(w=>w.url()===server.url+'desktop-offline-sw.js')!;
    await worker.evaluate(()=>{const original=Cache.prototype.put;(self as any).__restoreOwnedPut=()=>{Cache.prototype.put=original;};Cache.prototype.put=function(){return Promise.reject(new DOMException('Owned E2E quota simulation','QuotaExceededError'));};});
    await repair(p);await expect(offlineStatus(p)).toContainText('保存できませんでした');
    expect(await p.evaluate(async target=>(await(await caches.open(target.name)).match(target.url))?.text(),damaged)).toBe('wrong cached bytes');
    await worker.evaluate(()=>{(self as any).__restoreOwnedPut();});await repair(p);await expect(offlineStatus(p)).toContainText('オフラインで起動できます');
    await p.evaluate(async target=>{await(await caches.open(target.name)).delete(target.url);},damaged);await recheck(p);await expect(offlineStatus(p)).toContainText('必要なアプリ資源を確認できません');await repair(p);await expect(offlineStatus(p)).toContainText('オフラインで起動できます');
    const model=info.outputPath('small.glb');await writeFile(model,triangleGlb());await file(p,model);await p.getByLabel('プロジェクト名',{exact:true}).fill('更新中の作業');await p.getByRole('button',{name:'プロジェクトを作成',exact:true}).click();await selected(p,'更新中の作業');
    const other=await context.newPage();await other.goto(server.url);await revealOfflineUtilities(other);await expect(offlineStatus(other)).toContainText('オフラインで起動できます');await p.bringToFront();
    await p.setViewportSize({width:1280,height:800});await p.locator('details.lv-project-files > summary').click();await p.locator('details[aria-label="ヘルプ"] > summary').click();await utilities(p);
    await expect(offline(p).locator(':scope > details')).toHaveAttribute('open','');const stage=await p.locator('.lv-project-stage').boundingBox();expect(stage!.height).toBeGreaterThan(200);expect(stage!.y+stage!.height).toBeLessThanOrEqual(p.viewportSize()!.height+1);await p.screenshot({path:info.outputPath('combined-disclosures.png'),fullPage:true});
    await offline(p).getByRole('button',{name:'オフライン準備を解除',exact:true}).focus();await p.keyboard.press('Tab');await expect(offline(p).locator(':scope > details')).not.toHaveAttribute('open');
    const focused=await p.evaluate(()=>{const box=document.activeElement!.getBoundingClientRect();return{top:box.top,bottom:box.bottom};});expect(focused.top).toBeGreaterThanOrEqual(0);expect(focused.bottom).toBeLessThanOrEqual(p.viewportSize()!.height);
    await dismissHeader(p);
    await p.getByRole('tab',{name:'モデル',exact:true}).click();const models=p.getByRole('tabpanel',{name:'モデル',exact:true});await models.locator('.lv-model-select').first().click();await models.getByRole('button',{name:'配置を調整',exact:true}).click();await models.getByLabel('位置 X',{exact:true}).fill('2.75');
    const old=await cacheInventory(p);let faulted=false;server.setRoot(resolve(builds(),'b'));server.setFault(path=>path.includes('offlineEntry-')&&path.endsWith('.js')?(faulted=true,'wrong'):undefined);
    await repair(p);await expect(offlineStatus(p)).toContainText('保存できませんでした',{timeout:90_000});expect(faulted).toBe(true);expect(await controllerBuild(p)).toMatch(/^offline-test-a-/);await expect(models.getByLabel('位置 X',{exact:true})).toHaveValue('2.75');
    let missing=false;server.setFault(path=>path.includes('offlineEntry-')&&path.endsWith('.js')?(missing=true,'missing'):undefined);await repair(p);await expect(offlineStatus(p)).toContainText('保存できませんでした',{timeout:90_000});expect(missing).toBe(true);
    let interrupted=false;server.setFault(path=>path.includes('offlineEntry-')&&path.endsWith('.js')?(interrupted=true,'interrupted'):undefined);await repair(p);await expect(offlineStatus(p)).toContainText('保存できませんでした',{timeout:90_000});expect(interrupted).toBe(true);
    for(const [name,urls]of Object.entries(old))expect((await cacheInventory(p))[name]).toEqual(urls);
    server.setFault(undefined);await repair(p);await expect(offlineStatus(p)).toContainText('新しいアプリの準備ができました',{timeout:90_000});await expect(models.getByLabel('位置 X',{exact:true})).toHaveValue('2.75');expect(await controllerBuild(p)).toMatch(/^offline-test-a-/);expect(await controllerBuild(other)).toMatch(/^offline-test-a-/);await p.screenshot({path:info.outputPath('waiting-update-draft.png'),fullPage:true});await dismissHeader(p);
    await models.getByRole('button',{name:'配置を確定',exact:true}).click();await ready(p,'モデルの配置を確定しました。');const before=await changes(await output(p,info,'before-update'));await context.close();context=undefined;await server.stop();live=await launch(owned,server.url,true,errors);context=live.context;p=live.page;const response=await p.goto(server.url);expect(response?.fromServiceWorker()).toBe(true);await selected(p,'更新中の作業');expect(await controllerBuild(p)).toMatch(/^offline-test-b-/);expect(await changes(await output(p,info,'after-update'))).toEqual(before);expect(errors).toEqual([]);
  }finally{if(context)await context.pages()[0]?.screenshot({path:info.outputPath('last-state.png'),fullPage:true}).catch(()=>{});await context?.close();await server.stop();}
});

test('a directory-base candidate cold-starts only its exact base/index and keeps cache ownership scoped',async()=>{
  const server=await ownedServer(resolve(builds(),'subpath'),'/LociView/'),owned=await profile(),errors:string[]=[];let context:BrowserContext|undefined;
  try{let live=await launch(owned,server.url,false,errors);context=live.context;await live.page.goto(server.url);await prepare(live.page);await context.close();context=undefined;await server.stop();
    live=await launch(owned,server.url,true,errors);context=live.context;const response=await live.page.goto(server.url+'index.html?offline-check=1');expect(response?.fromServiceWorker()).toBe(true);
    const popup = live.page.waitForEvent('popup'); await live.page.getByRole('link', { name: '第三者ソフトウェアの通知', exact: true }).click();
    const notice = await popup; await expect(notice.locator('body')).toContainText('Third-party software notices');
    expect(new URL(notice.url()).pathname).toBe('/LociView/third-party/THIRD_PARTY_NOTICES.txt'); await notice.close();
    await revealOfflineUtilities(live.page);await expect(offlineStatus(live.page)).toContainText('オフラインで起動できます');
    expect(await live.page.evaluate(async()=>(await navigator.serviceWorker.getRegistrations()).map(r=>new URL(r.scope).pathname))).toEqual(['/LociView/']);
    for(const [name,urls]of Object.entries(await cacheInventory(live.page))){expect(name).toContain(encodeURIComponent(server.url));expect(urls.every(url=>new URL(url).pathname.startsWith('/LociView/'))).toBe(true);}
    const unrelated=await context.newPage();await expect(unrelated.goto(server.url+'unrelated.html')).rejects.toThrow();await unrelated.close();expect(errors).toEqual([]);
  }finally{await context?.close();await server.stop();}
});

test('Project storage bootstrap failure retains storage-independent preparation and own removal',async({},info)=>{
  const server=await ownedServer(resolve(builds(),'a')),owned=await profile();let context:BrowserContext|undefined;
  try{const live=await launch(owned,server.url);context=live.context;await context.addInitScript(()=>{navigator.storage.getDirectory=async()=>{throw Error('Owned Project storage initialization failure');};});const p=live.page;await p.goto(server.url);
    await expect(p.getByText('Owned Project storage initialization failure',{exact:true})).toBeVisible();await p.setViewportSize({width:390,height:844});await revealOfflineUtilities(p);await p.screenshot({path:info.outputPath('startup-failure-settings.png'),fullPage:false});await prepare(p);await p.reload();await revealOfflineUtilities(p);await expect(offlineStatus(p)).toContainText('オフラインで起動できます');
    await utilities(p);await offline(p).getByRole('button',{name:'オフライン準備を解除',exact:true}).click();await offline(p).getByRole('button',{name:'準備を解除',exact:true}).click();await expect(offlineStatus(p)).toContainText('準備を解除しました');expect(await p.evaluate(async()=>(await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
  }finally{await context?.close();await server.stop();}
});

test('foreign controlling worker is refused; original-viewer query cannot activate old entry',async({},info)=>{
  const server=await ownedServer(resolve(builds(),'a')),owned=await profile();let context:BrowserContext|undefined;
  try{const live=await launch(owned,server.url);context=live.context;const p=live.page;await p.goto(server.url+'foreign/seed');await p.evaluate(async()=>{await navigator.serviceWorker.register('/foreign-worker.js',{scope:'/'});await navigator.serviceWorker.ready;await(await caches.open('foreign-retain')).put('/sentinel',new Response('unchanged'));});await p.goto(server.url+'?mode=native-gs');await expect(p.getByText('LociViewは、3Dモデルに記録を付け、ファイルで作業を受け渡すアプリです。',{exact:true})).toBeVisible();expect(server.requests.some(url=>url.includes('native-gs-spark'))).toBe(false);
    await p.reload();await expect.poll(()=>p.evaluate(()=>navigator.serviceWorker.controller?.scriptURL)).toContain('foreign-worker.js');await revealOfflineUtilities(p);
    await expect(offlineStatus(p)).toContainText('別のアプリ');expect(await p.evaluate(async()=>(await navigator.serviceWorker.getRegistrations()).map(r=>r.active?.scriptURL))).toEqual([server.url+'foreign-worker.js']);expect(await p.evaluate(async()=>(await(await caches.open('foreign-retain')).match('/sentinel'))?.text())).toBe('unchanged');
  }finally{await context?.close();await server.stop();}
});


// Small mixed bodies exercise the direct initialization boundary; the existing
// large scenario owns 500k/offline residency. Do not multiply huge roundtrips.
test('touch can create a direct mixed Review copy offline, save and cold reopen it after browser/server shutdown', async ({}, info) => {
  A.getHeads(A.init()); const server = await ownedServer(resolve(builds(), 'a')), owned = await profile(), errors: string[] = [];
  let context: BrowserContext | undefined;
  const open = async (disconnected = false) => { const next = await launch(owned, server.url, disconnected, errors, true); context = next.context;
    await next.page.setViewportSize({ width: 390, height: 844 }); expect((await next.page.goto(server.url))?.fromServiceWorker()).toBe(disconnected); return next.page; };
  try {
    let p = await open(); const fixture = await nativeSpatialBackup(), input = info.outputPath('mixed-native.zip'); await writeFile(input, fixture.file);
    await file(p, input); await p.getByRole('button', { name: '新しいプロジェクトに変換', exact: true }).click(); await selectedWithStage(p, 'Native点群とGS');
    await prepare(p); await dismissHeader(p); await revealFileSurface(p, '共有'); const area = p.getByRole('region', { name: 'ファイル', exact: true }); await selectShareOutput(area, 'review');
    await chooseSharedScene(area); const choices = area.getByLabel('渡すシーン', { exact: true }).getByRole('checkbox'); for (const choice of await choices.all()) await choice.check();
    await area.getByRole('button', { name: '内容を確認', exact: true }).click(); const [shared] = await Promise.all([p.waitForEvent('download'), area.locator('.lv-file-primary').click()]);
    const reviewPath = info.outputPath('mixed-review.zip'); await shared.saveAs(reviewPath); expect(await shared.failure()).toBeNull();
    const review = await ReviewArchive.inspect(new Blob([Uint8Array.from(await readFile(reviewPath)).buffer]), limits);
    await context!.close(); context = undefined; await server.stop(); p = await open(true); await selectedWithStage(p, 'Native点群とGS');
    await home(p); await file(p, reviewPath); await expect(p.getByRole('main', { name: '閲覧用のシーン', exact: true })).toBeVisible();
    await revealReviewFiles(p); await p.getByRole('button', { name: '編集コピーを作る', exact: true }).click(); await p.getByRole('button', { name: 'コピーを作成', exact: true }).click(); await selectedWithStage(p, 'Native点群とGS');
    await revealCaptionList(p); await p.locator('.lv-caption-select').first().click(); await detail(p).getByLabel('本文', { exact: true }).fill('通信なしの直接コピー');
    await finishCaptionEditing(p, {}, 180_000);
    const saved = await BackupArchive.inspect(new Blob([Uint8Array.from(await readFile(await backup(p, info, 'direct-offline'))).buffer]), limits);
    for (const body of review.archive.control.manifest.blobs) expect(saved.archive.control.manifest.blobs).toContainEqual(body);
    await context!.close(); context = undefined; p = await open(true); await selectedWithStage(p, 'Native点群とGS');
    await revealCaptionList(p); await p.locator('.lv-caption-select').first().click(); await expect(detail(p).getByLabel('本文', { exact: true })).toHaveValue('通信なしの直接コピー');
    const reopened = await BackupArchive.inspect(new Blob([Uint8Array.from(await readFile(await backup(p, info, 'direct-offline-reopened'))).buffer]), limits);
    expect(reopened.source.proof).toEqual(saved.source.proof); expect(reopened.source.originalChanges()).toEqual(saved.source.originalChanges());
    expect(reopened.archive.control.manifest.blobs).toEqual(saved.archive.control.manifest.blobs); expect(errors).toEqual([]);
  } finally { await context?.close(); await server.stop(); }
});
