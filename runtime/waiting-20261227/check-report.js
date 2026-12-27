const root = 'F:/work/research-build/herdr-session-parking/';
const file = '等待中补位-20261227.html';
const out = root + 'runtime/waiting-20261227/';
const url = 'file:///' + root + encodeURIComponent(file);
const results = [];
await web.open(url);
try {
  for (const [w,h] of [[1200,850],[390,844]]) {
    if (decodeURI(await web.url()) !== 'file:///' + root + file) throw Error('different tab');
    await web.cmd('set','viewport',String(w),String(h));
    await web.cmd('wait','600');
    const sizes = await web.eval(`JSON.stringify({width:innerWidth,content:document.documentElement.scrollWidth,top:document.body.innerText.slice(0,125),details:document.querySelectorAll('details').length})`);
    const image = await web.cmd('screenshot',out+'review-'+w+'.png');
    results.push({sizes,image});
  }
} finally {
  if (decodeURI(await web.url()) === 'file:///' + root + file) await web.cmd('tab','close');
}
return results;
