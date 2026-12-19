import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {allowedPlatforms,autoRoute,origins,normalizePlatforms,saveWithAccess} from '../extension/auto-open.mjs';
import {getSettings,saveSettings,resetSettings} from '../extension/settings.mjs';

test('automatic toolbar grants are optional and limited to supported HTTPS origins',async()=>{
 const manifest=JSON.parse(await readFile(new URL('../extension/manifest.json',import.meta.url)));
 assert.equal(manifest.host_permissions,undefined);
 assert.equal(manifest.permissions.includes('tabs'),false);
 assert.deepEqual(manifest.optional_host_permissions,Object.values(origins).flat());
 assert.deepEqual(normalizePlatforms(['teams','meet','meet','example.com']),['meet','teams']);
 assert.deepEqual(normalizePlatforms('meet'),[]);
});
test('auto-open distinguishes meeting routes, Teams shells and unrelated pages',()=>{
 for(const url of ['https://meet.google.com/abc-defg-hij?authuser=1','https://meet.google.com/lookup/demo'])assert.equal(autoRoute(url).platform,'meet');
 for(const url of ['https://zoom.us/j/123','https://app.zoom.us/wc/123/join','https://work.zoom.com/w/123'])assert.equal(autoRoute(url).platform,'zoom');
 for(const url of ['https://teams.microsoft.com/l/meetup-join/demo','https://teams.live.com/meet/123','https://teams.cloud.microsoft/v2/#/meet'])assert.deepEqual(autoRoute(url),{platform:'teams',requireCall:false});
 assert.deepEqual(autoRoute('https://teams.microsoft.com/v2/'),{platform:'teams',requireCall:true});
 for(const url of ['https://meet.google.com/','https://meet.google.com/landing','https://zoom.us/profile','https://teams.microsoft.com/chat','http://zoom.us/j/1','https://meet.google.com.example.com/abc-defg-hij','https://teams.live.com.fake.org/meet/1','invalid'])assert.equal(autoRoute(url),null);
});
test('permission denied leaves settings unchanged and a revoked grant does not appear enabled',async()=>{
 let wrote=false;
 const permissions={request:async options=>{assert.deepEqual(options.origins,origins.zoom);return false;},contains:async options=>options.origins===origins.meet};
 assert.equal(await saveWithAccess(permissions,['meet'],['meet','zoom'],()=>{wrote=true;}),null);
 assert.equal(wrote,false);
 assert.deepEqual(await allowedPlatforms(permissions,['meet','teams']),['meet']);
});
test('site choices persist independently and reset releases only selected origins',async()=>{
 let data={};
 const storage={get:async()=>data,set:async patch=>Object.assign(data,patch)};
 const calls=[];
 const permissions={request:async p=>{calls.push(['request',p.origins]);return true;},remove:async p=>{calls.push(['remove',p.origins]);return true;}};
 const initial=await getSettings(storage);
 assert.deepEqual(initial.autoOpen,[]);
 const enabled=await saveWithAccess(permissions,[],['meet','zoom'],()=>saveSettings({autoOpen:['meet','zoom']},storage));
 assert.deepEqual(enabled.autoOpen,['meet','zoom']);
 assert.deepEqual((await saveSettings({opacity:60},storage)).autoOpen,enabled.autoOpen);
 await saveWithAccess(permissions,enabled.autoOpen,['zoom'],()=>saveSettings({autoOpen:['zoom']},storage));
 await saveWithAccess(permissions,['zoom'],[],()=>resetSettings(storage));
 assert.deepEqual((await getSettings(storage)).autoOpen,[]);
 assert.deepEqual(calls,[['request',[...origins.meet,...origins.zoom]],['remove',origins.meet],['remove',origins.zoom]]);
});
test('failed persistence rolls back a new site grant',async()=>{
 let removed;
 const permissions={request:async()=>true,remove:async request=>{removed=request.origins;return true;}};
 await assert.rejects(saveWithAccess(permissions,['meet'],['meet','teams'],async()=>{throw Error('disk full');}),/disk full/);
 assert.deepEqual(removed,origins.teams);
});

test('auto-record requires a new choice for sites enabled in v1.8 and strict booleans',async()=>{
 const data={meetscribe_setting_autoOpen:['meet']};
 const storage={get:async()=>data,set:async patch=>Object.assign(data,patch)};
 assert.equal((await getSettings(storage)).autoRecord,false);
 assert.equal((await saveSettings({autoRecord:'false'},storage)).autoRecord,false);
 assert.equal((await saveSettings({autoRecord:true},storage)).autoRecord,true);
 assert.equal((await saveSettings({opacity:80},storage)).autoRecord,true);
 assert.deepEqual((await resetSettings(storage)).autoOpen,[]);
});
