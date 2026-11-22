import{g as en}from"./chunks/chunk-DLCDBA6H.js";import{a as cn}from"./chunks/chunk-ULAOOEN6.js";import{c as ln,d as T}from"./chunks/chunk-LNDJYE3U.js";import{f as Z,g as nn,h as tn,n as J,p as K,q as Q,r as H,
s as W,t as V}from"./chunks/chunk-EVPKT6ML.js";import"./chunks/chunk-UEOLZHUC.js";import{V as Y,W as O,X as C,Y as P,f as w,l as X,p as U,r as j}from"./chunks/chunk-U2IEMN7Q.js";import{a as o,b as $,e as rn,
f as F,g as sn,h as A,i as on}from"./chunks/chunk-R672HJ65.js";import an from"node:crypto";import p from"node:fs";import R from"node:path";function jn(e){return e.replace(/\|/g,"\\|").replace(/\n/g," ")}o(jn,"esc");function S(e){return`| ${e.map(r=>jn(r)).join(" | ")} |`}o(S,"tableRow");function y(e,r){return p.existsSync(R.join(e,r))}o(
y,"exists");function x(e,r){return`# ${e}

> run_id\uFF1A${r}\uFF1B\u672C\u6587\u4EF6\u7531 dw_docs \u6309\u5951\u7EA6/\u6CE8\u518C\u8868/\u62A5\u544A\u6E32\u67D3\uFF0C\u7981\u6B62\u624B\u5199\u3002
`}o(x,"docHeader");function yn(e){let{contract:r,metrics:t,reqSpec:n,root:s}=e,c=en(s,e.runId),_=[],I=new Set,E=t?.metrics.map(f=>f.metric_code)??(r.metrics??[]).map(f=>f.metric_code);for(let f of n?.
requirements??[]){let b=[];for(let l of f.metrics){let m=l.fqn?.split(".").slice(0,3).join("."),i=E.filter(g=>{let u=(r.metrics??[]).find(q=>q.metric_code===g);return u?u.output_table===m:!1});i.length>
0&&b.push(...i)}let a=b.length>0?[...new Set(b)]:[""];for(let l of a){let m=(r.metrics??[]).find(d=>d.metric_code===l),i=m?r.tables.find(d=>d.fqn===m.output_table):null,g=i?K(i):"",u=i?V(i).map(d=>W(i,
d)):[],q=i?Q(i):"",k=i?H(J(i)):"",v=e.testReport?"OK":"",h=c?Math.max(0,...Object.values(c.attempts).filter(d=>d.path===g||d.path===u[0]).map(d=>d.count)):0;_.push(S([f.id,l||"\u7F3A\u5931",i?.fqn??"\u7F3A\
\u5931",g&&y(s,g)?g:"\u7F3A\u5931",u.length>0&&u.every(d=>y(s,d))?u.join("<br>"):"\u7F3A\u5931",k&&y(s,k)?"OK":"\u7F3A\u5931",q&&y(s,q)?"OK":"\u7F3A\u5931",v,String(h)])),I.add(l)}}for(let f of E){if(I.
has(f))continue;let b=(r.metrics??[]).find(i=>i.metric_code===f),a=b?r.tables.find(i=>i.fqn===b.output_table):null,l=a?K(a):"",m=a?V(a).map(i=>W(a,i)):[];_.push(S(["\u672A\u6620\u5C04",f,a?.fqn??"\u7F3A\u5931",
l&&y(s,l)?l:"\u7F3A\u5931",m.length>0&&m.every(i=>y(s,i))?m.join("<br>"):"\u7F3A\u5931",a&&y(s,H(J(a)))?"OK":"\u7F3A\u5931",a&&y(s,Q(a))?"OK":"\u7F3A\u5931",e.testReport?"OK":"","0"]))}return _}o(yn,"\
metricRows");function En(e){return[x("\u9700\u6C42\u8FFD\u6EAF\u77E9\u9635",e.runId),"| \u9700\u6C42ID | \u6307\u6807\u7F16\u7801 | \u4EA7\u51FA\u8868(FQN) | \u4EE3\u7801\u6587\u4EF6 | DDL \u6587\u4EF6 | \u8C03\u5EA6 | DQC | \u8BD5\u8DD1 | attempt |",
"| --- | --- | --- | --- | --- | --- | --- | --- | --- |",...yn(e),"","\u4EFB\u4E00\u683C\u4E3A\u7A7A -> G7 \u4E0D\u901A\u8FC7\uFF08\u8BBE\u8BA1\u6587\u6863 5.4\uFF09\u3002",""].join(`
`)}o(En,"doc00");function $n(e){let{contract:r}=e,t=[x("\u6570\u4ED3\u8BBE\u8BA1\u8BF4\u660E\u4E66",e.runId),"## \u8868\u6E05\u5355",""];t.push("| \u8868 FQN | \u4E2D\u6587\u540D | \u5206\u5C42 | \u57DF | \u7C92\u5EA6 | \u4E3B\u5F15\u64CE | \u526F\u672C | \u6765\u6E90 | \u4EA7\u51FA\u4EFB\u52A1 |"),
t.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");for(let n of r.tables)t.push(S([n.fqn,n.cn_name??"",n.layer,n.domain,n.grain.join(","),n.physical_engine,n.replicas.join(","),n.sources.
join(",")||(n.external?"\u5916\u90E8\u540C\u6B65":""),n.produced_by??(n.external?n.sync_task??"":"")]));t.push("","## \u52A0\u5DE5\u94FE\u8DEF","");for(let n of r.tables)t.push(`- ${n.fqn} <- ${n.sources.
join(", ")||"\u65E0"}`);return t.push("","## \u5206\u5C42\u8BF4\u660E",""),t.push("- ODS\uFF1A\u6E90\u7CFB\u7EDF\u955C\u50CF\uFF08external=true\uFF09\uFF0C\u4E0D\u505A\u6E05\u6D17\u8F6C\u6362\u3002"),
t.push("- DWD\uFF1A\u4E1A\u52A1\u8FC7\u7A0B\u660E\u7EC6\u5BBD\u8868\uFF1BDWS\uFF1A\u6309 grain \u8F7B\u5EA6\u6C47\u603B\uFF1BADS\uFF1A\u5E94\u7528\u7ED3\u679C\u8868\uFF08Doris\uFF09\u3002"),t.push("- \
DIM\uFF1A\u4E00\u81F4\u6027\u7EF4\u5EA6\uFF1B\u62C9\u94FE\u8868\u5FC5\u987B\u542B start_dt/end_dt\u3002"),`${t.join(`
`)}
`}o($n,"doc01");function qn(e){let r=[x("\u6307\u6807\u5B57\u5178",e.runId),"| \u6307\u6807\u540D\u79F0(\u7F16\u7801) | \u57DF | \u53E3\u5F84 | \u516C\u5F0F | \u7C92\u5EA6 | \u8F93\u51FA\u8868 | \u8F93\u51FA\u5217 | \u7A7A\u503C\u5904\u7406 | SLA | \u8D1F\u8D23\u4EBA |"];
r.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");let t=e.metrics?.metrics??[];t.length===0&&r.push(S(["\u7F3A\u5931","","","","","","","","",""]));for(let n of t)r.push(S([`${n.
metric_name}(${n.metric_code})`,n.domain,n.caliber,n.formula,String(n.grain??""),n.output_table??"\u7F3A\u5931",n.output_columns.join(",")||"\u7F3A\u5931",n.null_handling??"",n.sla??"",n.owner??""]));
return`${r.join(`
`)}
`}o(qn,"doc02");function xn(e){let r=[x("\u6570\u636E\u5B57\u5178",e.runId)];for(let t of e.contract.tables){r.push(`## ${t.fqn}`,""),r.push("| \u5B57\u6BB5 FQN | \u7C7B\u578B | \u5206\u533A | \u7ED1\u5B9A | \u6307\u6807\u7F16\u7801 | \u4E2D\u6587\u540D | \u5B9A\u4E49/\u6765\u6E90 |"),
r.push("| --- | --- | --- | --- | --- | --- | --- |");for(let n of t.columns)r.push(S([n.fqn,n.type,n.partition?"\u662F":"",n.binding??"",(n.metric_codes??[]).join(","),n.cn_name??"",n.comment??n.source_fqn??
""]));r.push("")}return`${r.join(`
`)}
`}o(xn,"doc03");function kn(e){let r=T(e.root),t=[x("\u4EFB\u52A1\u4F9D\u8D56\u4E0E\u8C03\u5EA6",e.runId),"## DAG",""];for(let n of r.nodes)t.push(`- ${n.project}.${n.taskName} <- ${n.deps.map(s=>`${s.
project}.${s.task}`).join(", ")||"\u65E0"}`);t.push("","## \u8C03\u5EA6\u914D\u7F6E",""),t.push("| \u4EFB\u52A1 | cron | \u8D85\u65F6(min) | \u91CD\u8BD5 | \u544A\u8B66\u7EC4 | \u961F\u5217 | depends_on |"),
t.push("| --- | --- | --- | --- | --- | --- | --- |");for(let n of r.nodes){let{schedule:s}=ln(e.root,n.taskName);if(!s){t.push(S([`${n.project}.${n.taskName}`,"\u7F3A\u5931","","","","",""]));continue}
t.push(S([`${s.project}.${s.task_name}`,s.cron,String(s.timeout_min),`${s.retry.times}/${s.retry.interval_min}`,s.alarm_group,s.queue,s.depends_on.join(",")||"\u65E0"]))}return`${t.join(`
`)}
`}o(kn,"doc04");function In(e){let r=[x("\u4EE3\u7801\u5934\u89C4\u8303\u7B26\u5408\u6027\u62A5\u544A",e.runId),"| \u6587\u4EF6 | \u901A\u8FC7 | @\u5F15\u64CE | \u95EE\u9898\u6570 | \u4E3B\u8981\u95EE\u9898 |"];
r.push("| --- | --- | --- | --- | --- |");for(let t of e.lintReports)r.push(S([t.file,t.passed?"\u662F":"\u5426",t.engine??"",String(t.issues.length),t.issues.slice(0,3).map(n=>`L${n.line} ${n.rule}`).
join("; ")]));for(let t of e.ddlReports)r.push(S([t.file,t.passed?"\u662F":"\u5426","",String(t.issues?.length??0),""]));return e.lintReports.length===0&&e.ddlReports.length===0&&r.push(S(["\u7F3A\u5931",
"\u5426","","0","\u6CA1\u6709 lint \u62A5\u544A"])),`${r.join(`
`)}
`}o(In,"doc05");var un="docs_render.json",vn="docs_report.json";function z(e){return p.existsSync(e)?an.createHash("sha256").update(p.readFileSync(e)).digest("hex"):null}o(z,"sha256File");function wn(e){
return an.createHash("sha256").update(e).digest("hex")}o(wn,"sha256Text");function G(e,r){return R.join(Y(e,r),U)}o(G,"docsReportsDir");function On(e,r){return R.join(G(e,r),un)}o(On,"docsRenderPath");
function Cn(e,r){return R.join(G(e,r),vn)}o(Cn,"docsReportPath");function M(e,r){return{contract:z(O(e,r)),metrics:z(P(e,r)),req_spec:z(C(e,r))}}o(M,"currentSourceShas");function dn(e,r,t){let n=M(e,r);
return{schemaVersion:1,runId:r,renderedAt:w(),contractSha256:n.contract,metricsSha256:n.metrics,reqSpecSha256:n.req_spec,files:Object.fromEntries(Object.entries(t).map(([s,c])=>[s,wn(c)]))}}o(dn,"buil\
dRenderManifest");function pn(e,r){let t=On(e,r.runId);return p.mkdirSync(R.dirname(t),{recursive:!0}),p.writeFileSync(t,`${JSON.stringify(r,null,2)}
`,"utf8"),t}o(pn,"writeRenderManifest");function fn(e,r){return L(e,r,un)}o(fn,"readRenderManifest");function gn(e,r,t){if(!t)return[{level:"blocker",code:"G01_GATE_EXPECTED",rule:"\u6587\u6863\u9648\u65E7\u5EA6",
msg:"\u7F3A\u5C11\u6587\u6863\u6E32\u67D3\u6E05\u5355 docs_render.json\uFF0C\u65E0\u6CD5\u786E\u8BA4\u6587\u6863\u7531\u5F53\u524D\u5951\u7EA6/\u89C4\u683C\u6E32\u67D3"}];let n=M(e,r),s=[];return t.contractSha256!==
n.contract&&s.push("contract"),t.metricsSha256!==n.metrics&&s.push("metrics"),t.reqSpecSha256!==n.req_spec&&s.push("req_spec"),t.runId!==r&&s.push("runId"),s.length===0?[]:[{level:"blocker",code:"G01_\
GATE_EXPECTED",rule:"\u6587\u6863\u9648\u65E7\u5EA6",msg:`\u6587\u6863\u843D\u540E\u4E8E\u5951\u7EA6/\u89C4\u683C\uFF0C\u9700\u91CD\u6E32\u67D3\uFF08\u5DEE\u5F02\uFF1A${s.join(",")}\uFF09`}]}o(gn,"fre\
shnessFindings");function mn(e,r,t){let n=Cn(e,r);return p.mkdirSync(R.dirname(n),{recursive:!0}),p.writeFileSync(n,`${JSON.stringify(t,null,2)}
`,"utf8"),n}o(mn,"writeDocsReport");function hn(e){let r={[j[0]]:En(e),[j[1]]:$n(e),[j[2]]:qn(e),[j[3]]:xn(e),[j[4]]:kn(e),[j[5]]:In(e)},t=[];for(let n of j)r[n]||t.push({level:"blocker",code:"G01_GAT\
E_EXPECTED",rule:"\u6587\u6863",msg:`\u7F3A\u5C11\u6587\u6863 ${n}`});return{files:r,findings:t}}o(hn,"buildDocs");function Sn(e,r){let t=R.join(e,X);p.mkdirSync(t,{recursive:!0});let n=[];for(let[s,c]of Object.
entries(r)){let _=R.join(t,s);p.writeFileSync(_,c,"utf8"),n.push(`${X}/${s}`)}return n}o(Sn,"writeDocs");function Rn(e,r){let t=R.join(G(e,r),"lint_report.json");if(!p.existsSync(t))return[];try{let n=JSON.
parse(p.readFileSync(t,"utf8"));return Array.isArray(n)?n:n&&typeof n=="object"&&Array.isArray(n.reports)?n.reports:[]}catch{return[]}}o(Rn,"readLintReports");function L(e,r,t){let n=R.join(G(e,r),t);
if(!p.existsSync(n))return null;try{return JSON.parse(p.readFileSync(n,"utf8"))}catch{return null}}o(L,"readJsonReport");function _n(e,r){let t=[];for(let n of e.tables){r.includes(n.fqn)||t.push(n.fqn);for(let s of n.columns)r.includes(s.fqn)||t.push(s.fqn)}return{missing:t}}o(_n,"contractColumnCoverage");function Dn(e){
let r=[];for(let t of e.split(`
`)){if(!t.trim().startsWith("|")||t.includes("---")||t.includes("\u9700\u6C42ID"))continue;let n=t.split("|").slice(1,-1).map(c=>c.trim());if(n.length===0)continue;let s=n.map((c,_)=>c===""?_:-1).filter(
c=>c>=0);s.length>0&&r.push(`\u9700\u6C42 ${n[0]||"(\u7A7A)"} \u7684\u5217 ${s.map(c=>c+1).join(",")} \u4E3A\u7A7A`)}return r}o(Dn,"matrixGaps");var tt={description:"\u8BBE\u8BA1\u6587\u6863\uFF1Arender \u751F\u6210 design-docs/00~05\uFF1Bcheck \u505A G7 \u6821\u9A8C\uFF08\u8FFD\u6EAF\u77E9\u9635\u65E0\u65AD\u94FE\u3001\u5B57\u6BB5 100% \u5728\u5951\u7EA6\u3001\u4EE3\u7801\u5934\u62A5\u544A 100%\u3001DDL/DQC/scheduling \u8986\u76D6\uFF09\u3002\u7F3A\u9879\u663E\u5F0F\u5199\u7F3A\u5931\uFF0C\u4E0D\u7F16\u9020\u3002",
args:{action:$.enum(["render","check"]),runId:$.string(),contractPath:$.string().optional(),metricsPath:$.string().optional(),reqSpecPath:$.string().optional(),write:$.boolean().optional()},async execute(e,r){
let t=rn(r);try{let n=e.runId,{contract:s,findings:c}=Z(t,n);if(!s)return F({action:e.action,passed:!1,findings:A(c)});let _=nn(e.metricsPath??P(t,n)),I=tn(e.reqSpecPath??C(t,n)),E=Rn(t,n),f=L(t,n,"te\
st_report.json"),b=L(t,n,"ddl_report.json"),a={root:t,runId:n,contract:s,metrics:_.metrics,reqSpec:I.reqSpec,lintReports:E,testReport:f,ddlReports:b?.reports??[]},{files:l,findings:m}=hn(a),i=e.action===
"render"&&e.write!==!1?Sn(t,l):[];if(e.action==="render"){let D=i.length>0?pn(t,dn(t,n,l)):null;return F({action:"render",written:i,files:Object.keys(l),findings:A(m),manifest:D})}let g=_n(s,Object.values(
l).join(`
`)),u=cn(t,s),q=l["00_\u9700\u6C42\u8FFD\u6EAF\u77E9\u9635.md"]??"",k=Dn(q),v=E.length>0&&E.every(D=>D.passed),h=[...m,...gn(t,n,fn(t,n))];g.missing.length>0&&h.push({level:"blocker",code:"G01_GATE_EX\
PECTED",rule:"\u6587\u6863\u5B57\u6BB5\u8986\u76D6",msg:`\u6587\u6863\u7F3A\u5C11 ${g.missing.length} \u4E2A\u5951\u7EA6\u5B57\u6BB5\uFF08\u5982 ${g.missing.slice(0,3).join(",")}\uFF09`}),v||h.push({level:"\
blocker",code:"G01_GATE_EXPECTED",rule:"\u4EE3\u7801\u5934\u62A5\u544A",msg:E.length===0?"\u6CA1\u6709 lint_report.json":"\u5B58\u5728\u672A\u901A\u8FC7\u7684\u4EE3\u7801\u5934 lint"}),k.length>0&&h.push(
{level:"blocker",code:"G01_GATE_EXPECTED",rule:"\u8FFD\u6EAF\u77E9\u9635\u65AD\u94FE",msg:`\u8FFD\u6EAF\u77E9\u9635\u5B58\u5728 ${k.length} \u884C\u7F3A\u9879`}),u.ok||h.push({level:"blocker",code:"G0\
1_GATE_EXPECTED",rule:"\u4EA7\u7269\u8986\u76D6",msg:`\u7F3A\u5C11 ${u.missing.length} \u4E2A\u671F\u671B\u4EA7\u7269\uFF08\u5982 ${u.missing.slice(0,3).map(D=>D.path).join(",")}\uFF09`});let N=T(t).findings.
filter(D=>D.level==="blocker");N.length>0&&h.push({level:"blocker",code:"G01_GATE_EXPECTED",rule:"\u8C03\u5EA6/\u4F9D\u8D56\u4E00\u81F4",msg:`\u6BCF\u4EFB\u52A1 scheduling \u4E0E @\u4F9D\u8D56 \u672A\u5BF9\u9F50\uFF1A${N.
length} \u9879\uFF08\u5982 ${N[0].msg}\uFF09`});let B=h.every(D=>D.level!=="blocker"),bn=mn(t,n,{passed:B,findings:h,coverageMissing:g.missing,missingArtifacts:u.missing,sourceShas:M(t,n),checkedAt:w()});
return F({action:"check",passed:B,verdict:on(h),coverageMissing:g.missing.length,missingArtifacts:u.missing,lintPassed:v,findings:A(h,40),report:bn})}catch(n){return sn(n)}}};export{tt as default};
