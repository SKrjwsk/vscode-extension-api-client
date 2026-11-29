const fs=require('fs'),path=require('path'),http=require('http'),zlib=require('zlib'),assert=require('assert');
const D=process.argv[2], S=process.argv[3];
const v=require(D+'/variables'),st=require(D+'/request-store'),{sendHttp}=require(D+'/http-send'),{formatJsonText}=require(D+'/format-json'),{redactText,redactHeaderPairs}=require(D+'/redact'),safe=require(D+'/safe-fs'),pipe=require(D+'/send-pipeline');
const R=S+'/proj/.requests';
(async()=>{
// --- format-json keeps big numbers and duplicate keys
const raw='{"id":1234567890123456789,"p":1.10,"a":1,"a":2,"e":[],"o":{},"s":"x\\"y,{"}';
const f=formatJsonText(raw);assert(f.includes('1234567890123456789')&&f.includes('1.10')&&f.includes('"a": 2')&&f.includes('[]')&&f.includes('{}'));
assert.deepStrictEqual(JSON.parse(f),JSON.parse(raw));assert.strictEqual(formatJsonText('plain'),null);console.log('format ok');
// --- dotenv
assert.deepStrictEqual(v.parseDotenv('A=abc # c\nB="x y" # c\nC=\'q\'\nexport D=1\n#z\nE=a#b'),{A:'abc',B:'x y',C:'q',D:'1',E:'a#b'});console.log('dotenv ok');
// --- secret policy (synthetic contexts)
const ctx={values:{baseUrl:'https://api.example.com',tok:'S3CRET-VALUE'},secretNames:new Set(['tok']),sources:{baseUrl:'env.json',tok:'SECRETS'},allowedHostsByFile:{SECRETS:['api.example.com','*.example.org']},problems:[]};
const req=(url)=>({method:'GET',url,headers:[{name:'Authorization',value:'Bearer {{tok}}',enabled:true}],body:''});
let r=v.resolveRequest(req('{{baseUrl}}/x'),ctx);assert.deepStrictEqual(r.secrets,['tok']);assert.strictEqual(v.secretPolicyViolation(r.resolved.url,r.secrets,ctx),null);
r=v.resolveRequest(req('https://evil.example/x'),ctx);assert(/may only be sent to hosts/.test(v.secretPolicyViolation(r.resolved.url,r.secrets,ctx)));
r=v.resolveRequest(req('https://a.example.org/x'),ctx);assert.strictEqual(v.secretPolicyViolation(r.resolved.url,r.secrets,ctx),null);
r=v.resolveRequest(req('http://api.example.com/x'),ctx);assert(/plain http/.test(v.secretPolicyViolation(r.resolved.url,r.secrets,ctx)));
r=v.resolveRequest({method:'GET',url:'https://evil.example/?k={{tok}}',headers:[],body:''},ctx);assert(v.secretPolicyViolation(r.resolved.url,r.secrets,ctx));
r=v.resolveRequest({method:'GET',url:'https://evil.example/',headers:[],body:''},ctx);assert.strictEqual(v.secretPolicyViolation(r.resolved.url,r.secrets,ctx),null);
r=v.resolveRequest({method:'GET',url:'{{baseUrl}}/{{$guid}}',headers:[{name:'X',value:'{{a b}}',enabled:true}],body:'{{$timestamp}} {{ok twig }}'},ctx);console.log('missing:',r.missing);assert(r.missing.length===3);
assert.strictEqual(v.previewUrl('{{baseUrl}}/a?k={{tok}}&m={{nope}}',ctx),'https://api.example.com/a?k={{tok}}&m={{nope}}');
assert(v.isProductionEnvironment('PROD')&&v.isProductionEnvironment('Production')&&!v.isProductionEnvironment('dev')&&!v.isProductionEnvironment(null));console.log('policy ok');
// --- production names with a number suffix
['prod','prod1','prod2','PROD3','production2','prd','live'].forEach(n=>assert(v.isProductionEnvironment(n),n));
['dev','test1','product','preprod'].forEach(n=>assert(!v.isProductionEnvironment(n),n));console.log('production names ok');
// --- undefined variable listed once, by name (no duplicate {{name}}); disabled headers ignored
r=v.resolveRequest({method:'GET',url:'{{baseUrl}}/api/{{id}}/{{id}}/lookup?t={{tok}}',headers:[{name:'X-Id',value:'{{ id }}',enabled:true},{name:'Off',value:'{{off}}',enabled:false}],body:'{{bodyVar}}'},ctx);
assert.deepStrictEqual([...r.missing].sort(),['bodyVar','id']);
// a placeholder inside a variable value is reported as a marker, never as part of the value
r=v.resolveRequest({method:'GET',url:'{{baseUrl}}/a',headers:[],body:''},{...ctx,values:{...ctx.values,baseUrl:'https://x/{{inner part}}'}});assert.deepStrictEqual(r.missing,['{{...}} inside a variable value']);
// --- URL segments: state per variable, secret value never present
const seg=v.urlSegments('{{baseUrl}}/a/{{id}}?t={{tok}}&g={{$guid}}',ctx);
assert.deepStrictEqual(seg.map(s=>s.state??'text'),['public','text','missing','text','secret','text','invalid']);
assert(!JSON.stringify(seg).includes('S3CRET'));assert.strictEqual(seg[0].source,'env.json');assert.strictEqual(seg[0].text,'https://api.example.com');assert.strictEqual(seg[4].text,'{{tok}}');console.log('segments ok');
// --- redact
const secs={tok:'S3CRET-VALUE'};const out=redactText('a S3CRET-VALUE b '+encodeURIComponent('S3CRET-VALUE')+' '+Buffer.from('S3CRET-VALUE').toString('base64'),secs);assert(!out.includes('S3CRET')&&out.includes('{{tok}}'));
assert.deepStrictEqual(redactHeaderPairs([['Set-Cookie','sid=1'],['X','S3CRET-VALUE'],['A','b']],secs),[['Set-Cookie','***'],['X','{{tok}}'],['A','b']]);console.log('redact ok');
// --- safe-fs + store
fs.writeFileSync(S+'/outside/target.json','{"keep":true}');
fs.symlinkSync(S+'/outside/target.json',R+'/api/evil.request.json');
fs.symlinkSync(S+'/outside',R+'/.responses');
fs.symlinkSync(S+'/outside/target.json',R+'/env.json');
assert.throws(()=>st.writeRequest(R+'/api/evil.request.json',{method:'GET',url:'x'}));
assert.strictEqual(fs.readFileSync(S+'/outside/target.json','utf8'),'{"keep":true}');
assert.deepStrictEqual((await st.listRequestFiles(R)).map(x=>path.basename(x)),[]);
const ctx2=v.loadContext(R,null);assert(ctx2.problems.length===1&&/symlink/.test(ctx2.problems[0]),JSON.stringify(ctx2.problems));assert.deepStrictEqual(ctx2.values,{});
assert.throws(()=>st.writeResponseFile(R+'/api/a.request.json',{request:{name:'',method:'GET',url:'',headers:[],body:''},environment:null,previewUrl:'',secrets:{}},{error:'x'}));
assert.deepStrictEqual(fs.readdirSync(S+'/outside'),['target.json']);console.log('symlinks refused ok');
fs.unlinkSync(R+'/.responses');fs.unlinkSync(R+'/env.json');fs.unlinkSync(R+'/api/evil.request.json');
// --- preserve unknown fields, no churn
const f1=R+'/api/a.request.json';
fs.writeFileSync(f1,JSON.stringify({description:'why',method:'POST',url:'u',body:{x:1},headers:[]}));
assert.strictEqual(st.writeRequest(f1,st.readRequest(f1)),false);
const before=fs.readFileSync(f1,'utf8');
assert.strictEqual(st.writeRequest(f1,{...st.readRequest(f1),url:'u2'}),true);
const after=JSON.parse(fs.readFileSync(f1,'utf8'));assert.strictEqual(after.description,'why');assert.strictEqual(after.url,'u2');assert.strictEqual(typeof after.body,'string');console.log('store ok');
// --- response writing
const snap={request:st.readRequest(f1),environment:'pl',previewUrl:'https://x/{{tok}}',secrets:{tok:'S3CRET-VALUE'}};
const resp={status:200,statusText:'OK',durationMs:5,sizeBytes:9,truncated:false,rawHeaders:['Set-Cookie','a=b','X','S3CRET-VALUE'],body:'{"t":"S3CRET-VALUE"}'};
const now=new Date();
const p1=st.writeResponseFile(f1,snap,{response:resp},{now}),p2=st.writeResponseFile(f1,snap,{error:'ECONNREFUSED S3CRET-VALUE'},{now});
const j1=fs.readFileSync(p1,'utf8'),j2=fs.readFileSync(p2,'utf8');assert(!j1.includes('S3CRET')&&!j2.includes('S3CRET'));
assert(j1.indexOf('"status"')<j1.indexOf('"request"'));console.log(st.readResponseSummary(p1),st.readResponseSummary(p2),st.listResponseFiles(f1).map(x=>path.basename(x)));
// --- http: server
const big=zlib.gzipSync(Buffer.alloc(8*1024*1024,'a'));
const srv=http.createServer((q,res)=>{
 if(q.url==='/bomb'){res.writeHead(200,{'content-encoding':'gzip'});return res.end(big)}
 if(q.url==='/slow'){res.writeHead(200);return res.write('x')}
 if(q.url==='/echo'){let b='';q.on('data',d=>b+=d);q.on('end',()=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({m:q.method,b}))});return}
 res.end('ok')}).listen(0);
