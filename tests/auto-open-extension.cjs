// Chromium fixture with pre-granted test origins. No live meeting or user profile.
const {chromium}=require('playwright');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
(async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'meetscribe-auto-'));
 const fixture=path.join(dir,'extension');
 await fs.cp(path.resolve(__dirname,'../extension'),fixture,{recursive:true});
 const manifest=JSON.parse(await fs.readFile(fixture+'/manifest.json','utf8'));
 manifest.host_permissions=manifest.optional_host_permissions;
 delete manifest.optional_host_permissions;
 await fs.writeFile(fixture+'/manifest.json',JSON.stringify(manifest));
 const context=await chromium.launchPersistentContext(path.join(dir,'profile'),{
  headless:true,channel:'chromium',args:[`--disable-extensions-except=${fixture}`,`--load-extension=${fixture}`]
 });
 try{
  const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker',{timeout:15000});
  const settings=await context.newPage();
  settings.on('pageerror',error=>console.error(error.message));
  await settings.goto(worker.url().replace('background.js','settings.html'));
  await settings.waitForSelector('#saveBtn:enabled');
  const sites=settings.locator('input[name=autoOpen]');
  assert.equal(await sites.count(),3);
  assert.equal(await settings.locator('input[name=autoOpen]:checked').count(),0);
  const page=await context.newPage();
  await page.route('https://**/*',route=>{
   const url=new URL(route.request().url());
   let body='<div aria-label="Captions">Test captions</div>';
   if(url.hostname.endsWith('zoom.us'))body=url.search
    ? '<div id="meeting-app"><div class="live-transcription-subtitle__box">Zoom CC</div></div>'
    : '<iframe src="/wc/123/join?inner=1"></iframe>';
   if(url.hostname.includes('teams'))body=url.search
    ? '<div data-tid="closed-caption-renderer">Teams CC</div>'
    : '<div role="log" aria-label="Chat">Chat</div>';
   return route.fulfill({contentType:'text/html',body:'<html><body>'+body+'</body></html>'});
  });
  const bar=page.locator('meetscribe-toolbar');
  async function absent(){
   await page.waitForTimeout(450);
   assert.equal(await bar.count(),0,page.url());
  }
  const meet='https://meet.google.com/abc-defg-hij';
  await page.goto(meet);await absent();
  const save=async()=>{
   await settings.locator('#saveBtn').click();
   await settings.waitForSelector('#settingsForm[data-state="saved"]',{timeout:5000});
  };
  const auto=settings.locator('#autoRecord');
  assert.equal(await auto.isChecked(),true);
  await auto.uncheck();await sites.first().check();await save();
  await page.reload();await bar.waitFor({timeout:6000});
  assert.equal(await bar.locator('#compactText').textContent(),'Đã thấy phụ đề');
  await page.evaluate(()=>history.pushState({},'', '?x=1'));
  await page.waitForTimeout(250);assert.equal(await bar.count(),1);
  await page.goto('https://meet.google.com/landing');await absent();
  await page.evaluate(()=>history.pushState({},'', '/abc-defg-hij'));
  await bar.waitFor({timeout:6000});
  await page.goto('https://app.zoom.us/wc/123/join');await absent();
  await sites.nth(1).check();await sites.nth(2).check();await save();
  await settings.reload();await settings.waitForSelector('#saveBtn:enabled');
  assert.equal(await settings.locator('input[name=autoOpen]:checked').count(),3);
  await page.reload();
  await page.frameLocator('iframe').locator('meetscribe-toolbar').waitFor({timeout:6000});
  assert.equal(await bar.count(),0);
  await page.goto('https://teams.microsoft.com/v2/');await absent();
  await page.evaluate(()=>{document.title='Chat notification';});
  await absent();
  await page.evaluate(()=>{
   const hangup=document.createElement('button');
   hangup.dataset.tid='call-hangup';
   document.body.append(hangup);
   document.title='In a call';
  });
  await bar.waitFor({timeout:6000});
  await page.goto('https://teams.microsoft.com/v2/?call=1');await bar.waitFor({timeout:6000});
  await page.goto('https://teams.live.com/meet/123');await bar.waitFor({timeout:6000});
  assert.equal(await bar.locator('#compactText').textContent(),'Bật phụ đề (CC)');
  assert.equal(await settings.evaluate(async()=> (await (await import('./store.mjs')).listSessions()).length),0);
  console.log('PASS toolbar-only mode, reload, SPA, Meet, Zoom iframe, Teams chat exclusion and caption prompt');
  await auto.check();await save();
  await settings.reload();await settings.waitForSelector('#saveBtn:enabled');
  assert.equal(await auto.isChecked(),true);
  const sessions=()=>settings.evaluate(async()=> (await import('./store.mjs')).listSessions());
  async function waitSession(count,status,timeout=7000){
   const deadline=Date.now()+timeout;
   do{
    const rows=await sessions();
    if(rows.length===count&&rows[0].status===status&&rows[0].count>=1)return;
    await settings.waitForTimeout(75);
   }while(Date.now()<deadline);
   assert.fail(JSON.stringify((await sessions()).map(s=>[s.platform,s.status,s.count,s.captionTail])));
  }
  async function stop(toolbar,n){
   if(!await toolbar.locator('#stop').isVisible())await toolbar.locator('#compact').click();
   await toolbar.locator('#stop').click();
   await waitSession(n,'completed');
  }
  const cc=page.locator('[data-tid=closed-caption-renderer]');
  await page.evaluate(()=>{
   const box=document.createElement('div');
   box.dataset.tid='closed-caption-renderer';
   box.style.minHeight='32px';box.textContent='Waiting for someone to speak…';
   document.body.append(box);
  });
  await page.waitForTimeout(1900);
  assert.equal((await sessions()).length,0);
  await cc.evaluate(el=>{el.textContent='Xin chào anh';queueMicrotask(()=>{el.textContent='Nội dung tiếp theo';});});
  await waitSession(1,'recording');
  await stop(bar,1);
  const entries=await settings.evaluate(async()=>{
   const db=await import('./store.mjs');
   const files=await db.allSessionFiles((await db.listSessions())[0].id);
   return files.filter(f=>f.name.includes('captions/')).flatMap(f=>f.data.trim().split('\n').map(s=>JSON.parse(s).text));
  });
  assert.deepEqual(entries,['Xin chào anh','Nội dung tiếp theo']);
  await cc.evaluate(el=>{el.textContent='This should not restart recording';});
  await page.waitForTimeout(1800);
  assert.equal((await sessions()).length,1);
  await page.goto(meet);
  await waitSession(2,'recording');
  assert.equal((await sessions())[0].captionTail,'Test captions');
  // Exercise the actual health timer and Stop drain without clicking the toolbar.
  await page.evaluate(()=>{
   document.querySelector('[aria-label=Captions]').textContent='Last line before leaving';
   const heading=document.createElement('h1');
   heading.textContent='You left the meeting';
   document.body.append(heading);
  });
  await waitSession(2,'completed',16500);
  assert.equal((await sessions())[0].captionTail,'Last line before leaving');
  console.log('PASS automatic end screen detection and final caption drain');
  await page.goto('https://app.zoom.us/wc/123/join');
  await waitSession(3,'recording');
  assert.equal((await sessions())[0].captionTail,'Zoom CC');
  await stop(page.frameLocator('iframe').locator('meetscribe-toolbar'),3);
  console.log('PASS automatic Meet, Zoom and Teams, deferred CC, placeholder ignored, first line retained once, stop stays stopped');
  await page.goto('https://teams.live.com/meet/456');
  await bar.waitFor();
  await page.evaluate(()=>{
   for(const line of ['Choose this caption','Wrong region']){
    const box=document.createElement('div');
    box.dataset.tid='closed-caption-renderer';box.textContent=line;
    document.body.append(box);
   }
  });
  await page.waitForTimeout(2000);
  assert.equal((await sessions()).length,3);
  if(!await bar.locator('#caption').isVisible())await bar.locator('#compact').click();
  await bar.locator('#caption').click();
  await cc.first().hover();await cc.first().click();
  await waitSession(4,'recording');
  assert.equal((await sessions())[0].captionTail,'Choose this caption');
  await stop(bar,4);
  console.log('PASS ambiguous captions stay idle until manual region selection');
  await page.goto('https://teams.live.com/meet/789');
  await bar.waitFor();
  // Force a delayed export notification from the previous meeting in this tab.
  const old=(await sessions())[0];
  await worker.evaluate(async({tabId,id})=>{
   const result=await chrome.tabs.sendMessage(tabId,{scope:'meetscribe',target:'content',type:'status',session:{id,status:'completed'}},{frameId:0});
   if(!result?.ok)throw Error('Missing status acknowledgement');
  },{tabId:old.tabId,id:old.id});
  await page.evaluate(()=>{
   const box=document.createElement('div');
   box.dataset.tid='closed-caption-renderer';box.style.minHeight='32px';
   document.body.append(box);
  });
  async function waitForLabel(expected){
   const label=bar.locator('#compactText');
   const deadline=Date.now()+6500;
   while(Date.now()<deadline){
    if(await label.textContent()===expected)return;
    await page.waitForTimeout(100);
   }
   assert.equal(await label.textContent(),expected,await bar.locator('#message').textContent());
  }
  await waitForLabel('Chờ caption');
  await auto.uncheck();await save();
  await waitForLabel('Đã thấy phụ đề');
  await cc.evaluate(el=>{el.textContent='Should stay idle after opt-out';});
  await page.waitForTimeout(1600);
  assert.equal((await sessions()).length,4);
  console.log('PASS previous meeting status ignored, disabling recording disarms a waiting empty caption widget');
 }finally{
  await context.close();
  await fs.rm(dir,{recursive:true});
 }
})().catch(e=>{console.error(e);process.exitCode=1});
