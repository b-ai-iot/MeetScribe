import {t,messageError,errorMessage,loadLanguage,watchLanguage,getMessages} from './i18n.mjs';
import {VERSION,isSupportedMeeting,meetingPlatform,sessionFolder,validEntries} from './model.mjs';
import * as store from './store.mjs';
import {exportFile} from './downloads.mjs';
import {getSettings,SETTING_KEYS} from './settings.mjs';
import {autoRoute,origins,normalizePlatforms} from './auto-open.mjs';
import {exportFileToDirectory,getStoredDirectoryInfo,writeToDirectoryHandle} from './destination.mjs';
import {buildSessionArchive} from './archive.mjs';
import {ended} from './visual.mjs';
import {mapMeetingRect,sendSessionMessage} from './frames.mjs';
import {installToolbar} from './install.mjs';
import {CommandQueue} from './commands.mjs';

const applyLanguage=()=>{chrome.action.setTitle?.({title:t('system.actionTitle')})?.catch(()=>{});};
const messageCodes=new Set(Object.keys(getMessages().vi));
const knownErrorCode=code=>typeof code==='string'&&messageCodes.has(code)?code:null;
const languageReady=loadLanguage().then(()=>applyLanguage());
watchLanguage(applyLanguage);
function responseError(answer,fallback){
 if(knownErrorCode(answer?.errorCode))return messageError(answer.errorCode,answer.errorParams||{});
 return answer?.error||answer?.message?Error(errorMessage(answer)):messageError(fallback);
}

function bytesToBase64(bytes){
 let binary='';const chunk=0x8000;
 for(let i=0;i<bytes.length;i+=chunk){binary+=String.fromCharCode.apply(null,bytes.subarray(i,i+chunk));}
 return btoa(binary);
}

