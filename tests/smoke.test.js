const Module=require('module'),fs=require('fs'),path=require('path'),http=require('http'),assert=require('assert');
const D=process.argv[2],S=process.argv[3],P=S+'/proj';
const sent=[];const messages=[];const handlers={};const executed=[];
class EventEmitter{constructor(){this.l=[];this.event=(f)=>{this.l.push(f);return{dispose(){}}}}fire(x){this.l.forEach(f=>f(x))}dispose(){}}
class TreeItem{constructor(l,c){this.label=l;this.collapsibleState=c}}
const vscodeStub={EventEmitter,TreeItem,ThemeIcon:class{constructor(i,c){this.id=i;this.color=c}},ThemeColor:class{constructor(i){this.id=i}},
 TreeItemCollapsibleState:{None:0,Collapsed:1,Expanded:2},Uri:{file:(p)=>({fsPath:p}),joinPath:(b,...x)=>({fsPath:path.join(b.fsPath,...x)})},ViewColumn:{Active:-1,Beside:-2},ProgressLocation:{Notification:15},
 window:{showErrorMessage:(m)=>{messages.push('ERR '+m)},showInformationMessage:async(m)=>{messages.push('INFO '+m)},showWarningMessage:async(m)=>{messages.push('WARN '+m);return 'Run'},
  withProgress:async(o,fn)=>fn({report(){}},{onCancellationRequested(){}}),createWebviewPanel:(...a)=>{const p={title:a[1],opts:a[3],posted:[],disposeL:[],revealed:0,
   webview:{html:'',cspSource:'csp',asWebviewUri:(u)=>u.fsPath,postMessage(m){p.posted.push(m)},onDidReceiveMessage(f){p.recv=f}},reveal(){p.revealed++},onDidDispose(f){p.disposeL.push(f)},dispose(){p.disposed=true;p.disposeL.forEach(f=>f())}};vscodeStub.last=p;return p},showTextDocument:async()=>{}},
 commands:{registerCommand:(id,f)=>{handlers[id]=f;return{dispose(){}}},executeCommand:async(...a)=>{executed.push(a)}},
 workspace:{workspaceFolders:[{uri:{fsPath:P}}],getConfiguration:()=>({get:(k)=>({excludeDirs:[],maxDepth:5,timeoutMs:3000})[k]})}};
