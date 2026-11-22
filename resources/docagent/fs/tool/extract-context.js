import{a as L,c as w}from"./chunks/chunk-BM7ZFNR6.js";import{e as $,g as z}from"./chunks/chunk-CSSBKQCN.js";import{a as O,b as g}from"./chunks/chunk-SVZXEIKT.js";import{F as v,G as F,J as q,K as C,L as D,
M,O as P,b as E,e as S,f as _,i as j}from"./chunks/chunk-4MMSDE53.js";import"./chunks/chunk-FLGMDLFR.js";import{a as f}from"./chunks/chunk-RQNZHQE3.js";import{a as m}from"./chunks/chunk-X6B6YRKW.js";import y from"node:fs";import H from"node:path";function J(t){return t.trim().replace(/^\|/,"").replace(/\|$/,"").split("|").map(e=>e.trim())}m(J,"columnCells");function K(t){let e=t.replace(/\r\n?/g,`
`).split(`
`),r=e.findIndex(u=>{let o=g(u);return o!==null&&o.includes("\u6570\u636E\u6307\u6807")});if(r===-1)return[];let i=[],s=0;for(let u=r+1;u<e.length&&g(e[u])===null;u++){if(!/^\s*\|/.test(e[u])||(s+=1,s<=
2))continue;let o=J(e[u]);o[0]&&i.push(o[0])}return i}m(K,"existingMetricNames");var U=4e3,Q=["data-inventory.json","goals.json","goal-selection.json"];function V(t){let e=(t??"").replace(/\r\n?/g,`
`).trim();return e?e.length<=U?{text:e,truncated:!1}:{text:`${e.slice(0,U)}
\u2026\uFF08\u5DF2\u622A\u65AD\uFF09`,truncated:!0}:{text:"",truncated:!1}}m(V,"normalizeRequestText");function G(t){for(let e of Q)y.rmSync(q(t,e),{force:!0})}m(G,"clearStaleWorkFiles");var ae={description:"\
S0 \u4E0A\u4E0B\u6587\u62BD\u53D6\uFF1A\u8BFB\u53D6\u76EE\u6807\u9700\u6C42\u6587\u6863\uFF08\u82E5\u5B58\u5728\uFF09\uFF0C\u8F93\u51FA\u6807\u9898\u6811\u3001\u5DF2\u6709\u6307\u6807\u540D\u3001\u5DF2\u5B58\u5728\u7AE0\u8282\u3001\u9700\u6C42\u63CF\u8FF0\u5230 .work/context.json\uFF1B\u540C\u65F6\u6E05\u7406\u4E0A\u4E00\u8F6E\u7684\u63A8\u65AD\u4EA7\u7269\u3002\u8FD4\u56DE\u6458\u8981\u800C\u975E\u6B63\u6587\u3002",
args:{businessName:f.string().min(1).describe("\u4E1A\u52A1\u540D\u79F0\uFF0C\u7528\u4E8E\u62FC docs/{\u4E1A\u52A1\u540D\u79F0}_\u5F00\u53D1\u9700\u6C42.md"),requestText:f.string().optional().describe(
"\u7528\u6237\u7684\u9700\u6C42\u63CF\u8FF0\u539F\u6587\uFF08\u4E1A\u52A1\u540D\u4E4B\u540E\u7684\u5168\u90E8\u5185\u5BB9\uFF09\uFF0C\u53EF\u4E3A\u7A7A\uFF1B\u5199\u5165 context.json \u4F9B S1 \u5F15\u7528"),
confirmed:f.boolean().optional().describe("\u4EC5\u5728\u7528\u6237\u660E\u786E\u575A\u6301\u300C\u5C31\u7528\u8FD9\u4E2A\u540D\u5B57\u300D\u65F6\u4F20 true\uFF0C\u8DF3\u8FC7\u4E1A\u52A1\u540D\u79F0\u6821\u9A8C\uFF1B\u4E0D\u8981\u81EA\u884C\u4F20 true"),
runId:f.string().optional().describe("\u7EED\u8DD1\u6216\u4E1A\u52A1\u6539\u540D\u65F6\u663E\u5F0F\u4F20\u5165 .work/run.json \u91CC\u7684 runId\uFF1B\u4E0D\u4F20\u5219\u6309\u4E1A\u52A1\u540D\u5339\u914D\u65E7 run \u6216\u65B0\u5EFA")},
async execute(t,e){let r=e.directory,i=O(t.businessName,{confirmed:t.confirmed}),s=i.ok?i.name:t.businessName.trim(),u=P(r,s),o=y.existsSync(u),W=o&&H.basename(s)===s&&!s.includes("..");if(!i.ok&&!W)return w(
i.code,i.reason,{businessName:t.businessName,reason:i.reason,hint:i.hint,wroteContext:!1});let c=t.runId?.trim();if(c&&!v(c))return w("E00_BUSINESS_NAME_INVALID",`runId \u975E\u6CD5\uFF1A${c}`,{runId:c,
reason:"runId \u53EA\u80FD\u7531\u5B57\u6BCD\u3001\u6570\u5B57\u3001\u4E0B\u5212\u7EBF\u3001\u8FDE\u5B57\u7B26\u7EC4\u6210\uFF0C\u957F\u5EA6 6-64",wroteContext:!1});let n=C(r),B=n?.businessName===s,x=c??
(n&&B?n.runId:F()),I=c?"requested":n&&B?"resumed":"generated",b=!!(n&&n.runId===x),N=b&&n&&n.businessName!==s?[...new Set([...n.previousBusinessNames??[],n.businessName])]:b&&n?n.previousBusinessNames??
[]:[],d=typeof e.sessionID=="string"&&e.sessionID.trim()?e.sessionID.trim():null,k={runId:x,businessName:s,parentSessionId:d,parentSessionIdSource:d?"tool-context":"unavailable",createdAt:b&&n?n.createdAt:
S(),updatedAt:S(),previousBusinessNames:N};D(r,k),M(r,{type:"run.start",refs:["run.json","inputs/context.json"],detail:{runIdSource:I,businessName:s,parentSessionId:d}});let R=o?y.readFileSync(u,"utf8"):
"",T=R.replace(/\r\n?/g,`
`).split(`
`).map(a=>g(a)).filter(a=>a!==null),A=j.filter(a=>T.some(X=>X.includes(a.match))).map(a=>a.id),h=K(R),p=V(t.requestText);G(r);let l={runId:x,runIdSource:I,parentSessionId:d,parentSessionIdSource:k.parentSessionIdSource,
previousBusinessNames:N,businessName:s,targetFile:`${_}/${s}_\u5F00\u53D1\u9700\u6C42.md`,exists:o,extractedAt:S(),requestText:p.text,requestTextTruncated:p.truncated,titleTree:T,chaptersPresent:A,existingMetricNames:h,
sizeBytes:Buffer.byteLength(R,"utf8")};return E(q(r,"context.json"),l),$(r),L({runId:l.runId,runIdSource:I,parentSessionId:d,parentSessionIdSource:l.parentSessionIdSource,previousBusinessNames:N,businessName:l.
businessName,targetFile:l.targetFile,exists:o,chaptersPresent:A,existingMetricCount:h.length,existingMetricNames:h.slice(0,50),hasRequestText:!!p.text,requestTextTruncated:p.truncated,titleTree:T.slice(
0,40),budget:z(r),note:o?"\u76EE\u6807\u6587\u6863\u5DF2\u5B58\u5728\uFF1AS3 \u5C06\u6309\u7AE0\u8282\u589E\u91CF\u5408\u5E76\uFF0C\u540C\u540D\u6307\u6807\u4E0D\u8986\u76D6\uFF0C\u51B2\u7A81\u4F1A\u5728 finalize-doc \u62A5\u51FA\u3002":
"\u76EE\u6807\u6587\u6863\u4E0D\u5B58\u5728\uFF1AS3 \u5C06\u65B0\u5EFA\u6587\u6863\u3002"})}};export{ae as default};