async function waitForDownload(id,timeoutMs=45000){
 return new Promise((resolve,reject)=>{
  let done=false;
  const timer=setTimeout(()=>{if(done)return;done=true;try{chrome.downloads.onChanged.removeListener(listener);}catch{}reject(messageError('system.zipTimeout'));},timeoutMs);
  const finish=(err)=>{if(done)return;done=true;clearTimeout(timer);try{chrome.downloads.onChanged.removeListener(listener);}catch{}if(err)reject(err);else resolve(id);};
  const listener=delta=>{
   if(delta.id===id){
    if(delta.state?.current==='complete')finish(null);
    else if(delta.state?.current==='interrupted'||delta.error)finish(messageError('system.zipInterrupted',{detail:delta.error?.current||t('system.networkError')}));
   }
  };
  chrome.downloads.onChanged.addListener(listener);
  chrome.downloads.search({id},items=>{
   if(items?.[0]&&!done){
    if(items[0].state==='complete')finish(null);
    else if(items[0].state==='interrupted')finish(messageError('system.zipInterrupted',{detail:items[0].error}));
   }
  });
 });
}
const commands=new CommandQueue(),exportLocks=new Map(),endStates=new Map();let offscreenCreating;const frameRoutes=new Map();
const time=()=>new Date().toISOString();
const content=async(tabId,type,data={})=>{
 const frameId=frameRoutes.get(tabId)??(await active(tabId))?.frameId??0;
 return chrome.tabs.sendMessage(tabId,{scope:'meetscribe',target:'content',type,...data},{frameId});
};
async function prepare(tabId){const frameId=await installToolbar(chrome,tabId);frameRoutes.set(tabId,frameId);return frameId;}
async function visualInfo(s){
 const info=await sendSessionMessage(chrome,s,'inspect');
 if((s.frameId??0)===0||!info.rect)return info;
 const [measurement]=await chrome.scripting.executeScript({target:{tabId:s.tabId,frameIds:[0]},args:[info.sourcePath],func:(sourcePath)=>{
  const frames=[...document.querySelectorAll('iframe')].filter(f=>{try{const u=new URL(f.src);return u.protocol==='https:'&&((/(^|\.)zoom\.(us|com)$/.test(u.hostname)&&u.pathname.startsWith('/wc/'))||['teams.microsoft.com','teams.cloud.microsoft','teams.live.com'].includes(u.hostname))&&u.origin+u.pathname===sourcePath;}catch{return false;}});
  const frame=frames.length===1?frames[0]:null;if(!frame)return null;
  const r=frame.getBoundingClientRect();const sx=r.width/(frame.offsetWidth||r.width),sy=r.height/(frame.offsetHeight||r.height);
  return {x:r.left+frame.clientLeft*sx,y:r.top+frame.clientTop*sy,width:frame.clientWidth*sx,height:frame.clientHeight*sy,viewportWidth:innerWidth,viewportHeight:innerHeight};
 }});
 const rect=mapMeetingRect(info.rect,{frameId:s.frameId,directChild:info.directChild,geometry:measurement?.result});
 if(!rect)throw messageError('system.sharePosition');
 return {...info,rect,shareAvailable:!!rect};
} 
const off=(type,data={})=>chrome.runtime.sendMessage({scope:'meetscribe',target:'offscreen',type,...data});
async function offscreen(){
 if((await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']})).length)return;
 if(!offscreenCreating)offscreenCreating=chrome.offscreen.createDocument({url:'offscreen.html',reasons:['USER_MEDIA'],justification:t('system.offscreenJustification')}).finally(()=>offscreenCreating=null);
 await offscreenCreating;
}
async function event(id,type,data={}){return store.writeFile(id,`events/${Date.now()}-${crypto.randomUUID().slice(0,8)}.json`,JSON.stringify({timestamp:time(),type,...data},null,2));}
async function active(tabId){return (await store.listSessions()).find(s=>s.tabId===tabId&&['recording','stopping'].includes(s.status));}
async function publicState(s){if(!s)return null;const {captionTail,...rest}=s;return rest;}
async function publish(s){try{await sendSessionMessage(chrome,s,'status',{session:await publicState(s)});}catch{}}
export async function exportSession(id){
 await languageReady;
 if(exportLocks.has(id))return exportLocks.get(id);
 const job=(async()=>{
  try{
   const currentSession=await store.getSession(id);
   const isCustom=currentSession?.destination==='customDirectory';
   let dirHandle=null;
   if(isCustom){
    dirHandle=await store.getDirectoryHandle(currentSession.destinationId);
    if(!dirHandle){
     throw messageError('system.directoryMissing',{name:currentSession.destinationName||t('system.localFolder')});
    }
   }
   while(true){
    const files=await store.nextExportBatch(id);
    if(!files.length)break;
    for(const file of files){
     if(isCustom)await exportFileToDirectory(file,dirHandle);
     else await exportFile(file,chrome.downloads);
    }
   }
   const s=await store.getSession(id);await publish(s);return s;
  }catch(e){const s=await store.patchSession(id,{exportError:errorMessage(e),exportErrorCode:knownErrorCode(e.code),exportErrorParams:knownErrorCode(e.code)?e.params||{}:null});await publish(s);throw e;}
 })().finally(()=>exportLocks.delete(id));exportLocks.set(id,job);return job;
}
const scheduleExport=id=>exportSession(id).catch(()=>{});
async function start(tab,automatic){return commands.run(tab.id,'start',async()=>{
 const current=await active(tab.id);if(current)return current;
 const check=await content(tab.id,'inspect');
 const ready=automatic?check?.pendingCaption:check?.captionAvailable;
 if(!ready)throw messageError('system.captionRequired');
 const id=crypto.randomUUID(),title=(tab.title||t('system.meeting')).replace(/^(?:Meet|Zoom|Microsoft Teams|Teams)\s*[-–—]\s*/,'').trim();
 const currentSettings=await getSettings();
 if(automatic){
  const route=autoRoute(tab.url);
  if(!route||!currentSettings.autoRecord||!currentSettings.autoOpen.includes(route.platform)||
     !await chrome.permissions.contains({origins:origins[route.platform]}))throw messageError('system.authorizedTabs');
 }
 const isCustom=currentSettings.destination==='customDirectory';
 const activeDestId=isCustom?await store.getActiveDirectoryHandleId():null;
 if(isCustom&&!activeDestId){
  throw messageError('system.directoryRequired');
 }
 const dirInfo=isCustom?await getStoredDirectoryInfo(activeDestId):null;
 const s=await store.createSession({id,tabId:tab.id,frameId:frameRoutes.get(tab.id)??0,platform:meetingPlatform(tab.url),url:tab.url,title,folder:sessionFolder(title,new Date(),id.slice(0,8)),createdAt:time(),status:'recording',count:0,lastSequence:0,version:VERSION,noModelCalls:true,audioRecorded:false,videoRecorded:false,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,visual:'not-selected',destination:isCustom?'customDirectory':'downloads',destinationId:activeDestId,destinationName:isCustom?(dirInfo?.name||t('system.localFolderName')):'Downloads'});
 try{const answer=await sendSessionMessage(chrome,s,'begin',{session:await publicState(s)});if(!answer?.ok)throw responseError(answer,'system.collectorStart');}
 catch(e){await store.patchSession(id,{status:'interrupted',error:e.message});throw e;}
 await event(id,'started');scheduleExport(id);return s;
 });}
async function stop(s,reason='user-stop',sourceClosed=false){return commands.run(s.tabId,'stop',async()=>{
 s=await store.getSession(s.id);if(!['recording','stopping'].includes(s.status))return s;
 await store.patchSession(s.id,{status:'stopping'});
 let interruption=sourceClosed;
 if(!sourceClosed){
  try{const ack=await sendSessionMessage(chrome,s,'end');if(!ack?.ok)throw responseError(ack,'system.captionDrain');}
  catch(e){interruption=true;await event(s.id,'caption-drain-failed',{error:e.message});}
 }
 try{await off('stop',{sid:s.id,final:true});}catch{}
 s=await store.finalizeSession(s.id,{interrupted:interruption,reason});
 endStates.delete(s.id);
 await publish(s);
 if(reason==='zip-stop'){
  try{await exportSession(s.id);}catch(e){}
 }else{
  await exportSession(s.id);
 }
 return store.getSession(s.id);
 });}
async function visualStart(s){
 if(s.visual==='ready')return;
 const token=crypto.randomUUID();
 await store.patchSession(s.id,{visualToken:token,visual:'starting'});
 const check=async()=>{const current=await store.getSession(s.id);if(current.status!=='recording'||current.visualToken!==token)throw messageError('system.visualCancelled');};
 try{
  await offscreen();await check();
  const streamId=await chrome.tabCapture.getMediaStreamId({targetTabId:s.tabId});await check();
  const ack=await off('start',{sid:s.id,tabId:s.tabId,streamId,token});
  if(!ack?.ok)throw responseError(ack,'system.visualStream');
  await check();
  const updated=await store.setVisualState(s.id,token,{visual:'ready',visualError:null,visualErrorCode:null,visualErrorParams:null});
  if(updated.visualToken!==token||updated.status!=='recording'){await off('stop',{sid:s.id});return;}
  await event(s.id,'visual-started');
 }catch(e){
  const updated=await store.setVisualState(s.id,token,{visual:'unavailable',visualError:errorMessage(e),visualErrorCode:knownErrorCode(e.code),visualErrorParams:knownErrorCode(e.code)?e.params||{}:null});
  if(updated.status!=='recording'||updated.visualToken!==token){await off('stop',{sid:s.id}).catch(()=>{});return;}
  await event(s.id,'visual-unavailable',{error:e.message});throw messageError('system.visualUnavailable',{detail:errorMessage(e)});
 }
}
chrome.action.onClicked.addListener(tab=>{
 (async()=>{
  await languageReady;
  if(!isSupportedMeeting(tab.url)){await chrome.tabs.create({url:chrome.runtime.getURL('library.html')});return;}
  await prepare(tab.id);
  const s=await active(tab.id);
  if(s){const check=await content(tab.id,'inspect');if(check?.sid!==s.id){await stop(s,'collector-replaced',true);}else await publish(s);}
 })().catch(e=>{chrome.action.setBadgeText({tabId:tab.id,text:'!'}).catch(()=>{});console.warn('MeetScribe action:',e.message);});
});
async function receive(msg,sender){
 await languageReady;
 if(sender.id!==chrome.runtime.id)throw messageError('system.invalidSender');
 const lib=sender.url===chrome.runtime.getURL('library.html');
 const visual=sender.url===chrome.runtime.getURL('offscreen.html');
 const tab=sender.tab;
 if(lib){
  if(msg.type==='list')return {sessions:await store.listSessions()};
  const s=await store.getSession(msg.sid);if(!s)throw messageError('system.sessionMissing');
  if(msg.type==='retry'){await exportSession(s.id);return {session:await publicState(await store.getSession(s.id))};}
  if(msg.type==='show-folder'){if(s.lastDownloadId)await chrome.downloads.show(s.lastDownloadId);else await chrome.downloads.showDefaultFolder();return {};}
  if(msg.type==='stop'){return {session:await publicState(await stop(s,'library-stop'))};}
  if(msg.type==='rename'){
   if(!msg.title||typeof msg.title!=='string'||!msg.title.trim())throw messageError('system.invalidTitle');
   const updated=await store.renameSession(s.id,msg.title.trim());
   return {session:await publicState(updated)};
  }
  if(msg.type==='delete'){
   if(['recording','stopping'].includes(s.status))throw messageError('system.deleteActive');
   await store.deleteSession(s.id);
   return {deleted:true,sid:s.id};
  }
  if(msg.type==='session-details'){
   return {session:s,...await store.sessionPreview(s.id),captionTail:s.captionTail||null};
  }
  if(msg.type==='export-zip'){
   let targetSession=s;
   if(['recording','stopping'].includes(targetSession.status)){
    if(msg.stopFirst){targetSession=await stop(targetSession,'zip-stop');}
    else throw messageError('system.zipRecording');
   }
   const maxBytes=500*1024*1024;
   const files=await store.readSessionFilesBounded(targetSession.id,maxBytes);
   const zipBytes=await buildSessionArchive(targetSession,files,{maxBytes});
   const safeTitle=(targetSession.title||'Cuoc-hop').replace(/[\\/:*?"<>|]/g,'-').slice(0,50);
   const zipName=`MeetScribe-${targetSession.createdAt.slice(0,10)}-${safeTitle}-${targetSession.id.slice(0,8)}.zip`;
   if(msg.destination==='customDirectory'||(msg.destination!=='downloads'&&targetSession.destination==='customDirectory')){
    const dirHandle=await store.getDirectoryHandle(targetSession.destinationId);
    if(!dirHandle)throw messageError('system.zipDirectoryMissing');
    const perm=await dirHandle.queryPermission?.({mode:'readwrite'});
    if(perm!=='granted')throw messageError('system.zipDirectoryPermission');
    const fh=await dirHandle.getFileHandle(zipName,{create:true});
    await writeToDirectoryHandle(fh,zipBytes);
    return {savedTo:'directory',filename:zipName};
   }
   const b64=bytesToBase64(zipBytes);
   const dataUrl=`data:application/zip;base64,${b64}`;
   const saveAs=msg.saveAs!==undefined?Boolean(msg.saveAs):false;
   const downloadId=await chrome.downloads.download({url:dataUrl,filename:zipName,saveAs,conflictAction:'uniquify'});
   await waitForDownload(downloadId);
   return {savedTo:'downloads',downloadId,filename:zipName};
  }
  throw messageError('system.libraryCommand');
 }
 if(visual){
  const s=await store.getSession(msg.sid);if(!s||!['recording','stopping'].includes(s.status)||msg.token&&msg.token!==s.visualToken)throw messageError('system.visualInactive');
  if(msg.type==='visual-inspect'){const info=await visualInfo(s);return {...info,captionContext:s.captionTail||'',captionAt:s.lastCaptionAt||null};}
  if(msg.type==='visual-frame'){
   if(typeof msg.data!=='string'||!msg.data.startsWith('data:image/png;base64,')||msg.data.length>30000000||!Number.isFinite(msg.bytes)||msg.bytes<1)throw messageError('system.invalidImage');
   const stats=await store.saveImage(s.id,{name:msg.name,data:msg.data,bytes:msg.bytes,event:msg.event});
   await publish(await store.getSession(s.id));scheduleExport(s.id);return stats;
  }
  if(msg.type==='visual-event'){await event(s.id,msg.eventType,msg.data||{});return {};}
  if(msg.type==='visual-lost'){await store.patchSession(s.id,{visual:'unavailable',visualError:errorMessage(msg),visualErrorCode:knownErrorCode(msg.errorCode),visualErrorParams:knownErrorCode(msg.errorCode)?msg.errorParams||{}:null});await event(s.id,'visual-unavailable',{error:msg.error});await publish(await store.getSession(s.id));return {};}
  throw messageError('system.visualCommand');
 }
 if(!tab||!isSupportedMeeting(sender.url)||!isSupportedMeeting(tab.url))throw messageError('system.authorizedTabs');
 if(msg.type==='open-library'){await chrome.tabs.create({url:chrome.runtime.getURL('library.html')});return {};}
 if(msg.type==='open-settings'){if(chrome.runtime.openOptionsPage)await chrome.runtime.openOptionsPage();else await chrome.tabs.create({url:chrome.runtime.getURL('settings.html')});return {};}
 if(msg.type==='start'){const current=await active(tab.id);if(current&&(sender.frameId??0)!==(current.frameId??0))throw messageError('system.frameMismatch');frameRoutes.set(tab.id,sender.frameId??0);return {session:await publicState(await start(tab,msg.automatic===true))};}
 let s=msg.sid?await store.getSession(msg.sid):await active(tab.id);
 if(s&&(s.tabId!==tab.id||s.url!==tab.url||(s.frameId??0)!==(sender.frameId??0)))throw messageError('system.sourceMismatch');
 if(msg.type==='status')return {session:await publicState(s)};
 if(!s)throw messageError('system.noRecording');
 if(msg.type==='caption'){
  if(!validEntries(msg.entries))throw messageError('system.invalidCaptions');
  const result=await store.appendCaptions(s.id,msg.entries);scheduleExport(s.id);return result;
 }
 if(msg.type==='stop')return {session:await publicState(await stop(s))};
 if(!['recording','stopping'].includes(s.status))throw messageError('system.sessionClosed');
 if(msg.type==='visual-start'){await visualStart(s);return {session:await publicState(await store.getSession(s.id))};}
 if(msg.type==='clear-share'){await store.patchSession(s.id,{visual:'not-selected',visualToken:crypto.randomUUID()});await off('stop',{sid:s.id}).catch(()=>{});await event(s.id,'share-cleared');return {};}
 if(msg.type==='mark'){
  await event(s.id,'user-mark',{captionAt:s.lastCaptionAt,captionContext:s.captionTail});
  let result;try{result=await off('mark',{sid:s.id});}catch{}
  return {saved:!!result?.saved,message:result?.message||t('system.markNoImage')};
 }
 if(msg.type==='health'){
  const health=JSON.stringify([msg.captionAvailable,msg.shareAvailable]);
  if(health!==s.health){await store.patchSession(s.id,{health});await event(s.id,'source-health',{captionAvailable:msg.captionAvailable,shareAvailable:msg.shareAvailable});}
  const text=(msg.texts||[]).find(t=>ended({statusText:t,hasLeave:msg.hasLeave}));
  const previous=endStates.get(s.id);const count=text?(previous?.text===text?previous.count+1:1):0;
  endStates.set(s.id,{text,count});
  if(count>=2)setTimeout(()=>stop(s,'explicit-end-screen').catch(()=>{}),0);
  return {session:await publicState(await store.getSession(s.id))};
 }
 throw messageError('system.unknownCommand');
}
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
 if(msg?.scope!=='meetscribe'||msg.target!=='worker')return;
 receive(msg,sender).then(data=>reply({ok:true,...data})).catch(e=>reply({ok:false,error:errorMessage(e),errorCode:knownErrorCode(e.code),errorParams:knownErrorCode(e.code)?e.params||{}:null}));return true;
});
// The site grant exposes a URL only for approved origins. No global tabs
// permission, polling, caption collection or capture grant is needed here.
const openingTabs=new Map();
async function autoOpen(id,url,route){
 if(openingTabs.get(id)===url)return;
 openingTabs.set(id,url);
 try{
  const key=SETTING_KEYS.autoOpen;
  const prefs=await chrome.storage.local.get([key]);
  if(!normalizePlatforms(prefs[key]).includes(route.platform))return;
  if(!await chrome.permissions.contains({origins:origins[route.platform]}))return;
  if(openingTabs.get(id)!==url||(await chrome.tabs.get(id)).url!==url)return;
  const frameId=await installToolbar(chrome,id,route);
  if(frameId!==null&&openingTabs.get(id)===url)frameRoutes.set(id,frameId);
 }finally{
  if(openingTabs.get(id)===url)openingTabs.delete(id);
 }
}
chrome.tabs.onRemoved.addListener(id=>{
 openingTabs.delete(id);frameRoutes.delete(id);
 active(id).then(s=>s&&stop(s,'meeting-tab-closed',true)).catch(()=>{});
});
chrome.tabs.onUpdated.addListener((id,change,tab)=>{
 if(change.status==='loading'){
  openingTabs.delete(id);
  active(id).then(s=>s&&stop(s,'meeting-page-navigation',true)).catch(()=>{});
  return;
 }
 if(tab?.status!=='complete'||!tab.url)return;
 if(change.status!=='complete'&&!change.url&&!change.title)return;
 const route=autoRoute(tab.url);
 if(!route)return;
 // A Teams call can replace chat in the same shell without a URL change.
 if(change.status!=='complete'&&!change.url&&!route.requireCall)return;
 autoOpen(id,tab.url,route).catch(()=>{/* Tab closed, navigated or permission revoked. Manual open remains available. */});
});
chrome.runtime.onInstalled.addListener(()=>chrome.alarms.create('export-retry',{periodInMinutes:1}));
chrome.runtime.onStartup.addListener(()=>{
 chrome.alarms.create('export-retry',{periodInMinutes:1});
 languageReady.then(()=>store.listSessions()).then(async sessions=>{for(const s of sessions){if(['recording','stopping'].includes(s.status))await stop(s,'browser-restarted',true);else if(s.pendingExports)scheduleExport(s.id);}}).catch(()=>{});
});
chrome.alarms.onAlarm.addListener(async alarm=>{if(alarm.name!=='export-retry')return;await languageReady;for(const s of await store.listSessions())if(s.pendingExports)scheduleExport(s.id);});
