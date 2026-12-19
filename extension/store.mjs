import {t,messageError} from './i18n.mjs';
import {validEntries} from './model.mjs';
let opening;
export function database(){return opening ||= new Promise((resolve,reject)=>{
 const req=indexedDB.open('meetscribe-local-v1',2);
 req.onupgradeneeded=()=>{
  const db=req.result;
  if(!db.objectStoreNames.contains('sessions'))db.createObjectStore('sessions',{keyPath:'id'});
  if(!db.objectStoreNames.contains('files')){const files=db.createObjectStore('files',{keyPath:'id'});files.createIndex('pending',['sid','state']);}
  if(!db.objectStoreNames.contains('destination_handles'))db.createObjectStore('destination_handles',{keyPath:'id'});
 };
 req.onsuccess=()=>resolve(req.result);req.onerror=()=>{opening=null;reject(req.error);};
});}
const request=req=>new Promise((resolve,reject)=>{req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
export async function getSession(id){return request((await database()).transaction('sessions').objectStore('sessions').get(id));}
export async function listSessions(){return (await request((await database()).transaction('sessions').objectStore('sessions').getAll())).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));}
function addFile(tx,s,name,data,mime='application/json',isDataURL=false){
 const file={id:s.id+'/'+name,sid:s.id,name:s.folder+'/'+name,data,mime,isDataURL,state:0};
 tx.objectStore('files').put(file);s.pendingExports=(s.pendingExports||0)+1;return file;
}
async function mutate(id,fn){const db=await database();return new Promise((resolve,reject)=>{
 const tx=db.transaction(['sessions','files'],'readwrite',{durability:'strict'});let result;
 tx.oncomplete=()=>resolve(result);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||messageError('system.journalAborted'));
 const req=tx.objectStore('sessions').get(id);req.onsuccess=()=>{
  const s=req.result;if(!s){tx.abort();return;}
  try{result=fn(tx,s);tx.objectStore('sessions').put(s);}catch(e){reject(e);tx.abort();}
 };
});}
export async function createSession(s){const db=await database();return new Promise((resolve,reject)=>{
 const tx=db.transaction(['sessions','files'],'readwrite',{durability:'strict'});
 s={...s,pendingExports:0,fileIndex:0,images:0,imageBytes:0};
 tx.objectStore('sessions').add(s);
 addFile(tx,s,'session.json',JSON.stringify(s,null,2));tx.objectStore('sessions').put(s);
 tx.oncomplete=()=>resolve(s);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
});}
export function patchSession(id,patch){return mutate(id,(_tx,s)=>Object.assign(s,patch));}
export function appendCaptions(id,entries){
 if(!validEntries(entries))return Promise.reject(messageError('system.invalidBatch'));
 return mutate(id,(tx,s)=>{
  if(s.status!=='recording'&&s.status!=='stopping')throw messageError('system.notCollecting');
  const fresh=entries.filter(e=>e.sequence>s.lastSequence);
  if(!fresh.length)return {count:s.count,lastSequence:s.lastSequence};
  if(fresh[0].sequence!==s.lastSequence+1)throw messageError('system.sequenceGap');
  s.fileIndex++;s.count+=fresh.length;s.lastSequence=fresh.at(-1).sequence;s.lastCaptionAt=fresh.at(-1).timestamp;
  s.captionTail=fresh.at(-1).text.slice(-1500);
  addFile(tx,s,`captions/part-${String(s.fileIndex).padStart(6,'0')}.jsonl`,fresh.map(e=>JSON.stringify(e)).join('\n')+'\n','application/octet-stream');
  return {count:s.count,lastSequence:s.lastSequence};
 });
}
export function writeFile(id,name,data,mime='application/json',isDataURL=false){
 if(!/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+$/.test(name)||name.includes('..'))return Promise.reject(messageError('system.journalPath'));
 return mutate(id,(tx,s)=>addFile(tx,s,name,data,mime,isDataURL));
}
export function saveImage(id,{name,data,bytes,event}){return mutate(id,(tx,s)=>{
 if(!['recording','stopping'].includes(s.status))throw messageError('system.imageCollectingEnded');
 const now=Date.now();s.imageTimes=(s.imageTimes||[]).filter(t=>now-t<3600000);
 if(s.images>=120||s.imageTimes.length>=30||s.imageBytes+bytes>104857600)throw messageError('system.imageBudget');
 addFile(tx,s,'images/'+name,data,'image/png',true);
 addFile(tx,s,'images/'+name+'.json',JSON.stringify(event,null,2));
 s.images++;s.imageTimes.push(now);s.imageBytes+=bytes;return {images:s.images,imageBytes:s.imageBytes};
});}
export async function pendingFiles(id){return request((await database()).transaction('files').objectStore('files').index('pending').getAll([id,0]));}
// Keep a failed export backlog bounded, even when it contains many PNGs.
// A marker may sort before images in the index. Only export it on its own
// when a fresh query confirms that all other files have been acknowledged.
export async function nextExportBatch(id){
 const index=(await database()).transaction('files').objectStore('files').index('pending');
 const batch=await request(index.getAll([id,0],4));
 return batch.length>1?batch.filter(file=>file.id!==id+'/finished.json'):batch;
}
export async function allSessionFiles(id){
 const db=await database();
 return new Promise((resolve,reject)=>{
  const tx=db.transaction('files','readonly');
  const store=tx.objectStore('files');
  const range=IDBKeyRange.bound(id+'/',id+'/￿');
  const req=store.getAll(range);
  req.onsuccess=()=>resolve(req.result||[]);
  req.onerror=()=>reject(req.error);
 });
}
const encoder=new TextEncoder();
function fileBytes({data,isDataURL}){
 if(typeof data!=='string')return data?.byteLength??0;
 if(!isDataURL||!data.startsWith('data:'))return encoder.encode(data).length;
 const comma=data.indexOf(',');
 if(comma===-1)return 0;
 const padding=data.endsWith('==')?2:data.endsWith('=')?1:0;
 return Math.max(0,Math.floor((data.length-comma-1)*.75)-padding);
}

