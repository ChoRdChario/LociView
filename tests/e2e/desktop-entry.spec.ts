import { watchCandidatePolicy } from './candidatePolicy';
import { desktopOrigin, desktopEntry } from './desktopEntry';
import {test,expect} from '@playwright/test';
import {triangleGlb} from './fixtures';
import { homeSampleFiles } from '../../src/projectScene/homeSample';
import {ownedServer} from '../offline-e2e/server';
import {revealCaptionList,chooseHomeFiles,revealProjectSelection} from './workspaceUi';

async function captureWorkspaceLayout(page: import('@playwright/test').Page, info: import('@playwright/test').TestInfo, name: string) {
 const measurements=await page.evaluate(()=>{
  const rect=(selector:string)=>{const element=document.querySelector(selector);if(!element)return null;const r=element.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};};
  return {viewport:{width:innerWidth,height:innerHeight},header:rect('.lv-project-workspace > header'),canvas:rect('[aria-label="3Dモデルの表示"]'),firstRecord:rect('.lv-caption-select'),
   saveStates:[...document.querySelectorAll<HTMLElement>('.lv-save-state > p:not([hidden])')].map(p=>({text:p.textContent,width:p.clientWidth,contentWidth:p.scrollWidth,height:p.clientHeight,contentHeight:p.scrollHeight})),
   horizontalOverflow:document.documentElement.scrollWidth>innerWidth+1};
 });
 await info.attach(name,{body:JSON.stringify(measurements),contentType:'application/json'});
 expect(measurements.horizontalOverflow).toBe(false);
 for(const state of measurements.saveStates){expect(state.contentWidth,state.text??'save status').toBeLessThanOrEqual(state.width+1);expect(state.contentHeight,state.text??'save status').toBeLessThanOrEqual(state.height+1);}
 await page.screenshot({path:info.outputPath(name+'.png')});
}

// Geometry only: the pure presentation tests and real failure/recovery tests own state transitions.
async function checkSaveStatusLayout(page: import('@playwright/test').Page) {
 const result=await page.evaluate(()=>{
  const local=document.querySelector<HTMLElement>('[aria-label="再開データの状態"]')!,file=document.querySelector<HTMLElement>('.lv-save-summary > :last-child')!;
  const saved={text:local.textContent,state:local.dataset.state,hidden:file.hidden};
  const action=document.querySelector<HTMLElement>('.lv-workspace-actions')!;
  const summaries=[...document.querySelectorAll<HTMLElement>('.lv-header-tools > details > summary')];
  const title=document.querySelector<HTMLElement>('.lv-project-identity > h1')!,titleBox=title.getBoundingClientRect(),titleStyle=getComputedStyle(title);
  const titleRight=titleBox.right-parseFloat(titleStyle.paddingRight);
  const titleOverlaps=summaries.some(s=>{const t=s.getBoundingClientRect();return titleBox.left<t.right&&titleRight>t.left&&titleBox.top<t.bottom&&titleBox.bottom>t.top;});
  const measure=()=>{const r=local.getBoundingClientRect();return {y:action.getBoundingClientRect().y,width:local.clientWidth,contentWidth:local.scrollWidth,height:local.clientHeight,contentHeight:local.scrollHeight,
   overlaps: summaries.some(s=>{const t=s.getBoundingClientRect();return r.left<t.right&&r.right>t.left&&r.top<t.bottom&&r.bottom>t.top;})};};
  const initial=measure();const cases=[];
  try{
   for(const [state,text] of [['draft','入力中'],['draft','描画を確認中'],['busy','保存中…'],['attention','更新の受信を中断中。元のファイルを選び直してください。'],['error','保存できませんでした。入力を保持しています。再試行してください。']]){
    local.dataset.state=state!;local.textContent=text!;file.hidden=true;cases.push({state,...measure()});
   }
   return {initial,cases,titleOverlaps};
  }finally{local.textContent=saved.text;local.dataset.state=saved.state!;file.hidden=saved.hidden;}
 });
 expect(result.titleOverlaps).toBe(false);
 for(const state of result.cases){expect(state.overlaps).toBe(false);expect(state.contentWidth).toBeLessThanOrEqual(state.width+1);expect(state.contentHeight).toBeLessThanOrEqual(state.height+1);if(state.state==='draft'||state.state==='busy')expect(state.y).toBeCloseTo(result.initial.y,0);}
}

