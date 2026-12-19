// Synthetic 320x180 crops, matching the offscreen sampler. No meeting data.
import {pathToFileURL} from 'node:url';
import {performance} from 'node:perf_hooks';
const {decide} = await import(process.argv[2] ? pathToFileURL(process.argv[2]) : '../extension/visual.mjs');
function slide(seed) {
  const data = new Uint8ClampedArray(320 * 180 * 4).fill(255);
  for (let y = 20; y < 160; y++) {
    for (let x = 20; x < 300; x++) {
      if ((x + seed * 11) % 37 < 11 && (y + seed * 5) % 29 < 10) {
        const i = (y * 320 + x) * 4;
        data[i] = seed;
        data[i+1] = (seed * 5) % 200;
        data[i+2] = 60;
      }
    }
  }
  return {key:'screen',width:320,height:180,data};
}
const history = Array.from({length:120}, (_,i) => ({id:String(i),time:i*125000,frame:slide(i)}));
const now = 120 * 125000;
for (const [name, seed, count] of [['unchanged',119,120],['new',130,30],['new',130,120],['return',0,120]]) {
  const saved = history.slice(0,count);
  const next = slide(seed);
  const samples = [];
  let result;
  for (let i = 0; i < 9; i++) {
    const frame = {...next,data:next.data.slice()};
    const start = performance.now();
    result = decide(frame,{now,saved});
    if (i >= 2) samples.push(performance.now() - start);
  }
  samples.sort((a,b)=>a-b);
  console.log(name, count, result.status, result.reference ?? '-', 'median', samples[3].toFixed(2), 'ms');
}
