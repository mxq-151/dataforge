import{A as $,g as y,h as D,i as G,j as V,k as I,l as J,m as K,n as L,o as z,p as Y,q as H,r as Q,s as W,t as X,u as Z,v as ee,w as te,x as g,y as _}from"./chunks/chunk-5QGHG233.js";import{f as F,u as N}from"./chunks/chunk-C5RKAVGH.js";
import{b as O,f as C}from"./chunks/chunk-RZRMRMAD.js";import{L as w,M as B,N as E,O as q,g as U,k as j}from"./chunks/chunk-EAMMMM2Y.js";import{a as d,b as a,e as ne,f as c,g as re,j as l}from"./chunks/chunk-R672HJ65.js";import P from"node:fs";import m from"node:path";function f(e){return`$${e.toFixed(4)}`}d(f,"fmtUsd");function ue(e,o){let t=y(e,o);if(!t)throw new Error(`run \u4E0D\u5B58\u5728\uFF1A${o}`);let r=_(e,o),n=g(e,o),s=[];s.push(`# Gate \u65E5\u5FD7\uFF1A${t.
runId}`,""),s.push(`- \u72B6\u6001\uFF1A${t.status}`),s.push(`- \u5F53\u524D\u9636\u6BB5\uFF1A${t.currentStage}`),s.push(`- \u9700\u6C42\u6587\u6863\uFF1A${t.reqPath}`),s.push(`- \u521B\u5EFA/\u66F4\u65B0\uFF1A${t.
createdAt} / ${t.updatedAt}`),s.push(`- \u9884\u7B97\uFF1A\u4E0A\u9650 ${f(t.budgetMaxUsd)}\uFF0C\u5DF2\u7528 ${f(n.spentUsd)}\uFF0C\u5269\u4F59 ${f(n.remainingUsd)}\uFF08${n.level}\uFF09`),t.force&&s.
push(`- \u4EBA\u5DE5\u653E\u884C\uFF1A${t.force.by} ${t.force.at} ${t.force.reason}`),t.reopen&&s.push(`- reopen\uFF1A${t.reopen.approver} ${t.reopen.at} ${t.reopen.reason}\uFF08pending=${t.reopen.pending}\
\uFF09`),t.review&&s.push(`- \u8BC4\u5BA1\uFF1A${t.review.status}${t.review.reason?`\uFF08${t.review.reason}\uFF09`:""}`),s.push("","## \u9636\u6BB5","","| \u9636\u6BB5 | \u72B6\u6001 | attempt | \u5F00\u59CB | \u7ED3\u675F |",
"| --- | --- | --- | --- | --- |");for(let i of j){let p=t.stages[i];s.push(`| ${i} | ${p.status} | ${p.attempt} | ${p.startedAt??""} | ${p.finishedAt??""} |`)}s.push("","## \u6700\u8FD1\u88C1\u51B3",
"","| \u9636\u6BB5 | attempt | \u88C1\u51B3 | \u5224\u5B9A\u8005 | \u539F\u56E0 |","| --- | --- | --- | --- | --- |");for(let i of t.gates.slice(-20))s.push(`| ${i.stageId} | ${i.attempt} | ${i.verdict}\
 | ${i.decidedBy} | ${i.reasons.join("; ").replace(/\|/g,"\\|")} |`);s.push("","## \u4EA7\u7269","","| \u8DEF\u5F84 | kind | \u72B6\u6001 | \u4EA7\u51FA\u8005 | attempt | sha256 |","| --- | --- | --- \
| --- | --- | --- |");for(let i of Object.values(t.artifacts))s.push(`| ${i.path} | ${i.kind} | ${i.status} | ${i.producedBy} | ${i.attempt} | ${i.sha256.slice(0,12)}\u2026 |`);s.push("","## \u6210\u672C\u6458\u8981\uFF084.6.\
6\uFF09","","| \u7EF4\u5EA6 | \u8F93\u5165 token | \u8F93\u51FA token | cached | \u8D39\u7528 |","| --- | --- | --- | --- | --- |"),s.push(`| \u5408\u8BA1 | ${r.total.input} | ${r.total.output} | ${r.
total.cached} | ${f(r.total.costUsd)} |`);for(let[i,p]of Object.entries(r.byAgent))s.push(`| agent:${i} | ${p.input} | ${p.output} | - | ${f(p.costUsd)} |`);for(let[i,p]of Object.entries(r.byStage))s.
push(`| stage:${i} | ${p.input} | ${p.output} | - | ${f(p.costUsd)} |`);return`${s.join(`
`)}
`}d(ue,"gateLogMarkdown");function ce(e,o){let t=y(e,o);if(!t)throw new Error(`run \u4E0D\u5B58\u5728\uFF1A${o}`);let r=[...t.gates].reverse().find(i=>i.verdict!=="pass"),n=[];if(n.push(`# \u963B\u585E\u62A5\u544A\uFF1A${t.
runId}`,""),n.push(`- \u72B6\u6001\uFF1A${t.status}`),n.push(`- \u5F53\u524D\u9636\u6BB5\uFF1A${t.currentStage}`),r){n.push(`- \u6700\u540E\u5931\u8D25\uFF1A${r.stageId} attempt=${r.attempt}\uFF08${r.
decidedBy}\uFF09`);for(let i of r.reasons)n.push(`  - ${i}`)}n.push("","## \u91CD\u8BD5\u8BA1\u6570\uFF08\u8DE8 session \u6301\u4E45\u5316\uFF09","","| \u9636\u6BB5 | \u6587\u4EF6 | \u6B21\u6570 | \u6700\u540E\u9519\u8BEF |",
"| --- | --- | --- | --- |");for(let i of Object.values(t.attempts))n.push(`| ${i.stageId} | ${i.path} | ${i.count} | ${(i.lastError??"").replace(/\|/g,"\\|")} |`);let s=g(e,o);return n.push("","## \u6210\u672C\
\u4E0E\u4EBA\u5DE5\u901A\u9053",""),n.push(`- \u5DF2\u7528 ${f(s.spentUsd)} / \u4E0A\u9650 ${f(s.maxUsd)}\uFF0C\u5269\u4F59 ${f(s.remainingUsd)}`),n.push("- \u653E\u884C\uFF1A`/dw-build --resume --run-id "+
t.runId+" --force`\uFF08\u5199 event \u5BA1\u8BA1\uFF09"),n.push("- \u9884\u7B97\u8FFD\u52A0\uFF1A`dw_state budget --run-id "+t.runId+" --approve-add <usd>`"),n.push("- \u5951\u7EA6\u89E3\u51BB\uFF1A`dw_state reopen --run-id "+
t.runId+' --approver <name> --reason "..."`'),n.push(""),n.push("> \u672A\u6536\u655B/\u8FBE\u5230 3 \u8F6E\u4E0A\u9650\u65F6\u505C\u6B62\u81EA\u52A8\u4FEE\u590D\uFF1B\u5269\u4F59\u5DE5\u4F5C\u91CF\u9700\u4EBA\u5DE5\u8BC4\u4F30\u3002"),
`${n.join(`
`)}
`}d(ce,"blockedReportMarkdown");function oe(e,o,t,r){let n=w(e,o);P.mkdirSync(n,{recursive:!0});let s=m.join(n,t);return P.writeFileSync(s,r,"utf8"),m.relative(e,s).split(m.sep).join("/")}d(oe,"writeR\
unView");function T(e,o){let t=[oe(e,o,"gate_log.md",ue(e,o))],r=y(e,o);return(r.status==="blocked"||r.status==="budget_paused")&&t.push(oe(e,o,"blocked_report.md",ce(e,o))),t.push(...pe(e,o)),t}d(T,"\
renderRunViews");function R(e,o){return m.isAbsolute(o)?m.relative(e,o).split(m.sep).join("/"):o}d(R,"rel");function S(e,o,t,r){let n=m.join(w(e,o),t);return P.mkdirSync(m.dirname(n),{recursive:!0}),P.
writeFileSync(n,`${JSON.stringify(r,null,2)}
`,"utf8"),R(e,n)}d(S,"writeRunJson");function pe(e,o){let t=y(e,o);if(!t)return[];let r=[],n=[],s=d((u,x,k={})=>{let M=R(e,u);!M||!P.existsSync(m.join(e,M))||n.push({path:M,kind:x,...k})},"add");s(E(e,
o),"spec"),s(q(e,o),"metrics"),s(B(e,o),"contract");for(let u of["review_report.json","lint_report.json","ddl_report.json","quality_report.json"])s(m.join(w(e,o),u),u.replace(".json",""));s(m.join(w(e,
o),"gate_log.md"),"view"),s(m.join(w(e,o),"blocked_report.md"),"view");for(let u of Object.values(t.artifacts))n.push({path:R(e,u.path),kind:`artifact:${u.kind}`,sha256:u.sha256,stage:u.producedBy,attempt:u.
attempt,status:u.status});let i=[...new Set(t.events.flatMap(u=>u.refs??[]))],p=S(e,o,"refs.json",{schemaVersion:1,runId:o,generatedAt:new Date().toISOString(),refs:n,eventRefs:i});r.push(p);let v=_(e,
o);r.push(S(e,o,"summaries/usage.json",{schemaVersion:1,runId:o,generatedAt:new Date().toISOString(),total:v.total,byAgent:v.byAgent,byStage:v.byStage}));let b={};for(let u of["review_report.json","li\
nt_report.json","ddl_report.json","quality_report.json"]){let x=m.join(w(e,o),u);if(!P.existsSync(x)){b[u]={exists:!1};continue}try{let k=JSON.parse(P.readFileSync(x,"utf8"));b[u]={exists:!0,status:k.
status??k.passed??null,issueCount:Array.isArray(k.issues)?k.issues.length:null,keys:Object.keys(k).slice(0,12)}}catch{b[u]={exists:!0,parseError:!0}}}return r.push(S(e,o,"summaries/reports.json",{schemaVersion:1,
runId:o,generatedAt:new Date().toISOString(),reports:b})),r}d(pe,"writeRunRefsAndSummaries");var h={"anthropic/claude-sonnet-4-5":{inputPer1M:3,outputPer1M:15,cachedPer1M:.3,fixedOverheadUsd:.2,tokensPerTable:12e3},"anthropic/claude-haiku-4-5":{inputPer1M:.8,outputPer1M:4,cachedPer1M:.08,fixedOverheadUsd:.05,
tokensPerTable:4e3},default:{inputPer1M:3,outputPer1M:15,cachedPer1M:.3,fixedOverheadUsd:.2,tokensPerTable:12e3}};function A(e){let o=O(`${e}/.dwagent/model_prices.yaml`);if(!o)return h;try{let r=C(o)?.
models;if(!r)return h;let n={...h};for(let[s,i]of Object.entries(r))n[s]={inputPer1M:Number(i.input_per_1m??h.default.inputPer1M),outputPer1M:Number(i.output_per_1m??h.default.outputPer1M),cachedPer1M:Number(
i.cached_per_1m??h.default.cachedPer1M),fixedOverheadUsd:Number(i.fixed_overhead_usd??h.default.fixedOverheadUsd),tokensPerTable:Number(i.tokens_per_table??h.default.tokensPerTable)};return n}catch{return h}}
d(A,"loadPrices");function se(e,o){return e[o]??e.default}d(se,"priceOf");function ie(e,o){let t=se(e,o.model),r=o.cachedTokens??0,n=(o.inputTokens-r)/1e6*t.inputPer1M,s=r/1e6*t.cachedPer1M,i=o.outputTokens/
1e6*t.outputPer1M;return Number((n+s+i).toFixed(6))}d(ie,"estimateCost");function ae(e,o,t){let r=se(e,o),s=Math.max(1,t)*r.tokensPerTable/1e6*(r.inputPer1M+r.outputPer1M);return Number((r.fixedOverheadUsd+
s).toFixed(4))}d(ae,"estimateBudget");var de=["status","init","start","finish","bump","register","validate","reject","expected","reopen","review","resume","log","usage","budget","record_usage","render"],Ae={description:"\u6570\u4ED3\u5F00\u53D1 run \u72B6\u6001\u673A\uFF1Ainit/\
start/finish/bump/register/validate/reject/expected/reopen/review/resume/log/usage/budget/record_usage/render/status\u3002\u6240\u6709\u8DE8 agent\u3001\u8DE8 Gate\u3001\u8DE8 session \u7684\u72B6\u6001\u53EA\u80FD\u7ECF\u672C\u5DE5\u5177\u843D\u76D8\u3002",
args:{action:a.enum(de),runId:a.string().optional(),reqPath:a.string().optional(),deliveryPath:a.string().optional(),stage:a.enum(j).optional(),verdict:a.enum(["pass","fail","blocked"]).optional(),reason:a.
string().optional(),reasons:a.array(a.string()).optional(),idempotencyKey:a.string().optional(),autoShip:a.boolean().optional(),force:a.boolean().optional(),path:a.string().optional(),kind:a.string().
optional(),producedBy:a.string().optional(),outputFqn:a.string().optional(),project:a.string().optional(),agent:a.string().optional(),target:a.string().optional(),detail:a.record(a.string(),a.unknown()).
optional(),refs:a.array(a.string()).max(20).optional().describe("\u7ED3\u6784\u5316\u5F15\u7528\u8DEF\u5F84\uFF0C\u4F9B\u4FDD\u7559\u6E05\u7406\u5224\u65AD"),approver:a.string().optional(),approve:a.boolean().
optional(),model:a.string().optional(),inputTokens:a.number().int().nonnegative().optional(),outputTokens:a.number().int().nonnegative().optional(),cachedTokens:a.number().int().nonnegative().optional(),
usd:a.number().nonnegative().optional(),budgetMode:a.enum(["status","set","approve_add"]).optional(),attempt:a.number().int().nonnegative().optional(),by:a.enum(["agent","stage"]).optional(),operator:a.
string().optional(),tables:a.number().int().nonnegative().optional(),out:a.string().optional()},async execute(e,o){let t=ne(o);try{let r=e.runId??(e.action==="init"?U():"");switch(e.action){case"init":{
let n=l(e.reqPath,"reqPath"),s=e.usd??(e.tables!==void 0?ae(A(t),e.model??"default",e.tables):0),i=D(t,{runId:r,reqPath:n,deliveryPath:e.deliveryPath,operator:e.operator,budgetEstUsd:s});return c({action:"\
init",run:$(t,i.runId)})}case"start":{let n=G(t,r,l(e.stage,"stage"));return c({action:"start",run:$(t,n.runId)})}case"finish":{let n=V(t,{runId:r,stageId:l(e.stage,"stage"),verdict:l(e.verdict,"verdi\
ct"),reasons:e.reasons??(e.reason?[e.reason]:[]),decidedBy:e.agent??"tool",idempotencyKey:e.idempotencyKey,autoShip:e.autoShip}),s=T(t,r);return c({action:"finish",duplicate:n.duplicate,blocked:n.blocked,
attempt:n.attempt,currentStage:n.currentStage,status:n.run.status,views:s})}case"bump":{let n=I(t,r,l(e.stage,"stage"),l(e.path,"path"),e.reason);return c({action:"bump",count:n,run:$(t,r)})}case"regi\
ster":{let n=J(t,{runId:r,path:l(e.path,"path"),kind:e.kind??"code",producedBy:e.producedBy??e.agent??"unknown",outputFqn:e.outputFqn,project:e.project});return c({action:"register",artifact:n})}case"\
validate":{let n=K(t,r,l(e.path,"path"));return c({action:"validate",artifact:n})}case"reject":{let n=L(t,r,l(e.path,"path"),e.reason??"");return c({action:"reject",artifact:n})}case"expected":{let n=l(
e.stage,"stage"),{contract:s,findings:i}=F(t,r);if(!s)throw new Error(i.map(u=>u.msg).join("; ")||"\u5951\u7EA6\u4E0D\u5B58\u5728");let p=N(s),v=z(t,r,n,p),b=Y(t,r,n);return c({action:"expected",stage:n,
expectedCount:Object.keys(v).length,check:b})}case"reopen":{let n=H(t,r,l(e.approver,"approver"),l(e.reason,"reason"));return c({action:"reopen",run:$(t,n.runId)})}case"review":{let n=Q(t,r,!!e.approve,
e.reason);return c({action:"review",run:$(t,n.runId)})}case"resume":{let n=W(t,r,!!e.force);return c({action:"resume",stage:n.stage,forced:n.forced,run:$(t,r)})}case"log":return X(t,r,{agent:e.agent??
"unknown",action:e.action??"log",stageId:e.stage,target:e.target,detail:e.detail,refs:e.refs}),c({action:"log"});case"usage":return c({action:"usage",summary:_(t,r),budget:g(t,r)});case"budget":{if(e.
budgetMode==="set"){let n=ee(t,r,l(e.usd,"usd"));return c({action:"budget",mode:"set",budget:g(t,n.runId)})}if(e.budgetMode==="approve_add"){let n=te(t,r,l(e.usd,"usd"));return c({action:"budget",mode:"\
approve_add",budget:g(t,n.runId)})}return c({action:"budget",budget:g(t,r)})}case"record_usage":{let n=e.model??"default",s=e.inputTokens??0,i=e.outputTokens??0,p=e.cachedTokens??0,v=ie(A(t),{model:n,
inputTokens:s,outputTokens:i,cachedTokens:p}),b=Z(t,r,{agent:e.agent??"unknown",stageId:e.stage,attempt:e.attempt,model:n,inputTokens:s,outputTokens:i,cachedTokens:p,costUsd:v,artifactPath:e.path});return c(
{action:"record_usage",record:b,budget:g(t,r)})}case"render":{let n=T(t,r);return c({action:"render",views:n,out:e.out})}default:{if(!y(t,r))throw new Error(`run \u4E0D\u5B58\u5728\uFF1A${r}`);return c(
{action:"status",run:$(t,r)})}}}catch(r){return re(r)}}};export{Ae as default};
