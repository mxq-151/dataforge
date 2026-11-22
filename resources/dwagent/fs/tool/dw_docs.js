import{g as U}from"./chunks/chunk-5QGHG233.js";import{a as nn}from"./chunks/chunk-TJOHXHCH.js";import{c as tn,d as w}from"./chunks/chunk-JNSJRIPJ.js";import{f as z,g as B,h as H,n as F,p as T,q as L,r as N,
s as K,t as M}from"./chunks/chunk-C5RKAVGH.js";import"./chunks/chunk-RZRMRMAD.js";import{L as G,M as Q,N as J,O as W,c as A,h as j}from"./chunks/chunk-EAMMMM2Y.js";import{a as i,b as y,e as V,f as x,g as Y,
h as O,i as Z}from"./chunks/chunk-R672HJ65.js";import S from"node:fs";import v from"node:path";function ln(e){return e.replace(/\|/g,"\\|").replace(/\n/g," ")}i(ln,"esc");function m(e){return`| ${e.map(r=>ln(r)).join(" | ")} |`}i(m,"tableRow");function D(e,r){return S.existsSync(v.join(e,r))}i(
D,"exists");function q(e,r){return`# ${e}

> run_id\uFF1A${r}\uFF1B\u672C\u6587\u4EF6\u7531 dw_docs \u6309\u5951\u7EA6/\u6CE8\u518C\u8868/\u62A5\u544A\u6E32\u67D3\uFF0C\u7981\u6B62\u624B\u5199\u3002
`}i(q,"docHeader");function an(e){let{contract:r,metrics:t,reqSpec:n,root:o}=e,c=U(o,e.runId),b=[],E=new Set,R=t?.metrics.map(p=>p.metric_code)??(r.metrics??[]).map(p=>p.metric_code);for(let p of n?.requirements??
[]){let _=[];for(let a of p.metrics){let f=a.fqn?.split(".").slice(0,3).join("."),s=R.filter(g=>{let d=(r.metrics??[]).find(k=>k.metric_code===g);return d?d.output_table===f:!1});s.length>0&&_.push(...s)}
let l=_.length>0?[...new Set(_)]:[""];for(let a of l){let f=(r.metrics??[]).find(u=>u.metric_code===a),s=f?r.tables.find(u=>u.fqn===f.output_table):null,g=s?T(s):"",d=s?M(s).map(u=>K(s,u)):[],k=s?L(s):
"",I=s?N(F(s)):"",C=e.testReport?"OK":"",h=c?Math.max(0,...Object.values(c.attempts).filter(u=>u.path===g||u.path===d[0]).map(u=>u.count)):0;b.push(m([p.id,a||"\u7F3A\u5931",s?.fqn??"\u7F3A\u5931",g&&
D(o,g)?g:"\u7F3A\u5931",d.length>0&&d.every(u=>D(o,u))?d.join("<br>"):"\u7F3A\u5931",I&&D(o,I)?"OK":"\u7F3A\u5931",k&&D(o,k)?"OK":"\u7F3A\u5931",C,String(h)])),E.add(a)}}for(let p of R){if(E.has(p))continue;
let _=(r.metrics??[]).find(s=>s.metric_code===p),l=_?r.tables.find(s=>s.fqn===_.output_table):null,a=l?T(l):"",f=l?M(l).map(s=>K(l,s)):[];b.push(m(["\u672A\u6620\u5C04",p,l?.fqn??"\u7F3A\u5931",a&&D(o,
a)?a:"\u7F3A\u5931",f.length>0&&f.every(s=>D(o,s))?f.join("<br>"):"\u7F3A\u5931",l&&D(o,N(F(l)))?"OK":"\u7F3A\u5931",l&&D(o,L(l))?"OK":"\u7F3A\u5931",e.testReport?"OK":"","0"]))}return b}i(an,"metricR\
ows");function un(e){return[q("\u9700\u6C42\u8FFD\u6EAF\u77E9\u9635",e.runId),"| \u9700\u6C42ID | \u6307\u6807\u7F16\u7801 | \u4EA7\u51FA\u8868(FQN) | \u4EE3\u7801\u6587\u4EF6 | DDL \u6587\u4EF6 | \u8C03\u5EA6 | DQC | \u8BD5\u8DD1 | attempt |",
"| --- | --- | --- | --- | --- | --- | --- | --- | --- |",...an(e),"","\u4EFB\u4E00\u683C\u4E3A\u7A7A -> G7 \u4E0D\u901A\u8FC7\uFF08\u8BBE\u8BA1\u6587\u6863 5.4\uFF09\u3002",""].join(`
`)}i(un,"doc00");function pn(e){let{contract:r}=e,t=[q("\u6570\u4ED3\u8BBE\u8BA1\u8BF4\u660E\u4E66",e.runId),"## \u8868\u6E05\u5355",""];t.push("| \u8868 FQN | \u4E2D\u6587\u540D | \u5206\u5C42 | \u57DF | \u7C92\u5EA6 | \u4E3B\u5F15\u64CE | \u526F\u672C | \u6765\u6E90 | \u4EA7\u51FA\u4EFB\u52A1 |"),
t.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");for(let n of r.tables)t.push(m([n.fqn,n.cn_name??"",n.layer,n.domain,n.grain.join(","),n.physical_engine,n.replicas.join(","),n.sources.
join(",")||(n.external?"\u5916\u90E8\u540C\u6B65":""),n.produced_by??(n.external?n.sync_task??"":"")]));t.push("","## \u52A0\u5DE5\u94FE\u8DEF","");for(let n of r.tables)t.push(`- ${n.fqn} <- ${n.sources.
join(", ")||"\u65E0"}`);return t.push("","## \u5206\u5C42\u8BF4\u660E",""),t.push("- ODS\uFF1A\u6E90\u7CFB\u7EDF\u955C\u50CF\uFF08external=true\uFF09\uFF0C\u4E0D\u505A\u6E05\u6D17\u8F6C\u6362\u3002"),
t.push("- DWD\uFF1A\u4E1A\u52A1\u8FC7\u7A0B\u660E\u7EC6\u5BBD\u8868\uFF1BDWS\uFF1A\u6309 grain \u8F7B\u5EA6\u6C47\u603B\uFF1BADS\uFF1A\u5E94\u7528\u7ED3\u679C\u8868\uFF08Doris\uFF09\u3002"),t.push("- \
DIM\uFF1A\u4E00\u81F4\u6027\u7EF4\u5EA6\uFF1B\u62C9\u94FE\u8868\u5FC5\u987B\u542B start_dt/end_dt\u3002"),`${t.join(`
`)}
`}i(pn,"doc01");function dn(e){let r=[q("\u6307\u6807\u5B57\u5178",e.runId),"| \u6307\u6807\u540D\u79F0(\u7F16\u7801) | \u57DF | \u53E3\u5F84 | \u516C\u5F0F | \u7C92\u5EA6 | \u8F93\u51FA\u8868 | \u8F93\u51FA\u5217 | \u7A7A\u503C\u5904\u7406 | SLA | \u8D1F\u8D23\u4EBA |"];
r.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");let t=e.metrics?.metrics??[];t.length===0&&r.push(m(["\u7F3A\u5931","","","","","","","","",""]));for(let n of t)r.push(m([`${n.
metric_name}(${n.metric_code})`,n.domain,n.caliber,n.formula,String(n.grain??""),n.output_table??"\u7F3A\u5931",n.output_columns.join(",")||"\u7F3A\u5931",n.null_handling??"",n.sla??"",n.owner??""]));
return`${r.join(`
`)}
`}i(dn,"doc02");function fn(e){let r=[q("\u6570\u636E\u5B57\u5178",e.runId)];for(let t of e.contract.tables){r.push(`## ${t.fqn}`,""),r.push("| \u5B57\u6BB5 FQN | \u7C7B\u578B | \u5206\u533A | \u7ED1\u5B9A | \u6307\u6807\u7F16\u7801 | \u4E2D\u6587\u540D | \u5B9A\u4E49/\u6765\u6E90 |"),
r.push("| --- | --- | --- | --- | --- | --- | --- |");for(let n of t.columns)r.push(m([n.fqn,n.type,n.partition?"\u662F":"",n.binding??"",(n.metric_codes??[]).join(","),n.cn_name??"",n.comment??n.source_fqn??
""]));r.push("")}return`${r.join(`
`)}
`}i(fn,"doc03");function gn(e){let r=w(e.root),t=[q("\u4EFB\u52A1\u4F9D\u8D56\u4E0E\u8C03\u5EA6",e.runId),"## DAG",""];for(let n of r.nodes)t.push(`- ${n.project}.${n.taskName} <- ${n.deps.map(o=>`${o.
project}.${o.task}`).join(", ")||"\u65E0"}`);t.push("","## \u8C03\u5EA6\u914D\u7F6E",""),t.push("| \u4EFB\u52A1 | cron | \u8D85\u65F6(min) | \u91CD\u8BD5 | \u544A\u8B66\u7EC4 | \u961F\u5217 | depends_on |"),
t.push("| --- | --- | --- | --- | --- | --- | --- |");for(let n of r.nodes){let{schedule:o}=tn(e.root,n.taskName);if(!o){t.push(m([`${n.project}.${n.taskName}`,"\u7F3A\u5931","","","","",""]));continue}
t.push(m([`${o.project}.${o.task_name}`,o.cron,String(o.timeout_min),`${o.retry.times}/${o.retry.interval_min}`,o.alarm_group,o.queue,o.depends_on.join(",")||"\u65E0"]))}return`${t.join(`
`)}
`}i(gn,"doc04");function mn(e){let r=[q("\u4EE3\u7801\u5934\u89C4\u8303\u7B26\u5408\u6027\u62A5\u544A",e.runId),"| \u6587\u4EF6 | \u901A\u8FC7 | @\u5F15\u64CE | \u95EE\u9898\u6570 | \u4E3B\u8981\u95EE\u9898 |"];
r.push("| --- | --- | --- | --- | --- |");for(let t of e.lintReports)r.push(m([t.file,t.passed?"\u662F":"\u5426",t.engine??"",String(t.issues.length),t.issues.slice(0,3).map(n=>`L${n.line} ${n.rule}`).
join("; ")]));for(let t of e.ddlReports)r.push(m([t.file,t.passed?"\u662F":"\u5426","",String(t.issues?.length??0),""]));return e.lintReports.length===0&&e.ddlReports.length===0&&r.push(m(["\u7F3A\u5931",
"\u5426","","0","\u6CA1\u6709 lint \u62A5\u544A"])),`${r.join(`
`)}
`}i(mn,"doc05");function en(e){let r={[j[0]]:un(e),[j[1]]:pn(e),[j[2]]:dn(e),[j[3]]:fn(e),[j[4]]:gn(e),[j[5]]:mn(e)},t=[];for(let n of j)r[n]||t.push({level:"blocker",code:"G01_GATE_EXPECTED",rule:"\u6587\u6863",
msg:`\u7F3A\u5C11\u6587\u6863 ${n}`});return{files:r,findings:t}}i(en,"buildDocs");function rn(e,r){let t=v.join(e,A);S.mkdirSync(t,{recursive:!0});let n=[];for(let[o,c]of Object.entries(r)){let b=v.join(
t,o);S.writeFileSync(b,c,"utf8"),n.push(`${A}/${o}`)}return n}i(rn,"writeDocs");function on(e,r){let t=v.join(G(e,r),"lint_report.json");if(!S.existsSync(t))return[];try{let n=JSON.parse(S.readFileSync(
t,"utf8"));return Array.isArray(n)?n:n&&typeof n=="object"&&Array.isArray(n.reports)?n.reports:[]}catch{return[]}}i(on,"readLintReports");function X(e,r,t){let n=v.join(G(e,r),t);if(!S.existsSync(n))return null;
try{return JSON.parse(S.readFileSync(n,"utf8"))}catch{return null}}i(X,"readJsonReport");function sn(e,r){let t=[];for(let n of e.tables){r.includes(n.fqn)||t.push(n.fqn);for(let o of n.columns)r.includes(o.fqn)||t.push(o.fqn)}return{missing:t}}i(sn,"contractColumnCoverage");function cn(e){
let r=[];for(let t of e.split(`
`)){if(!t.trim().startsWith("|")||t.includes("---")||t.includes("\u9700\u6C42ID"))continue;let n=t.split("|").slice(1,-1).map(c=>c.trim());if(n.length===0)continue;let o=n.map((c,b)=>c===""?b:-1).filter(
c=>c>=0);o.length>0&&r.push(`\u9700\u6C42 ${n[0]||"(\u7A7A)"} \u7684\u5217 ${o.map(c=>c+1).join(",")} \u4E3A\u7A7A`)}return r}i(cn,"matrixGaps");var Pn={description:"\u8BBE\u8BA1\u6587\u6863\uFF1Arender \u751F\u6210 design-docs/00~05\uFF1Bcheck \u505A G7 \u6821\u9A8C\uFF08\u8FFD\u6EAF\u77E9\u9635\u65E0\u65AD\u94FE\u3001\u5B57\u6BB5 100% \u5728\u5951\u7EA6\u3001\u4EE3\u7801\u5934\u62A5\u544A 100%\u3001DDL/DQC/scheduling \u8986\u76D6\uFF09\u3002\u7F3A\u9879\u663E\u5F0F\u5199\u7F3A\u5931\uFF0C\u4E0D\u7F16\u9020\u3002",
args:{action:y.enum(["render","check"]),runId:y.string(),contractPath:y.string().optional(),metricsPath:y.string().optional(),reqSpecPath:y.string().optional(),write:y.boolean().optional()},async execute(e,r){
let t=V(r);try{let n=e.runId,{contract:o,findings:c}=z(t,n);if(!o)return x({action:e.action,passed:!1,findings:O(c)});let b=B(e.metricsPath??W(t,n)),E=H(e.reqSpecPath??J(t,n)),R=on(t,n),p=X(t,n,"test_\
report.json"),_=X(t,n,"ddl_report.json"),l={root:t,runId:n,contract:o,metrics:b.metrics,reqSpec:E.reqSpec,lintReports:R,testReport:p,ddlReports:_?.reports??[]},{files:a,findings:f}=en(l),s=e.action===
"render"&&e.write!==!1?rn(t,a):[];if(e.action==="render")return x({action:"render",written:s,files:Object.keys(a),findings:O(f)});let g=sn(o,Object.values(a).join(`
`)),d=nn(t,o),k=a["00_\u9700\u6C42\u8FFD\u6EAF\u77E9\u9635.md"]??"",I=cn(k),C=R.length>0&&R.every($=>$.passed),h=[...f];g.missing.length>0&&h.push({level:"blocker",code:"G01_GATE_EXPECTED",rule:"\u6587\u6863\u5B57\u6BB5\u8986\
\u76D6",msg:`\u6587\u6863\u7F3A\u5C11 ${g.missing.length} \u4E2A\u5951\u7EA6\u5B57\u6BB5\uFF08\u5982 ${g.missing.slice(0,3).join(",")}\uFF09`}),C||h.push({level:"blocker",code:"G01_GATE_EXPECTED",rule:"\
\u4EE3\u7801\u5934\u62A5\u544A",msg:R.length===0?"\u6CA1\u6709 lint_report.json":"\u5B58\u5728\u672A\u901A\u8FC7\u7684\u4EE3\u7801\u5934 lint"}),I.length>0&&h.push({level:"blocker",code:"G01_GATE_EXPE\
CTED",rule:"\u8FFD\u6EAF\u77E9\u9635\u65AD\u94FE",msg:`\u8FFD\u6EAF\u77E9\u9635\u5B58\u5728 ${I.length} \u884C\u7F3A\u9879`}),d.ok||h.push({level:"blocker",code:"G01_GATE_EXPECTED",rule:"\u4EA7\u7269\u8986\u76D6",
msg:`\u7F3A\u5C11 ${d.missing.length} \u4E2A\u671F\u671B\u4EA7\u7269\uFF08\u5982 ${d.missing.slice(0,3).map($=>$.path).join(",")}\uFF09`});let P=w(t).findings.filter($=>$.level==="blocker");return P.length>
0&&h.push({level:"blocker",code:"G01_GATE_EXPECTED",rule:"\u8C03\u5EA6/\u4F9D\u8D56\u4E00\u81F4",msg:`\u6BCF\u4EFB\u52A1 scheduling \u4E0E @\u4F9D\u8D56 \u672A\u5BF9\u9F50\uFF1A${P.length} \u9879\uFF08\u5982 ${P[0].
msg}\uFF09`}),x({action:"check",passed:h.every($=>$.level!=="blocker"),verdict:Z(h),coverageMissing:g.missing.length,missingArtifacts:d.missing,lintPassed:C,findings:O(h,40)})}catch(n){return Y(n)}}};export{Pn as default};
