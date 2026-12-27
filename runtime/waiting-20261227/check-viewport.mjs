import {writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
const proxy='http://127.0.0.1:9222';
const url=pathToFileURL(resolve('等待中补位-20261227.html')).href;
const tab=await (await fetch(proxy+'/json/new?about:blank',{method:'PUT'})).json();
if(!tab.id||tab.url!=='about:blank') throw Error('new target only');
const ws = new WebSocket('ws://127.0.0.1:9222/devtools/page/'+tab.id);
const pending=new Map();
let seq=0;
const send=(method,params={})=>new Promise((res,rej)=>{
  const id=++seq;
  const t=setTimeout(()=>rej(Error(method)),35000);
  pending.set(id,m=>{clearTimeout(t); if(m.error) rej(Error(m.error.message)); else res(m.result)});
  ws.send(JSON.stringify({id,method,params}));
});
ws.onmessage=({data})=>{const m=JSON.parse(data);if(m.id){pending.get(m.id)?.(m);pending.delete(m.id)}};
try {
  await new Promise((ok,fail)=>{ws.onopen=ok;ws.onerror=fail});
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument',{source:`document.addEventListener('play',e=>{ e.target.muted=true },true)`});
  await send('Page.navigate',{url});
  for (const [width,height,scheme] of [[1200,850,'light'],[390,844,'dark']]){
    await send('Emulation.setEmulatedMedia',{media:'screen',features:[{name:'prefers-color-scheme',value:scheme}]});
    await send('Emulation.setDeviceMetricsOverride',{width,height,mobile:width<500,deviceScaleFactor:1});
    await delay(800);
    const r=await send('Runtime.evaluate',{expression:'({url:location.href,w:innerWidth,scrollWidth:document.documentElement.scrollWidth,details:document.querySelectorAll("details").length, text:document.body.innerText.slice(0,95)})',returnByValue:true});
    console.log(r.result.value);
    if(decodeURI(r.result.value.url)!==decodeURI(url)) throw Error('unexpected report tab');
    if(process.argv[2]==='screen-print'){
      const {data}=await send('Page.printToPDF',{pageRanges:'1',paperWidth:width/96,paperHeight:height/96,printBackground:true,marginTop:0,marginRight:0,marginBottom:0,marginLeft:0});
      writeFileSync(resolve(import.meta.dirname,'review-'+width+'.pdf'),Buffer.from(data,'base64'));
    }else{
      const {data}=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,optimizeForSpeed:true,clip:{x:0,y:0,width,height,scale:1}});
      writeFileSync(resolve(import.meta.dirname,'review-'+width+'.png'),Buffer.from(data,'base64'));
    }
  }
} finally {
  ws.close();
  await fetch(proxy+'/json/close/'+tab.id);
}