async function checkPinOptionsLayout(page: import('@playwright/test').Page) {
 const results=await page.evaluate(()=>{
  const root=document.querySelector<HTMLElement>('.lv-project-workspace')!,options=root.querySelector<HTMLElement>('.lv-caption-pin-options')!,colors=options.querySelector<HTMLElement>('.lv-caption-colors')!,choices=options.querySelector<HTMLElement>('.lv-caption-color-choices')!,output=options.querySelector<HTMLElement>('output')!;
  const saved={mode:root.dataset.lvMode,text:output.textContent};const copy=choices.firstElementChild!.cloneNode(true) as HTMLElement;const results=[];
  const measure=(name:string)=>({name,overflow:document.documentElement.scrollWidth>innerWidth+1,colourWidth:colors.getBoundingClientRect().width,optionsWidth:options.getBoundingClientRect().width,outputFits:output.scrollWidth<=output.clientWidth+1});
  try{
   for(const text of ['1倍','変更できません','モデルごとに異なります']){output.textContent=text;results.push(measure(text));}
   output.textContent=saved.text;choices.append(copy);results.push(measure('two-colours'));copy.remove();
   root.dataset.lvMode='view';results.push(measure('view'));
   return results;
  }finally{copy.remove();root.dataset.lvMode=saved.mode!;output.textContent=saved.text;}
 });
 for(const r of results){expect(r.overflow,r.name).toBe(false);expect(r.outputFits,r.name).toBe(true);}
 expect(results.find(r=>r.name==='view')!.colourWidth).toBeGreaterThan(250);
}

