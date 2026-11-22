import{a as W,c as y}from"./chunks/chunk-BM7ZFNR6.js";import{e as H,g as U}from"./chunks/chunk-LEUHB5XX.js";import{a as X,b as I}from"./chunks/chunk-2Y5TGUQE.js";import{a as O}from"./chunks/chunk-HOCKQ5EZ.js";
import{I as z,J as C,M as c,N as D,O as M,P as $,R as L,b as A,e as x,f as E,g as P,h as _,i as k,l as F}from"./chunks/chunk-GEAEPGB3.js";import"./chunks/chunk-FLGMDLFR.js";import{a as f}from"./chunks/chunk-RQNZHQE3.js";
import{a as p}from"./chunks/chunk-X6B6YRKW.js";import q from"node:fs";import V from"node:path";function G(n){return n.trim().replace(/^\|/,"").replace(/\|$/,"").split("|").map(t=>t.trim())}p(G,"columnCells");function Y(n){let t=n.replace(/\r\n?/g,`
`).split(`
`),e=t.findIndex(a=>{let r=I(a);return r!==null&&r.includes("\u6570\u636E\u6307\u6807")});if(e===-1)return[];let i=[],o=0;for(let a=e+1;a<t.length&&I(t[a])===null;a++){if(!/^\s*\|/.test(t[a])||(o+=1,o<=
2))continue;let r=G(t[a]);r[0]&&i.push(r[0])}return i}p(Y,"existingMetricNames");var J=4e3,Z=["data-inventory.json","goals.json","goal-selection.json"];function ee(n){let t=(n??"").replace(/\r\n?/g,`
`).trim();return t?t.length<=J?{text:t,truncated:!1}:{text:`${t.slice(0,J)}
\u2026\uFF08\u5DF2\u622A\u65AD\uFF09`,truncated:!0}:{text:"",truncated:!1}}p(ee,"normalizeRequestText");function te(n){for(let t of Z)q.rmSync(c(n,t),{force:!0})}p(te,"clearStaleWorkFiles");var fe={description:"\
S0 \u4E0A\u4E0B\u6587\u62BD\u53D6\uFF1A\u8BFB\u53D6\u76EE\u6807\u9700\u6C42\u6587\u6863\uFF08\u82E5\u5B58\u5728\uFF09\uFF0C\u8F93\u51FA\u6807\u9898\u6811\u3001\u5DF2\u6709\u6307\u6807\u540D\u3001\u5DF2\u5B58\u5728\u7AE0\u8282\u3001\u9700\u6C42\u63CF\u8FF0\u5230 run \u76EE\u5F55\u4E0B\u7684 context.json\uFF1B\u540C\u65F6\u6E05\u7406\u4E0A\u4E00\u8F6E\u7684\u63A8\u65AD\u4EA7\u7269\u3002\u8FD4\u56DE\u6458\u8981\u800C\u975E\u6B63\u6587\u3002",
args:{businessName:f.string().min(1).describe("\u4E1A\u52A1\u540D\u79F0\uFF0C\u7528\u4E8E\u62FC docs/{\u4E1A\u52A1\u540D\u79F0}_\u5F00\u53D1\u9700\u6C42.md"),requestText:f.string().optional().describe(
"\u7528\u6237\u7684\u9700\u6C42\u63CF\u8FF0\u539F\u6587\uFF08\u4E1A\u52A1\u540D\u4E4B\u540E\u7684\u5168\u90E8\u5185\u5BB9\uFF09\uFF0C\u53EF\u4E3A\u7A7A\uFF1B\u5199\u5165 context.json \u4F9B S1 \u5F15\u7528"),
confirmed:f.boolean().optional().describe("\u4EC5\u5728\u7528\u6237\u660E\u786E\u575A\u6301\u300C\u5C31\u7528\u8FD9\u4E2A\u540D\u5B57\u300D\u65F6\u4F20 true\uFF0C\u8DF3\u8FC7\u4E1A\u52A1\u540D\u79F0\u6821\u9A8C\uFF1B\u4E0D\u8981\u81EA\u884C\u4F20 true"),
runId:f.string().optional().describe("\u7EED\u8DD1\u6216\u4E1A\u52A1\u6539\u540D\u65F6\u663E\u5F0F\u4F20\u5165 run \u76EE\u5F55\u4E0B\u7684 run.json \u91CC\u7684 runId\uFF1B\u4E0D\u4F20\u5219\u6309\u4E1A\u52A1\u540D\u5339\u914D\u65E7 run \u6216\u65B0\u5EFA")},
async execute(n,t){let e=t.directory,i=X(n.businessName,{confirmed:n.confirmed}),o=i.ok?i.name:n.businessName.trim(),a=L(e,o),r=q.existsSync(a),K=r&&V.basename(o)===o&&!o.includes("..");if(!i.ok&&!K)return y(
i.code,i.reason,{businessName:n.businessName,reason:i.reason,hint:i.hint,wroteContext:!1});let d=n.runId?.trim();if(d&&!z(d))return y("E00_BUSINESS_NAME_INVALID",`runId \u975E\u6CD5\uFF1A${d}`,{runId:d,
reason:"runId \u53EA\u80FD\u7531\u5B57\u6BCD\u3001\u6570\u5B57\u3001\u4E0B\u5212\u7EBF\u3001\u8FDE\u5B57\u7B26\u7EC4\u6210\uFF0C\u957F\u5EA6 6-64",wroteContext:!1});let s=D(e),B=s?.businessName===o,g=d??
(s&&B?s.runId:C()),R=d?"requested":s&&B?"resumed":"generated",b=!!(s&&s.runId===g),h=b&&s&&s.businessName!==o?[...new Set([...s.previousBusinessNames??[],s.businessName])]:b&&s?s.previousBusinessNames??
[]:[],m=typeof t.sessionID=="string"&&t.sessionID.trim()?t.sessionID.trim():null,v={runId:g,businessName:o,parentSessionId:m,parentSessionIdSource:m?"tool-context":"unavailable",createdAt:b&&s?s.createdAt:
x(),updatedAt:x(),previousBusinessNames:h};M(e,v),$(e,{type:"run.start",refs:["run.json","inputs/context.json"],detail:{runIdSource:R,businessName:o,parentSessionId:m}});let N=r?q.readFileSync(a,"utf8"):
"",j=N.replace(/\r\n?/g,`
`).split(`
`).map(l=>I(l)).filter(l=>l!==null),w=F.filter(l=>j.some(Q=>Q.includes(l.match))).map(l=>l.id),T=Y(N),S=ee(n.requestText);te(e);let u={runId:g,runIdSource:R,projectRoot:e,host:E(),procsRoot:P(e),runRoot:_(
e,g),parentSessionId:m,parentSessionIdSource:v.parentSessionIdSource,previousBusinessNames:h,businessName:o,targetFile:`${k}/${o}_\u5F00\u53D1\u9700\u6C42.md`,exists:r,extractedAt:x(),requestText:S.text,
requestTextTruncated:S.truncated,titleTree:j,chaptersPresent:w,existingMetricNames:T,sizeBytes:Buffer.byteLength(N,"utf8")};return A(c(e,"context.json"),u),H(e),O(e,{resetFinalize:!0}),W({runId:u.runId,
runIdSource:R,projectRoot:u.projectRoot,host:u.host,procsRoot:u.procsRoot,runRoot:u.runRoot,contextPath:c(e,"context.json"),inventoryPath:c(e,"data-inventory.json"),goalSelectionPath:c(e,"goal-selecti\
on.json"),budgetPath:c(e,"budget.json"),statePath:c(e,"state.json"),parentSessionId:m,parentSessionIdSource:u.parentSessionIdSource,previousBusinessNames:h,businessName:u.businessName,targetFile:u.targetFile,
exists:r,chaptersPresent:w,existingMetricCount:T.length,existingMetricNames:T.slice(0,50),hasRequestText:!!S.text,requestTextTruncated:S.truncated,titleTree:j.slice(0,40),budget:U(e),note:r?"\u76EE\u6807\u6587\u6863\u5DF2\u5B58\u5728\uFF1AS\
3 \u5C06\u6309\u7AE0\u8282\u589E\u91CF\u5408\u5E76\uFF0C\u540C\u540D\u6307\u6807\u4E0D\u8986\u76D6\uFF0C\u51B2\u7A81\u4F1A\u5728 finalize-doc \u62A5\u51FA\u3002":"\u76EE\u6807\u6587\u6863\u4E0D\u5B58\u5728\uFF1AS3 \u5C06\u65B0\u5EFA\u6587\u6863\u3002"})}};export{fe as default};
