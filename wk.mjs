import {webkit,devices} from 'playwright';import {execSync} from 'child_process';
const b=await webkit.launch();for(const [port,l,q] of [[8101,'now1',''],[8102,'fix1',''],[8101,'now2',''],[8102,'fix2',''],[8102,'ny1f','&ny=1'],[8102,'ny2f','&ny=2'],[8102,'ny3f','&ny=3'],[8101,'ny2n','&ny=2']]){
const c=await b.newContext({...devices['iPhone 15']});const p=await c.newPage();p.on('pageerror',e=>console.log(l,'ERR',e.message.slice(0,200)));p.on('console',m=>{if(m.type()==='error'&&!/load|fetch/i.test(m.text()))console.log(l,'con',m.text().slice(0,160))});
await p.goto(`http://localhost:${port}/?auto=${l}${q}`);await p.waitForSelector('#mon.on',{timeout:30000}).catch(()=>console.log('no mon.on'));for(const t of [2300,1500,3500]){await p.waitForTimeout(t);await p.screenshot({path:`out/${l}-${t}.jpg`,type:'jpeg',quality:45,scale:'css'}).catch(()=>{})}
const ps=execSync("true");await p.waitForFunction(()=>window.__end,{timeout:90000}).catch(()=>console.log(l,'no end'));await p.waitForTimeout(3000);try{console.log(execSync('node sum.mjs '+l).toString())}catch(e){console.log('nosum',l)}console.log(l,'NY',await p.evaluate(()=>window.__csNYOn||null));await c.close()}
await b.close();
