import {meetingPlatform} from './model.mjs';

// These are optional host grants. Permission alone is never an opt-in.
export const origins = {
 meet: ['https://meet.google.com/*'],
 zoom: ['https://*.zoom.us/*','https://*.zoom.com/*'],
 teams: ['https://teams.microsoft.com/*','https://teams.cloud.microsoft/*','https://teams.live.com/*']
};
export const platforms = Object.keys(origins);
export const normalizePlatforms = value => platforms.filter(id => Array.isArray(value) && value.includes(id));

export function autoRoute(url) {
 const platform = meetingPlatform(url);
 if(!platform)return null;
 const {pathname,hash,searchParams} = new URL(url);
 if(platform==='meet'){
  if(!/^\/(?:[a-z]{3}-[a-z]{4}-[a-z]{3}|lookup\/[^/]+)\/?$/i.test(pathname))return null;
 }
 if(platform==='teams'){
  const joining = /\/(?:l\/meetup-join|meet|meetup-join|prejoin|calling)(?:[/?]|$)/i;
  if(!joining.test(pathname) && !joining.test(hash) && searchParams.get('meetingjoin')!=='true'){
   // Teams also runs calls and ordinary chat at the same /v2/ shell URL.
   if(!/^\/(?:v2\/?|_\/?)?$/.test(pathname))return null;
   return {platform,requireCall:true};
  }
 }
 return {platform,requireCall:false};
}

export async function allowedPlatforms(permissions, selected){
 const enabled=normalizePlatforms(selected);
 const granted=await Promise.all(enabled.map(id=>permissions.contains({origins:origins[id]})));
 return enabled.filter((_,index)=>granted[index]);
}

// Request directly in the Save click's user gesture, before any storage I/O.
export async function saveWithAccess(permissions,previous,next,save){
 const added=normalizePlatforms(next).filter(id=>!previous.includes(id));
 const removed=normalizePlatforms(previous).filter(id=>!next.includes(id));
 const request={origins:added.flatMap(id=>origins[id])};
 if(added.length && (!permissions || !await permissions.request(request)))return null;
 let result;
 try{
  result=await save();
 }catch(error){
  if(added.length)await permissions.remove(request).catch(()=>{});
  throw error;
 }
 // Commit the opt-out before releasing access so future tabs stay disabled.
 if(removed.length)await permissions.remove({origins:removed.flatMap(id=>origins[id])});
 return result;
}