const orig=Module._load;Module._load=function(r,...a){return r==='vscode'?vscodeStub:orig.call(this,r,...a)};
const {RequestModel}=require(D+'/request-model'),{RequestTree}=require(D+'/request-tree'),{Environments}=require(D+'/environments'),{RequestPanels}=require(D+'/request-panels'),{runFolder}=require(D+'/run-folder'),store=require(D+'/request-store');
const mem=new Map();const context={workspaceState:{get:(k)=>mem.get(k),update:async(k,v)=>{v===undefined?mem.delete(k):mem.set(k,v)}},subscriptions:[],extensionUri:{fsPath:D}};
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
(async()=>{
 const seen=[];const srv=http.createServer((q,res)=>{seen.push(q.method+' '+q.url);if(q.url==='/leak'){const t=String(q.headers.authorization).slice(7);res.writeHead(200,'OK '+t,{'x-echo':t,'content-type':'application/json'});return res.end(JSON.stringify({token:t}))}if(q.url==='/slow'){res.writeHead(200);return res.write('x')}res.writeHead(q.url==='/missing'?404:200,{'content-type':'application/json'});res.end('{"id":1234567890123456789,"url":"'+q.url+'"}')}).listen(0);await new Promise(r=>srv.on('listening',r));
 const base='http://127.0.0.1:'+srv.address().port;const R=P+'/.requests';
 fs.writeFileSync(R+'/env.json',JSON.stringify({base}));fs.writeFileSync(R+'/env.dev.json',JSON.stringify({base}));
 const mk=(f,o)=>fs.writeFileSync(R+'/api/'+f+'.request.json',JSON.stringify(o));
 mk('base/one',{method:'GET',url:'{{base}}/one',headers:[],body:'',description:'agent note'});mk('test-agent-1/two',{method:'GET',url:'{{base}}/missing',headers:[]});mk('test-agent-1/three',{method:'GET',url:'{{nope}}/x',headers:[]});
 const model=new RequestModel(),environments=new Environments(context),panels=new RequestPanels(context,model,environments),tree=new RequestTree(model,environments,context);
 // concurrent rescans are queued
 await Promise.all([model.rescan(),model.rescan(),model.refreshDir(R)]);
 const top=tree.getChildren();assert.strictEqual(top.length,1);
 const lvl1=tree.getChildren(top[0]);console.log('project children:',lvl1.map(x=>x.kind+':'+(x.name||x.request?.label)));
 const api=lvl1[0];const folders=tree.getChildren(api);console.log('api children:',folders.map(x=>x.name));
 const t2=tree.getTreeItem(folders[0]);assert.strictEqual(t2.contextValue,'apiClientFolder');
 // dedupe: same workspace folder twice
 vscodeStub.workspace.workspaceFolders=[{uri:{fsPath:P}},{uri:{fsPath:P+'/.requests/api'}}];await model.rescan();assert.strictEqual(model.projects.length,1);vscodeStub.workspace.workspaceFolders=[{uri:{fsPath:P}}];await model.rescan();
 // panel lifecycle
 const file=R+'/api/base/one.request.json';panels.open(file);const panel=vscodeStub.last;assert(panel.opts.enableFindWidget&&panel.opts.localResourceRoots.length===1);
 await panel.recv({type:'ready'});assert.strictEqual(panel.posted[0].type,'load');assert.strictEqual(panel.posted[0].breadcrumb,'api › base');assert(panel.posted.some(m=>m.type==='environment'&&m.names.includes('dev')));
 // edit is written by host (debounced) and keeps unknown field
 const req=panel.posted[0].request;req.url='{{base}}/edited';await panel.recv({type:'edit',request:req});assert(!fs.readFileSync(file,'utf8').includes('edited'));await sleep(800);
 const onDisk=JSON.parse(fs.readFileSync(file,'utf8'));assert.strictEqual(onDisk.url,'{{base}}/edited');assert.strictEqual(onDisk.description,'agent note');console.log('autosave in host ok');
 // own write is not reloaded, external write is
 panels.onFileChanged(file);assert(!panel.posted.some(m=>m.type==='reload'));
 fs.writeFileSync(file,JSON.stringify({...onDisk,url:'{{base}}/by-agent'}));panels.onFileChanged(file);const rl=panel.posted.find(m=>m.type==='reload');assert(rl&&rl.request.url==='{{base}}/by-agent');console.log('external change reloads card ok');
 // preview: URL, segments with variable state, no missing
 await panel.recv({type:'preview',request:rl.request});const pv=panel.posted.at(-1);assert.strictEqual(pv.url,base+'/by-agent');
 assert.deepStrictEqual(pv.segments.map(s=>s.state??'text'),['public','text']);assert.strictEqual(pv.segments[0].source,'env.json');assert.deepStrictEqual(pv.missing,[]);console.log('preview segments ok');
 // environment
 await panel.recv({type:'setEnvironment',name:'dev'});assert.strictEqual(environments.active(R),'dev');assert.strictEqual(panel.posted.at(-1).type,'environment');
 // send + save
 await panel.recv({type:'send',request:rl.request});const resp=panel.posted.at(-1);assert.strictEqual(resp.type,'response');assert(resp.response.pretty.includes('1234567890123456789'));
 await panel.recv({type:'saveResponse'});const saved=store.listResponseFiles(file);assert.strictEqual(saved.length,1);const sj=JSON.parse(fs.readFileSync(saved[0],'utf8'));assert.strictEqual(sj.environment,'dev');assert.strictEqual(sj.request.resolvedUrl,base+'/by-agent');assert.strictEqual(sj.request.url,'{{base}}/by-agent');console.log('send+save ok, saved env/resolvedUrl:',sj.environment,sj.request.resolvedUrl.slice(-9));
 // save is of the send, not of later edits/env
 await panel.recv({type:'setEnvironment',name:''});await panel.recv({type:'saveResponse'});const sj2=JSON.parse(fs.readFileSync(store.listResponseFiles(file)[0],'utf8'));assert.strictEqual(sj2.environment,'dev');
 // failed send is savable
 const bad=R+'/api/test-agent-1/three.request.json';panels.open(bad);const p3=vscodeStub.last;await p3.recv({type:'ready'});await p3.recv({type:'send',request:p3.posted[0].request});assert.strictEqual(p3.posted.at(-1).type,'failed');await p3.recv({type:'saveResponse'});
 const ej=JSON.parse(fs.readFileSync(store.listResponseFiles(bad)[0],'utf8'));assert.strictEqual(ej.status,null);assert(/Undefined variables/.test(ej.error));
 // undefined variables: structured failed message, listed once, with hints; preview reports them before sending
 const fm=p3.posted.find(m=>m.type==='failed');assert.strictEqual(fm.kind,'missing');assert.deepStrictEqual(fm.missing,[{name:'nope',valid:true,secret:false,environments:[]}]);assert.deepStrictEqual(fm.problems,[]);assert(!fm.message.includes('{{nope}}'),fm.message);
 await p3.recv({type:'preview',request:p3.posted[0].request});const pv3=p3.posted.at(-1);assert.strictEqual(pv3.missing.length,1);assert.strictEqual(pv3.segments[0].state,'missing');
 // defined only in an environment: the hint names it
 fs.writeFileSync(R+'/env.dev.json',JSON.stringify({base,nope:'x'}));await p3.recv({type:'send',request:p3.posted[0].request});assert.deepStrictEqual(p3.posted.at(-1).missing[0].environments,[{name:'dev',secret:false,production:false}]);fs.writeFileSync(R+'/env.dev.json',JSON.stringify({base}));
 console.log('missing variables card data ok');
 // card actions run the tree commands for this .requests folder; unknown actions are ignored
 await p3.recv({type:'action',action:'openEnvFile'});await p3.recv({type:'action',action:'selectEnvironment'});await p3.recv({type:'action',action:'apiClient.deleteRequest'});
 assert.deepStrictEqual(executed.map(a=>a[0]),['apiClient.openEnvFile','apiClient.selectEnvironment']);assert.deepStrictEqual(executed[0][1],{project:{requestsDir:R},environment:null});
 // openEnvFile creates a missing public env file, never overwrites an existing one
 require(D+'/commands').registerCommands({context,model,environments,panels});
 await handlers['apiClient.openEnvFile']({project:{requestsDir:R},environment:'qa'});assert.strictEqual(fs.readFileSync(R+'/env.qa.json','utf8'),'{\n  \n}\n');fs.unlinkSync(R+'/env.qa.json');
 await handlers['apiClient.openEnvFile']({project:{requestsDir:R},environment:'dev'});assert.strictEqual(JSON.parse(fs.readFileSync(R+'/env.dev.json','utf8')).base,base);
 await handlers['apiClient.openEnvFile']({project:{requestsDir:R},environment:'../x'});assert(fs.existsSync(R+'/env.json'));console.log('card actions ok');
 // closing tab during a slow send must not throw
 const slow=R+'/api/base/slow.request.json';fs.writeFileSync(slow,JSON.stringify({method:'GET',url:base+'/slow',headers:[]}));panels.open(slow);const p4=vscodeStub.last;await p4.recv({type:'ready'});
 const pending=p4.recv({type:'send',request:p4.posted[0].request});await sleep(100);p4.dispose();await pending;assert(!messages.some(m=>m.startsWith('ERR')),messages.join('|'));console.log('close during send ok');
 // cancel
 panels.open(slow);const p5=vscodeStub.last;await p5.recv({type:'ready'});const pend2=p5.recv({type:'send',request:p5.posted[0].request});await sleep(100);await p5.recv({type:'cancel'});await pend2;assert.strictEqual(p5.posted.at(-1).type,'cancelled');
 // tree shows saved responses
 await model.refreshDir(R);const reqNode=tree.getChildren(tree.getChildren(tree.getChildren()[0])[0]).find(x=>x.kind==='folder'&&x.name==='base');const one=tree.getChildren(reqNode).find(x=>x.request.label==='one');assert.strictEqual(tree.getTreeItem(one).collapsibleState,1);
 const leaf=tree.getChildren(one)[0];const li=tree.getTreeItem(leaf);console.log('response leaf:',li.label,li.description);
 // run folder (test-agent-1: two ok? one 404 + one undefined variable)
 const folder=tree.getChildren(tree.getChildren(tree.getChildren()[0])[0]).find(x=>x.name==='test-agent-1');
 await runFolder(folder,{model,environments});console.log(messages.filter(m=>m.startsWith('INFO')).slice(-1)[0]);
 const twoSaved=store.listResponseFiles(R+'/api/test-agent-1/two.request.json'),threeSaved=store.listResponseFiles(bad);assert.strictEqual(twoSaved.length,1);assert(threeSaved.length>=2);
 assert.strictEqual(path.basename(twoSaved[0]).slice(0,19),path.basename(threeSaved[0]).slice(0,19));
 console.log('gitignore:',fs.readFileSync(R+'/.gitignore','utf8').trim().split('\n').join(' '));
 // the webview gets responses and errors with secret values masked (the secrets file is served from memory)
 const safeFs=require(D+'/safe-fs'),SECRET_FILE=require(D+'/variables').SECRET_FILE,origRead=safeFs.readTextFileIfExists;
 safeFs.readTextFileIfExists=(root,f)=>path.basename(f)===SECRET_FILE?'token=SMOKE-TOKEN-9876\nallowedHosts=127.0.0.1\n':origRead(root,f);
 const leakFile=R+'/api/base/leak.request.json';fs.writeFileSync(leakFile,JSON.stringify({method:'GET',url:'{{base}}/leak',headers:[{name:'Authorization',value:'Bearer {{token}}'}]}));
 panels.open(leakFile);const p6=vscodeStub.last;await p6.recv({type:'ready'});await p6.recv({type:'send',request:p6.posted[0].request});
 const leak=p6.posted.at(-1);assert.strictEqual(leak.type,'response');assert(!JSON.stringify(leak).includes('SMOKE-TOKEN-9876'),JSON.stringify(leak));
 assert.strictEqual(leak.response.statusText,'OK {{token}}');assert(leak.response.rawHeaders.includes('{{token}}')&&leak.response.body.includes('{{token}}')&&leak.response.pretty.includes('{{token}}'));
 panels.reportSendFailure(leakFile,p6,new Error('connect failed for smoke-token-9876'),panels.lastOutcomes.get(leakFile).snapshot);assert.strictEqual(p6.posted.at(-1).message,'connect failed for {{token}}');
 safeFs.readTextFileIfExists=origRead;console.log('webview masking ok');
 // Run all sends what was confirmed: a file changed to DELETE after the confirmation still goes out as the confirmed GET
 fs.mkdirSync(R+'/api/run-check');const mkRun=(n,o)=>fs.writeFileSync(R+'/api/run-check/'+n+'.request.json',JSON.stringify(o));
 mkRun('a',{method:'POST',url:'{{base}}/run-a',headers:[]});mkRun('b',{method:'GET',url:'{{base}}/run-b',headers:[]});mkRun('c',{method:'GET',url:'{{base}}/run-c',headers:[{name:'X-HTTP-Method-Override',value:'DELETE'}]});
 await model.refreshDir(R);const runCheck=tree.getChildren(tree.getChildren(tree.getChildren()[0])[0]).find(x=>x.name==='run-check');
 const origWarn=vscodeStub.window.showWarningMessage;let confirmDetail;
 vscodeStub.window.showWarningMessage=async(m,o)=>{confirmDetail=o.detail;mkRun('b',{method:'DELETE',url:'{{base}}/run-b',headers:[]});return 'Run'};
 seen.length=0;await runFolder(runCheck,{model,environments});vscodeStub.window.showWarningMessage=origWarn;
 assert.strictEqual(confirmDetail,'Not read-only: POST ×1, GET with method override ×1.');assert.deepStrictEqual(seen,['POST /run-a','GET /run-b','GET /run-c']);
 assert.strictEqual(JSON.parse(fs.readFileSync(store.listResponseFiles(R+'/api/run-check/b.request.json')[0],'utf8')).request.method,'GET');console.log('run all sends what was confirmed ok');
 srv.close();console.log('SMOKE OK');process.exit(0);
})().catch(e=>{console.error('FAIL',e);process.exit(1)});