// Cursor iteration avoids retaining every caption and image just to render
// the inspector. No schema migration is needed for existing recordings.
export async function sessionPreview(id){
 const db=await database();
 const range=IDBKeyRange.bound(id+'/',id+'/\uffff');
 return new Promise((resolve,reject)=>{
  const tx=db.transaction('files','readonly');
  const req=tx.objectStore('files').openCursor(range);
  const images=[];
  let backupBytes=0;
  tx.onabort=()=>reject(tx.error||messageError('system.journalAborted'));
  req.onerror=()=>reject(req.error);
  req.onsuccess=()=>{
   const cursor=req.result;
   if(!cursor){resolve({backupBytes,images});return;}
   const file=cursor.value;
   backupBytes+=fileBytes(file);
   if(images.length<6&&file.isDataURL&&typeof file.data==='string'&&file.data.startsWith('data:image/')){
    images.push({name:file.name.split('/').pop(),data:file.data});
   }
   cursor.continue();
  };
 });
}
export async function readSessionFilesBounded(id, maxBytes = 500 * 1024 * 1024){
 const db=await database();
 return new Promise((resolve,reject)=>{
  const tx=db.transaction('files','readonly');
  const store=tx.objectStore('files');
  const range=IDBKeyRange.bound(id+'/',id+'/￿');
  const req=store.openCursor(range);
  const files=[];
  let totalBytes=0;
  req.onsuccess=(e)=>{
   const cursor=e.target.result;
   if(!cursor){
    resolve(files);
    return;
   }
   const f=cursor.value;
   totalBytes+=fileBytes(f);
   if(totalBytes>maxBytes){
    reject(messageError('system.archiveSize',{actual:Math.round(totalBytes/(1024*1024)),limit:Math.round(maxBytes/(1024*1024))}));
    return;
   }
   files.push(f);
   cursor.continue();
  };
  req.onerror=()=>reject(req.error);
 });
}
export const sessionFilesForExport = readSessionFilesBounded;
export function markExported(file,download){return mutate(file.sid,(tx,s)=>{
 const req=tx.objectStore('files').get(file.id);req.onsuccess=()=>{
  const current=req.result;if(!current||current.state!==0)return;
  current.state=1;current.downloadId=download.id;current.absolutePath=download.filename;current.data=file.data;
  tx.objectStore('files').put(current);s.pendingExports=Math.max(0,s.pendingExports-1);s.lastDownloadId=download.id;s.exportError=null;s.exportErrorCode=null;s.exportErrorParams=null;
  tx.objectStore('sessions').put(s);
 };
});}