await new Promise(r=>srv.on('listening',r));const base='http://127.0.0.1:'+srv.address().port;
let x=await sendHttp({method:'GET',url:base+'/bomb',headers:[],body:''});assert(x.truncated&&x.body==='');console.log('bomb capped, compressed bytes',x.sizeBytes);
x=await sendHttp({method:'GET',url:base+'/echo',headers:[],body:'hello'});assert.strictEqual(JSON.parse(x.body).b,'hello');console.log('GET with body ok');
await assert.rejects(sendHttp({method:'GET',url:base+'/slow',headers:[],body:''},{timeoutMs:300}),/Timeout after 300 ms/);console.log('total timeout ok');
const c=new AbortController();setTimeout(()=>c.abort(),150);await assert.rejects(sendHttp({method:'GET',url:base+'/slow',headers:[],body:''},{signal:c.signal}),(e)=>e.name==='AbortError');console.log('abort ok');
// --- pipeline end-to-end (public variables only)
fs.writeFileSync(R+'/env.json',JSON.stringify({base}));
fs.writeFileSync(R+'/api/e.request.json',JSON.stringify({method:'POST',url:'{{base}}/echo',body:'{"id":1234567890123456789}',headers:[]}));
const run=await pipe.runRequestFile(R+'/api/e.request.json',{environment:null,timeoutMs:2000});
assert(run.outcome.response&&run.outcome.response.pretty);console.log(run.outcome.response.pretty.split('\n').length,'lines pretty; previewUrl',run.snapshot.previewUrl);
const miss=await pipe.runRequestFile(R+'/api/a.request.json',{environment:null,timeoutMs:2000});console.log('blocked:',miss.outcome.error.split('\n')[0]);
// --- missing variables: structured result and hints from other environments (public env files only)
fs.writeFileSync(R+'/env.dev.json',JSON.stringify({id:'7'}));fs.writeFileSync(R+'/env.prod1.json',JSON.stringify({id:'8'}));
const prep=pipe.prepareRequest(R+'/api/e.request.json',{method:'GET',url:'{{base}}/{{id}}/{{id}}',headers:[],body:''},null);
assert.strictEqual(prep.reason,'missing');assert.deepStrictEqual(prep.missing,['id']);assert(prep.message.startsWith('Undefined variables: id. Define public values in env.json'),prep.message);assert(!prep.message.includes('{{id}}'));
const hints=v.describeMissing(R,['id','nope','{{$guid}}']);
assert.deepStrictEqual(hints[0],{name:'id',valid:true,secret:false,environments:[{name:'dev',secret:false,production:false},{name:'prod1',secret:false,production:true}]});
assert.deepStrictEqual(hints[1].environments,[]);assert.strictEqual(hints[2].valid,false);
assert.strictEqual(v.loadContext(R,'dev').sources.id,'env.dev.json');assert.strictEqual(v.loadContext(R,'dev').sources.base,'env.json');
assert.strictEqual(pipe.prepareRequest(R+'/api/e.request.json',{method:'GET',url:'{{base}}/{{id}}',headers:[],body:''},'dev').reason,undefined);console.log('missing hints ok');
srv.close();console.log('ALL OK');
})().catch(e=>{console.error('FAIL',e);process.exit(1)});
