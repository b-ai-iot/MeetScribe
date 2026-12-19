// Compare the working tree to a local revision without opening a real meeting.
// Run: node tools/bench-captions.cjs [baseline-commit]
const {chromium} = require('playwright');
const {execFileSync} = require('node:child_process');
const path = require('node:path');
const assert = require('node:assert/strict');

async function main() {
  const baseline = process.argv[2] || 'HEAD';
  const previous = execFileSync('git', ['show', '--end-of-options', baseline + ':extension/captions.js'],
    {cwd:path.resolve(__dirname,'..'),encoding:'utf8'});
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage();
    await page.setContent('<main id="meeting"></main><div id="cap" aria-label="Captions" aria-live="polite" class="nM9E9c">One line</div>');
    await page.evaluate(()=>{
      document.querySelector('main').innerHTML =
        '<div class="tile"><div><span>Guest</span></div><button aria-label="Audio"><i>icon</i></button></div>'.repeat(2000);
      void document.body.offsetHeight;
    });
    await page.addScriptTag({content:previous});
    await page.evaluate(()=>{window.previousDetector = window.__meetScribeCaptions;});
    await page.addScriptTag({path:path.resolve(__dirname,'../extension/captions.js')});
    const result = await page.evaluate(()=>{
      const detectors = [window.previousDetector, window.__meetScribeCaptions];
      const times = [[],[]];
      for(let j=0;j<31;j++){
        for(const k of j%2 ? [1,0] : [0,1]){
          const start = performance.now();
          const match = detectors[k].findCaptionContainer(document);
          const elapsed = performance.now()-start;
          if(match.container?.id!=='cap') throw Error('Wrong caption container');
          if(j>=4) times[k].push(elapsed);
        }
      }
      return {nodes:document.querySelectorAll('*').length, median:times.map(row=>row.sort((a,b)=>a-b)[13])};
    });
    assert.ok(result.median.every(Number.isFinite));
    console.log(result.nodes,'nodes, median ms:',baseline,result.median[0].toFixed(2),'working tree',result.median[1].toFixed(2));
  } finally {
    await browser.close();
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