for(const touch of [false,true])test(`Home sample follows normal inspection, saving and independent reopening (${touch?'touch':'PC'})`,async({browser},info)=>{
 const server=await ownedServer(process.env.LOCIVIEW_E2E_ARTIFACT??'offline-desktop-dist');
 const context=await browser.newContext({viewport:touch?{width:390,height:844}:{width:1280,height:720},hasTouch:touch,isMobile:touch,serviceWorkers:'block',acceptDownloads:true});
 const policy = await watchCandidatePolicy(context);
 const recipient=await browser.newContext({viewport:touch?{width:390,height:844}:{width:1280,height:720},hasTouch:touch,isMobile:touch,serviceWorkers:'block'});
 const recipientPolicy = await watchCandidatePolicy(recipient);
 const page=await context.newPage(),errors:string[]=[],remote:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 for(const current of [context,recipient])await current.route('**/*',route=>{const url=new URL(route.request().url());if(url.origin===new URL(server.url).origin||['blob:','data:'].includes(url.protocol))return route.continue();remote.push(url.origin);return route.abort();});
 try{
  await page.goto(server.url);const sample=page.getByRole('button',{name:'サンプルで試す',exact:true});
  const sampleFile=homeSampleFiles()[0]!;
  await chooseHomeFiles(page,{name:sampleFile.name,mimeType:'application/zip',buffer:Buffer.from(await sampleFile.arrayBuffer())});
  const convert=page.getByRole('button',{name:'新しいプロジェクトに変換',exact:true});await expect(convert).toBeVisible();await expect(convert).toBeFocused();
  await page.getByRole('button',{name:'選択を取り消す',exact:true}).click();await expect(sample).toBeEnabled();
  await sample.focus();await sample.press('Enter');await expect(page.getByRole('button',{name:'閲覧する',exact:true})).toBeEnabled({timeout:90000});
  const firstProject=await page.evaluate(()=>new URL(location.href).searchParams.get('run'));expect(firstProject).toBeTruthy();
  if(touch){const stage=page.getByRole('button',{name:'3D',exact:true});if(await stage.getAttribute('aria-pressed')!=='true')await stage.click();}
  const canvas=page.getByLabel('3Dモデルの表示',{exact:true});await expect(canvas).toHaveAttribute('aria-busy','false',{timeout:90000});
  const help=page.locator('details[aria-label="ヘルプ"]');await help.locator(':scope > summary').click();
  const noticePopup=page.waitForEvent('popup');await help.getByRole('link',{name:'第三者ソフトウェアの通知',exact:true}).click();
  const noticePage=await noticePopup;await expect(noticePage.locator('body')).toContainText('Third-party software notices');await noticePage.close();
  await help.locator(':scope > summary').click();
  await captureWorkspaceLayout(page,info,'sample-stage');
  await checkSaveStatusLayout(page);
  await revealCaptionList(page);const search=page.getByRole('searchbox',{name:'検索',exact:true});await search.fill('点検');
  const row=page.locator('.lv-caption-select').filter({hasText:'パネルの傷'});await expect(row).toHaveCount(1);await expect(row).toHaveAccessibleDescription(/右側に細い傷/);await search.fill('');
  if(touch){await checkPinOptionsLayout(page);await page.setViewportSize({width:320,height:568});await expect(search).toBeInViewport();expect((await search.boundingBox())!.width).toBeGreaterThan(250);expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);await captureWorkspaceLayout(page,info,'sample-list-320');await checkSaveStatusLayout(page);await checkPinOptionsLayout(page);await page.setViewportSize({width:390,height:844});}
  await row.click();const detail=page.getByRole('region',{name:'記録の詳細',exact:true});
  const tags=detail.getByLabel('分類タグ',{exact:true}),tagText='現地で再確認';
  await tags.locator(':scope > summary').click();
  await expect(tags.getByRole('checkbox',{name:'この記録に付ける',exact:true})).toBeChecked();
  const tagName=tags.getByLabel('タグ名',{exact:true});await tagName.fill(tagText);await tagName.press('Enter');
  await expect(tags.locator('.lv-caption-tag').filter({hasText:tagText})).toHaveAttribute('data-included','true');
  await tags.locator(':scope > summary').click();
  await page.getByRole('button',{name:'画像を表示',exact:true}).locator('visible=true').first().click();const viewer=page.getByRole('dialog',{name:'メディアビューア',exact:true});
  await expect.poll(()=>viewer.locator('img').evaluate((node:HTMLImageElement)=>node.naturalWidth)).toBe(320);
  await expect(viewer.getByRole('button',{name:'倍率 100%',exact:true})).toHaveCount(0);await viewer.getByRole('button',{name:'閉じる',exact:true}).click();
  await page.getByRole('button',{name:'画像を表示',exact:true}).locator('visible=true').first().click();
  await viewer.getByRole('button',{name:'3Dでピンを見る',exact:true}).click();
  await expect(viewer).toBeHidden(); await expect(canvas).toBeFocused();
  await expect(page.locator('.lv-project-stage button[data-caption-id][aria-pressed="true"]')).toBeInViewport();
  if(touch){await revealCaptionList(page);await row.click();}
  const body='サンプルに書き加えた記録';await detail.getByLabel('本文',{exact:true}).fill(body);await expect(detail.locator('[data-save-state]')).toHaveAttribute('data-save-state','saved',{timeout:30000});
  const header=page.locator('main.lv-project-workspace > header');await expect(header.getByRole('button',{name:'共有',exact:true})).toBeVisible();
  const [download]=await Promise.all([page.waitForEvent('download'),header.getByRole('button',{name:'ファイルに保存',exact:true}).click()]);const file=info.outputPath('sample-backup.zip');await download.saveAs(file);expect(await download.failure()).toBeNull();
  await expect(page.getByLabel('バックアップの状態',{exact:true})).toContainText('ダウンロード開始');await expect(page.locator('.lv-save-filename')).toHaveText(download.suggestedFilename());
  await captureWorkspaceLayout(page,info,'sample-saved');
  if(touch){
   await page.setViewportSize({width:320,height:568});await checkSaveStatusLayout(page);
   const navigation=detail.locator('.lv-caption-heading > nav');
   const positions=await navigation.locator('button:visible').evaluateAll(nodes=>nodes.map(node=>{const r=node.getBoundingClientRect();return {y:r.y,width:r.width,height:r.height};}));
   expect(new Set(positions.map(p=>Math.round(p.y))).size).toBe(1);
   for(const p of positions){expect(p.width).toBeGreaterThanOrEqual(44);expect(p.height).toBeGreaterThanOrEqual(44);}
   // Geometry only: an unplaced record omits the location action.
   const unplaced=await navigation.evaluate(nav=>{const locate=nav.querySelector<HTMLElement>('.lv-locate-pin')!,hidden=locate.hidden;try{locate.hidden=true;const buttons=[...nav.querySelectorAll<HTMLElement>('button')].filter(b=>b.getClientRects().length);const next=buttons.at(-1)!.getBoundingClientRect(),box=nav.getBoundingClientRect();return {gap:box.right-next.right,rows:new Set(buttons.map(b=>Math.round(b.getBoundingClientRect().y))).size};}finally{locate.hidden=hidden;}});
   expect(unplaced.gap).toBeLessThanOrEqual(1);expect(unplaced.rows).toBe(1);
   await captureWorkspaceLayout(page,info,'sample-detail-320');
   await page.setViewportSize({width:844,height:390});await captureWorkspaceLayout(page,info,'sample-landscape');
   await page.setViewportSize({width:390,height:844});
  }
  const restored=await recipient.newPage();restored.on('pageerror',e=>errors.push(e.message));await restored.goto(server.url);await chooseHomeFiles(restored,file);await restored.getByRole('button',{name:'このファイルから再開',exact:true}).click();
  await expect(restored.getByRole('button',{name:'閲覧する',exact:true})).toBeEnabled({timeout:90000});await revealCaptionList(restored);await restored.locator('.lv-caption-select').filter({hasText:'パネルの傷'}).click();await expect(restored.getByRole('region',{name:'記録の詳細',exact:true}).getByLabel('本文',{exact:true})).toHaveValue(body);
  await restored.reload();await expect(restored.getByRole('button',{name:'閲覧する',exact:true})).toBeEnabled({timeout:90000});
  await revealCaptionList(restored);await restored.getByRole('searchbox',{name:'検索',exact:true}).fill(tagText);
  await expect(restored.locator('.lv-caption-select')).toHaveText(/パネルの傷/);
  await revealProjectSelection(page);await page.getByRole('button',{name:'プロジェクトを選ぶ',exact:true}).click();await sample.click();await expect(page.getByRole('button',{name:'閲覧する',exact:true})).toBeEnabled({timeout:90000});
  expect(await page.evaluate(()=>new URL(location.href).searchParams.get('run'))).not.toBe(firstProject);expect(errors).toEqual([]);expect(remote).toEqual([]);expect(policy).toEqual([]);expect(recipientPolicy).toEqual([]);
 }finally{await recipient.close();await context.close();await server.stop();}
});
for(const touch of [false,true])test(`Home sample survives OPFS writers that ignore subarray bounds (${touch?'touch':'PC'})`,async({browser})=>{
 const server=await ownedServer(process.env.LOCIVIEW_E2E_ARTIFACT??'offline-desktop-dist');
 const context=await browser.newContext({viewport:touch?{width:390,height:844}:{width:1280,height:720},hasTouch:touch,isMobile:touch,serviceWorkers:'block'});
 try{
  await context.addInitScript(()=>{
   const original=FileSystemWritableFileStream.prototype.write;
   FileSystemWritableFileStream.prototype.write=function(data:Parameters<typeof original>[0]){
    if(data instanceof Uint8Array&&data.byteLength<data.buffer.byteLength){
     (window as any).opfsSubviewWrites=((window as any).opfsSubviewWrites??0)+1;
     return original.call(this,new Uint8Array(data.buffer as ArrayBuffer));
    }
    return original.call(this,data);
   };
  });
  const page=await context.newPage();await page.goto(server.url);
  await page.getByRole('button',{name:'サンプルで試す',exact:true}).click();
  await expect(page.getByRole('button',{name:'閲覧する',exact:true})).toBeEnabled({timeout:90000});
  expect(await page.evaluate(()=>(window as any).opfsSubviewWrites??0)).toBe(0);
  await expect(page.getByRole('heading',{name:'保存を確認できませんでした'})).toHaveCount(0);
 }finally{await context.close();await server.stop();}
});
for(const touch of [false,true])test(`Home sample save failure shows only its recovery and retries (${touch?'touch':'PC'})`,async({browser},info)=>{
 const server=await ownedServer(process.env.LOCIVIEW_E2E_ARTIFACT??'offline-desktop-dist');
 const context=await browser.newContext({viewport:touch?{width:390,height:844}:{width:1280,height:720},hasTouch:touch,isMobile:touch,serviceWorkers:'block'});
 try{
  await context.addInitScript(()=>{
   const original=FileSystemFileHandle.prototype.createWritable;
   let corruptOnce=true;
   FileSystemFileHandle.prototype.createWritable=async function(...args:Parameters<typeof original>){
    const writer=await original.apply(this,args);
    if(corruptOnce&&this.name.endsWith('.bin')){
     corruptOnce=false;
     const write=writer.write.bind(writer);
     writer.write=(data:Parameters<typeof write>[0])=>{
      if(data instanceof Uint8Array){const altered=new Uint8Array(data.byteLength+1);altered.set(data);return write(altered);}
      return write(data);
     };
    }
    return writer;
   };
  });
  const page=await context.newPage();await page.goto(server.url);
  await page.getByRole('button',{name:'サンプルで試す',exact:true}).click();
  await expect(page.getByRole('heading',{name:'保存を確認できませんでした',exact:true})).toBeVisible({timeout:90000});
  const retry=page.getByRole('button',{name:'読み込みを再試行',exact:true});await expect(retry).toBeEnabled();
  await expect(page.getByRole('heading',{name:'更新ファイル',exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'ファイルに保存',exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'選択を取り消す',exact:true})).toHaveCount(0);
  await expect(page.getByText('プロジェクトを変換しています。',{exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'別のプロジェクトを開く',exact:true})).toBeHidden();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await page.screenshot({path:info.outputPath(`sample-recovery-${touch?'touch':'pc'}.png`)});
  await retry.click();await expect(page.getByRole('button',{name:'閲覧する',exact:true})).toBeEnabled({timeout:90000});
 }finally{await context.close();await server.stop();}
});
test('PCトップから旧データの画面を経由しても新規作成はProjectSceneへ戻り、SWを登録しない',async({page,context},info)=>{
 const policy = await watchCandidatePolicy(context);
 const remote:string[]=[];await context.route('**/*',route=>{const u=new URL(route.request().url());if(u.origin===desktopOrigin||['blob:','data:'].includes(u.protocol))return route.continue();remote.push(u.origin);return route.abort('blockedbyclient');});
 await context.addInitScript(()=>{(window as any).swAttempts=0;const original=ServiceWorkerContainer.prototype.register;ServiceWorkerContainer.prototype.register=function(...args:Parameters<typeof original>){(window as any).swAttempts++;return original.apply(this,args);};});
 await page.goto(desktopEntry);await expect(page.getByRole('heading',{name:'LociView',exact:true})).toBeVisible();await expect(page.locator('link[rel="manifest"]')).toHaveCount(0);
 await page.getByRole('button',{name:'以前のプロジェクトを開く',exact:true}).click();await expect(page.locator('.lv-home')).toBeVisible();
 await expect(page.getByRole('button',{name:'GSのオフライン表示を準備',exact:true})).toHaveCount(0);
 const chooser=page.waitForEvent('filechooser');await page.locator('.lv-drop').click();await(await chooser).setFiles({name:'モデル.glb',mimeType:'model/gltf-binary',buffer:triangleGlb()});
 await expect(page.getByLabel('プロジェクト名',{exact:true})).toBeVisible();await page.getByLabel('プロジェクト名',{exact:true}).fill('PCの新しい作業');await page.getByRole('button',{name:'プロジェクトを作成',exact:true}).click();
 await expect(page.getByRole('heading',{name:'プロジェクト名',exact:true})).toHaveText('PCの新しい作業',{timeout:90_000});
 await expect(page.locator('details.lv-project-files')).toHaveJSProperty('open',false);const canvas=page.getByLabel('3Dモデルの表示',{exact:true});expect((await canvas.boundingBox())!.y).toBeLessThan(page.viewportSize()!.height/2);await page.screenshot({path:info.outputPath('desktop-workspace.png'),fullPage:true});
 expect(await page.evaluate(()=>(window as any).swAttempts)).toBe(0);expect(remote).toEqual([]);
 await page.reload();await expect(page.getByRole('heading',{name:'プロジェクト名',exact:true})).toHaveText('PCの新しい作業',{timeout:90_000});expect(await page.evaluate(()=>(window as any).swAttempts)).toBe(0);expect(policy).toEqual([]);
});