export function setVisualState(id,token,patch){return mutate(id,(_tx,s)=>{
 if(s.status==='recording'&&s.visualToken===token)Object.assign(s,patch);
 return s;
});}
export function finalizeSession(id,{interrupted=false,reason,endedAt=new Date().toISOString()}){
 return mutate(id,(tx,s)=>{
  if(['completed','interrupted'].includes(s.status))return s;
  Object.assign(s,{status:interrupted?'interrupted':'completed',endedAt,reason,visual:'stopped',visualToken:crypto.randomUUID()});
  const {captionTail,...metadata}=s;
  addFile(tx,s,'events/finished.json',JSON.stringify({timestamp:endedAt,type:interrupted?'interrupted':'stopped',reason}));
  addFile(tx,s,'session-final.json',JSON.stringify(metadata,null,2));
  addFile(tx,s,'finished.json',JSON.stringify({id:s.id,endedAt,reason,status:s.status,captionUpdates:s.count,images:s.images,reportStatus:'awaiting-user-request'},null,2));
  return s;
 });
}

export function renameSession(id, title){
 if(!title||typeof title!=='string'||!title.trim())throw messageError('system.invalidTitle');
 return mutate(id,(_tx,s)=>{
  s.title=title.trim();
  return s;
 });
}

export async function deleteSession(id){
 const s=await getSession(id);
 if(!s)return;
 if(['recording','stopping'].includes(s.status)){
  throw messageError('system.deleteActiveLegacy');
 }
 const db=await database();
 return new Promise((resolve,reject)=>{
  const tx=db.transaction(['sessions','files'],'readwrite',{durability:'strict'});
  tx.oncomplete=()=>resolve();
  tx.onerror=()=>reject(tx.error);
  tx.onabort=()=>reject(tx.error);
  tx.objectStore('sessions').delete(id);
  tx.objectStore('files').delete(IDBKeyRange.bound(id+'/',id+'/￿'));
 });
}

export async function sessionBackupBytes(id, existingFiles=null){
 if(existingFiles)return existingFiles.reduce((sum,file)=>sum+fileBytes(file),0);
 return (await sessionPreview(id)).backupBytes;
}

export async function saveDirectoryHandle(handle,id=crypto.randomUUID()){
 const db=await database();
 const item={id,handle,name:handle?.name||t('system.folder'),updatedAt:new Date().toISOString()};
 return new Promise((resolve,reject)=>{
  const tx=db.transaction('destination_handles','readwrite');
  tx.oncomplete=()=>resolve(item);
  tx.onerror=()=>reject(tx.error);
  tx.onabort=()=>reject(tx.error||messageError('system.transactionAborted'));
  try{
   tx.objectStore('destination_handles').put(item);
   tx.objectStore('destination_handles').put({id:'active',activeId:id});
  }catch(e){
   try{tx.abort();}catch{}
   reject(e);
  }
 });
}
export async function getActiveDirectoryHandleId(){
 const db=await database();
 if(!db.objectStoreNames.contains('destination_handles'))return null;
 return new Promise((resolve,reject)=>{
  const tx=db.transaction('destination_handles','readonly');
  const req=tx.objectStore('destination_handles').get('active');
  req.onsuccess=()=>resolve(req.result?.activeId||null);
  req.onerror=()=>reject(req.error);
 });
}
export async function getDirectoryHandle(id){
 const db=await database();
 if(!db.objectStoreNames.contains('destination_handles'))return null;
 const targetId = id === undefined ? await getActiveDirectoryHandleId() : id;
 if(!targetId)return null;
 return new Promise((resolve,reject)=>{
  const tx=db.transaction('destination_handles','readonly');
  const req=tx.objectStore('destination_handles').get(targetId);
  req.onsuccess=()=>{
   const res=req.result;
   if(!res)resolve(null);
   else resolve(res.handle||null);
  };
  req.onerror=()=>reject(req.error);
 });
}
export async function clearDirectoryHandle(id){
 const db=await database();
 if(!db.objectStoreNames.contains('destination_handles'))return;
 const targetId=id||await getActiveDirectoryHandleId();
 return new Promise((resolve,reject)=>{
  const tx=db.transaction('destination_handles','readwrite');
  tx.oncomplete=()=>resolve();
  tx.onerror=()=>reject(tx.error);
  if(targetId)tx.objectStore('destination_handles').delete(targetId);
  if(!id||id===targetId)tx.objectStore('destination_handles').delete('active');
 });
}
