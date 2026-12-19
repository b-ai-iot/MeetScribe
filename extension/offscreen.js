import {t,messageError,errorMessage,loadLanguage,watchLanguage,getMessages} from './i18n.mjs';
import {decide,PersistentChange} from './visual.mjs';
const messageCodes=new Set(Object.keys(getMessages().vi));
const knownErrorCode=code=>typeof code==='string'&&messageCodes.has(code)?code:null;
const languageReady=loadLanguage();
watchLanguage(()=>{});
const video=document.getElementById('source');let active=null,pendingStart=null;const histories=new Map();
async function send(type,data={}){const ack=await chrome.runtime.sendMessage({scope:'meetscribe',target:'worker',type,...data});if(!ack?.ok)throw (knownErrorCode(ack?.errorCode)?messageError(ack.errorCode,ack.errorParams||{}):ack?.error||ack?.message?Error(errorMessage(ack)):messageError('system.workerAck'));return ack;}
// Keep only a small readback surface between samples. Encode a full crop
// asynchronously only after the selection logic decides to save it.
function thumbnail(s,x,y,w,h,key){
 if(!s.thumb){
  const canvas=document.createElement('canvas');
  canvas.width=320;canvas.height=180;
  s.thumb=canvas.getContext('2d',{willReadFrequently:true});
 }
 s.thumb.drawImage(video,x,y,w,h,0,0,320,180);
 return {width:320,height:180,data:s.thumb.getImageData(0,0,320,180).data,key};
}
async function encodeCrop(x,y,w,h,remaining){
 const canvas=document.createElement('canvas');canvas.width=w;canvas.height=h;
 canvas.getContext('2d').drawImage(video,x,y,w,h,0,0,w,h);
 const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
 if(!blob)throw messageError('system.invalidImage');
 if(blob.size>remaining)return null;
 const data=await new Promise((resolve,reject)=>{
  const reader=new FileReader();
  reader.onload=()=>resolve(reader.result);
  reader.onerror=()=>reject(reader.error);
  reader.readAsDataURL(blob);
 });
 return {data,bytes:blob.size};
}
async function sample(s,important=false){
 if(s!==active||s.stopping||s.flight)return {saved:false,message:t('system.imageBusy')};
 s.flight=capture(s,important);
 try{return await s.flight;}finally{s.flight=null;}
}
async function capture(s,important){
  const now=Date.now(),info=await send('visual-inspect',{sid:s.sid,token:s.token});
  if(s.stopping||active!==s)return {saved:false};
  if(!info.shareAvailable||!info.rect||video.readyState<2){s.persistent.reset();return {saved:false,message:t('system.markSelectShare')};}
  if(s.lastSample&&now-s.lastSample>45000)await send('visual-event',{sid:s.sid,token:s.token,eventType:'sampling-gap',data:{from:new Date(s.lastSample).toISOString(),to:new Date(now).toISOString()}});
  if(s.stopping||active!==s)return {saved:false};
  s.lastSample=now;
  const r=info.rect;
  if(![r.x,r.y,r.w,r.h].every(Number.isFinite)||r.x<0||r.y<0||r.w<=0||r.h<=0||r.x+r.w>1.001||r.y+r.h>1.001)throw messageError('system.invalidRectangle');
  const x=Math.round(r.x*video.videoWidth),y=Math.round(r.y*video.videoHeight),w=Math.min(Math.round(r.w*video.videoWidth),video.videoWidth-x),h=Math.min(Math.round(r.h*video.videoHeight),video.videoHeight-y);
  if(w<8||h<8)return {saved:false,message:t('system.shareSmall')};
  const frame=thumbnail(s,x,y,w,h,r.key);
  let result=decide(frame,{now,saved:s.history.saved,usedBytes:s.history.bytes,important});let persistentEdit=false;
  if(!important&&['review','duplicate'].includes(result.status)&&result.metrics?.changedRatio>=.0002&&!result.metrics.exact){
   if(s.persistent.observe(frame,now)&&now-(s.history.saved.at(-1)?.time||0)>=30000){result=decide(frame,{now,saved:s.history.saved,usedBytes:s.history.bytes,important:true});persistentEdit=true;}
  }else s.persistent.reset();
  const evidence={capturedAt:new Date(now).toISOString(),rect:r,captionAt:info.captionAt,captionContext:info.captionContext,importantBy:important?'user-mark':persistentEdit?'persistent-local-change':null};
  if(result.status!=='save'){
   // Log reuse and limits, not every unchanged sample.
   if(result.reference!==s.lastReference||important||result.status==='limit')await send('visual-event',{sid:s.sid,token:s.token,eventType:'screen-'+result.status,data:{...evidence,reference:result.reference,metrics:result.metrics}});
   s.lastReference=result.reference;
   return {saved:false,message:result.reference?t('system.imageReused'):t('system.imageNotReady')};
  }
  const encoded=await encodeCrop(x,y,w,h,104857600-s.history.bytes);
  if(!encoded)return {saved:false,message:t('system.imageLimit')};
  if(s.stopping||active!==s)return {saved:false};
  const {data,bytes}=encoded;
  const name=`screen-${String(s.history.saved.length+1).padStart(3,'0')}-${now}.png`;
  await send('visual-frame',{sid:s.sid,token:s.token,name,data,bytes,event:{...evidence,image:'images/'+name,bytes,metrics:result.metrics}});
  s.history.saved.push({id:name,time:now,frame,bytes});s.history.bytes+=bytes;s.persistent.reset();s.lastReference=name;
  return {saved:true,message:t('system.imageSaved')};
}
function release(s){
 clearInterval(s.timer);
 s.stream?.getTracks().forEach(track=>track.stop());
 s.stream=null;
 if(active===s)active=null;
 if(s.attached){video.srcObject=null;s.attached=false;}
}
async function stop(sid,final=false){
 if(final)histories.delete(sid);
 const s=active?.sid===sid?active:pendingStart?.sid===sid?pendingStart:null;
 if(!s)return;
 s.stopping=true;
 // Detach immediately even when play() is pending. A late media grant is
 // released by start's catch block. Drain any already submitted frame.
 release(s);
 await s.flight?.catch(()=>{});
}
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
 if(sender.id!==chrome.runtime.id||msg?.scope!=='meetscribe'||msg.target!=='offscreen')return;
 (async()=>{
  await languageReady;
  if(msg.type==='start'){
   if(pendingStart)throw messageError('system.visualStarting');
   if(active){if(active.sid===msg.sid)return {};throw messageError('system.visualInUse');}
   const s={sid:msg.sid,token:msg.token,persistent:new PersistentChange(),stopping:false};
   pendingStart=s;
   try{
    s.stream=await navigator.mediaDevices.getUserMedia({audio:false,video:{mandatory:{chromeMediaSource:'tab',chromeMediaSourceId:msg.streamId}}});
    if(s.stopping)throw messageError('system.visualStartCancelled');
    video.srcObject=s.stream;s.attached=true;
    await video.play();
    if(s.stopping)throw messageError('system.visualStartCancelled');
    s.history=histories.get(s.sid)||{saved:[],bytes:0};
    histories.set(s.sid,s.history);
    active=s;
    s.stream.getVideoTracks()[0].addEventListener('ended',()=>{
     if(active!==s||s.stopping)return;
     release(s);
     send('visual-lost',{sid:s.sid,token:s.token,error:t('system.visualEnded'),errorCode:'system.visualEnded',errorParams:{}}).catch(()=>{});
    });
    await sample(s);
    if(s.stopping||active!==s)throw messageError('system.visualStartCancelled');
    s.timer=setInterval(()=>sample(s).catch(async e=>{
     if(active!==s||s.stopping)return;
     await stop(s.sid);
     send('visual-lost',{sid:s.sid,token:s.token,error:errorMessage(e),errorCode:knownErrorCode(e.code),errorParams:knownErrorCode(e.code)?e.params||{}:null}).catch(()=>{});
    }),15000);
    return {};
   }catch(e){
    release(s);
    throw e;
   }finally{pendingStart=null;}
  }
  if(msg.type==='stop'){await stop(msg.sid,msg.final);return {};}
  if(msg.type==='mark')return active?.sid===msg.sid?sample(active,true):{saved:false,message:t('system.markVisualOff')};
  throw messageError('system.unknownVisualCommand');
 })().then(data=>reply({ok:true,...data})).catch(e=>reply({ok:false,error:errorMessage(e),errorCode:knownErrorCode(e.code),errorParams:knownErrorCode(e.code)?e.params||{}:null}));return true;
});
