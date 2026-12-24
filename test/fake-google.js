// In-memory fake of the Apps Script / Sheets / Drive / OAuth endpoints. Records every call.
import http from 'node:http';
export function startFake(){
  const st={files:[],calls:[],versions:1,deployments:[],sheet:{},sheets:[],created:[],failNext:null,tokenCalls:0,manifestWeb:true};
  const srv=http.createServer(async(q,r)=>{
    let b='';for await(const c of q)b+=c;
    let body={};try{body=b?JSON.parse(b):{}}catch{body={raw:b}}
    const u=new URL(q.url,'http://x');const p=decodeURIComponent(u.pathname);const m=q.method;
    const send=(o,s=200)=>{r.writeHead(s,{'content-type':'application/json'});r.end(JSON.stringify(o))};
    const err=(s,msg)=>send({error:{code:s,message:msg,status:'X'}},s);
    if(p==='/token'){st.tokenCalls++;return send({access_token:'t'+st.tokenCalls,expires_in:3600,token_type:'Bearer',scope:'https://www.googleapis.com/auth/script.projects'})}
    st.calls.push({m,p,q:Object.fromEntries(u.searchParams),body});
    if(st.failNext){const f=st.failNext;st.failNext=f.times>1?{...f,times:f.times-1}:null;return err(f.status,f.msg||'boom')}
    let x;
    if(m==='POST'&&p==='/v1/projects'){const id='SCRIPT'+(st.created.length+1);st.created.push({id,...body});return send({scriptId:id,title:body.title,parentId:body.parentId})}
    if((x=p.match(/^\/v1\/projects\/([^/]+)\/content$/))){
      if(m==='GET'){ if(x[1]==='NOPE')return err(404,'Requested entity was not found.');
        if(u.searchParams.get('versionNumber'))return send({scriptId:x[1],files:st.vfiles||[]});
        return send({scriptId:x[1],files:st.files})}
      if(!body.files?.some(f=>f.name==='appsscript'))return err(400,'Project contents must include a manifest file named appsscript.');
      const n=body.files.map(f=>f.name);if(new Set(n).size!==n.length)return err(400,'dup');
      for(const f of body.files)if(typeof f.source!=='string')return err(400,'file '+f.name+' has no source');
      st.files=body.files.map(({name,type,source})=>({name,type,source}));return send({scriptId:x[1],files:st.files})}
    if((x=p.match(/^\/v1\/projects\/([^/]+)$/)))return send({scriptId:x[1],title:'T',parentId:'SS1',updateTime:'2026-01-01T00:00:00Z'});
    if((x=p.match(/^\/v1\/projects\/([^/]+)\/versions$/))){if(m==='POST')return send({versionNumber:++st.versions,description:body.description});return send({versions:[{versionNumber:1,description:'a'}]})}
    const ent=()=>{const w=JSON.parse(st.files.find(f=>f.name==='appsscript')?.source||'{}').webapp;return w}
    if((x=p.match(/^\/v1\/projects\/([^/]+)\/deployments$/))){
      if(m==='POST'){const w=ent();const id='DEP'+(st.deployments.length+1);const d={deploymentId:id,deploymentConfig:{scriptId:x[1],...body},updateTime:new Date().toISOString(),entryPoints:w?[{entryPointType:'WEB_APP',webApp:{url:'https://script.google.com/macros/s/'+id+'/exec',entryPointConfig:w}}]:[]};st.deployments.push(d);return send(d)}
      return send({deployments:st.staleList??st.deployments})}
    if((x=p.match(/^\/v1\/projects\/([^/]+)\/deployments\/(.+)$/))){const d=st.deployments.find(d=>d.deploymentId===x[2]);if(!d)return err(404,'no deployment');
      if(m==='PUT'){d.deploymentConfig={...d.deploymentConfig,...body.deploymentConfig};d.updateTime=new Date().toISOString();return send(d)}
      if(m==='DELETE'){st.deployments=st.deployments.filter(y=>y!==d);return send({})}
      return send(d)}
    if(p==='/v1/processes:listScriptProcesses'||p==='/v1/processes')return send({processes:[{functionName:'main',processType:'EDITOR',processStatus:'FAILED',startTime:'2026-01-01T00:00:00Z',duration:'1.5s'}]});
    if((x=p.match(/^\/v1\/scripts\/([^/]+):run$/))){if(body.function==='bad')return send({done:true,error:{code:3,message:'ScriptError',details:[{errorMessage:'ReferenceError: x is not defined',errorType:'ReferenceError',scriptStackTraceElements:[{function:'bad',lineNumber:7}]}]}});return send({done:true,response:{result:{ok:1,args:body.parameters}}})}
    if(m==='POST'&&p==='/v4/spreadsheets')return send({spreadsheetId:'SS1',properties:body.properties,sheets:[],spreadsheetUrl:'u'});
    if((x=p.match(/^\/v4\/spreadsheets\/([^/:]+)\/values\/(.+?)(:append|:clear)?$/))){
      if(m==='GET')return send({values:st.sheet.values||[]});
      return send({updatedCells:(body.values||[]).flat().length,updatedRows:(body.values||[]).length,updatedColumns:1,updates:{updatedCells:1,updatedRows:1}})}
    if((x=p.match(/^\/v4\/spreadsheets\/([^/:]+)(:batchUpdate)?$/))){if(x[2])return send({replies:body.requests.map(q=>q.addSheet?{addSheet:{properties:{sheetId:9,...q.addSheet.properties}}}:{})});
      return send({spreadsheetId:x[1],properties:{title:'S',locale:'ja_JP',timeZone:'Asia/Tokyo'},sheets:[{properties:{sheetId:0,title:'シート1',index:0,gridProperties:{rowCount:10,columnCount:5}}}]})}
    if(p.startsWith('/drive/v3/about'))return send({user:{displayName:'D',emailAddress:'e@x'}});
    err(404,'fake: '+m+' '+p)});
  return new Promise(ok=>srv.listen(0,'127.0.0.1',()=>ok({st,url:`http://127.0.0.1:${srv.address().port}/`,close:()=>{srv.closeAllConnections();srv.close()}})));
}
