import{a as te,c as w,d as se,e as S,f as B,g as I,h as L}from"./chunks/chunk-ENDGGO2B.js";import{A as E,C as Z,D as ee,F as ne,d as j,e as U,g as A,i as x,j as T,k as K,m as q,n as W,p as C,r as k,t as X,
z as F}from"./chunks/chunk-C77PP5RQ.js";import{a as O}from"./chunks/chunk-F37YRT4G.js";import{a as p,c as _,d as Q,e as V,f as Y,g as M}from"./chunks/chunk-DKFC3HHI.js";import J from"node:fs";var de="E19_DELIVERY_INCOMPLETE";function f(s,e){return{code:de,chapter:s,message:e}}p(f,"issue");function ie(s,e,t){let n=[],i=e.name||e.shortName||"(\u672A\u547D\u540D)";return e.name?.trim()||n.push(
f(t,`${s}\u300C${i}\u300D\u7F3A\u5C11\u4E2D\u6587\u540D`)),e.shortName?.trim()?(T.test(e.shortName)||n.push(f(t,`${s}\u300C${i}\u300D\u77ED\u540D ${e.shortName} \u5FC5\u987B\u662F\u5C0F\u5199\u5B57\u6BCD\u5F00\u5934\u7684 snake_case`)),
e.shortName.length>q&&n.push(f(t,`${s}\u300C${i}\u300D\u77ED\u540D\u8D85\u8FC7 ${q} \u5B57\u7B26`))):n.push(f(t,`${s}\u300C${i}\u300D\u7F3A\u5C11\u82F1\u6587\u77ED\u540D shortName`)),e.domainCode?.trim()?
K.test(e.domainCode)||n.push(f(t,`${s}\u300C${i}\u300D\u57DF\u7801 ${e.domainCode} \u5FC5\u987B\u662F\u5C0F\u5199\u82F1\u6587\u5B57\u6BCD/\u6570\u5B57`)):n.push(f(t,`${s}\u300C${i}\u300D\u7F3A\u5C11\u57DF\u7801 domainCode`)),
(!e.layer||!x.includes(e.layer))&&n.push(f(t,`${s}\u300C${i}\u300D\u5206\u5C42\u5FC5\u987B\u662F ${x.join("/")}`)),n}p(ie,"checkName");function H(s,e,t){let n=[],i=new Set;for(let u of e){let o=u.shortName?.
trim();o&&(i.has(o)&&n.push(f(t,`${s}\u77ED\u540D\u91CD\u590D\uFF1A${o}`)),i.add(o))}return n}p(H,"duplicateIssues");function re(s,e,t){let n=[],i=e[1]??{},u=e[2]??{},o=e[4]??{},l=e[5]??{},c=e[7]??{},
h=Array.isArray(e[3])?e[3]:[];i.requirementId?.trim()||n.push(f(1,"\u7F3A\u5C11\u9700\u6C42\u7F16\u53F7 requirementId")),i.dataOwner?.trim()||n.push(f(1,"\u7F3A\u5C11\u6570\u636E\u8D1F\u8D23\u4EBA dataOwner"));
let a=C(l);a||n.push(f(5,`\u5237\u65B0\u5468\u671F\u65E0\u6CD5\u5F52\u4E00\u5316\uFF1B\u5FC5\u987B\u4ECE ${W.map(d=>d.label).join("/")} \u4E2D\u9009\u62E9`));let $=Array.isArray(o.deliveryObjects)?o.deliveryObjects:
[];$.length===0&&n.push(f(4,"\u7F3A\u5C11\u4EA4\u4ED8\u5BF9\u8C61 deliveryObjects\uFF08\u8868\u77ED\u540D/\u57DF\u7801/\u5206\u5C42\uFF09"));for(let d of $)n.push(...ie("\u4EA4\u4ED8\u5BF9\u8C61",d,4));
n.push(...H("\u4EA4\u4ED8\u5BF9\u8C61",$,4));let b=Array.isArray(u.deliveryDimensions)?u.deliveryDimensions:[];b.length===0&&n.push(f(2,"\u7F3A\u5C11\u7EF4\u5EA6\u4EA4\u4ED8\u79CD\u5B50 deliveryDimensions\uFF08\u7EF4\u5EA6\u82F1\u6587\u77ED\u540D\uFF09"));
for(let d of b){let r=String(d?.name??d?.shortName??"(\u672A\u547D\u540D)").trim();String(d?.name??"").trim()||n.push(f(2,`\u7EF4\u5EA6\u300C${r}\u300D\u7F3A\u5C11\u4E2D\u6587\u540D`)),String(d?.shortName??
"").trim()?T.test(d.shortName)||n.push(f(2,`\u7EF4\u5EA6\u300C${r}\u300D\u77ED\u540D ${d.shortName} \u5FC5\u987B\u662F\u5C0F\u5199\u5B57\u6BCD\u5F00\u5934\u7684 snake_case`)):n.push(f(2,`\u7EF4\u5EA6\u300C${r}\
\u300D\u7F3A\u5C11\u82F1\u6587\u77ED\u540D shortName`))}n.push(...H("\u7EF4\u5EA6",b,2)),h.length===0&&n.push(f(3,"\u7B2C 3 \u7AE0\u6307\u6807\u4E3A\u7A7A\uFF0C\u65E0\u6CD5\u751F\u6210\u4EA4\u4ED8\u6620\u5C04"));
let m=[];for(let d of h){let r=String(d?.name??"").trim(),g=d?.delivery;if(!g){n.push(f(3,`\u6307\u6807\u300C${r||"(\u672A\u547D\u540D)"}\u300D\u7F3A\u5C11 delivery\uFF08shortName/domainCode/layer \u53CA\u516C\u5F0F/\u5355\u4F4D/\u7CBE\u5EA6/\u7A7A\u503C/\u53BB\u91CD/\u65F6\u95F4\u5B57\u6BB5/SL\
A/\u8D1F\u8D23\u4EBA\uFF09`));continue}let R={name:r,shortName:String(g.shortName??"").trim(),domainCode:String(g.domainCode??"").trim(),layer:String(g.layer??"").trim(),formula:String(g.formula??"").
trim(),unit:String(g.unit??"").trim(),precision:Number(g.precision),nullHandling:String(g.nullHandling??"").trim(),dedupRule:String(g.dedupRule??"").trim(),timeField:String(g.timeField??"").trim(),sla:String(
g.sla??"").trim(),owner:String(g.owner??"").trim(),filter:String(d?.filter??"").trim(),scenario:String(d?.scenario??"").trim()};n.push(...ie("\u6307\u6807",R,3));for(let[G,me]of[["formula","\u516C\u5F0F"],
["unit","\u5355\u4F4D"],["dedupRule","\u53BB\u91CD\u89C4\u5219"],["timeField","\u65F6\u95F4\u5B57\u6BB5"],["sla","SLA"],["owner","\u8D1F\u8D23\u4EBA"],["scenario","\u5E94\u7528\u573A\u666F"]])R[G]||n.
push(f(3,`\u6307\u6807\u300C${r||"(\u672A\u547D\u540D)"}\u300D\u7F3A\u5C11 ${me}\uFF08${G}\uFF09`));(!Number.isInteger(R.precision)||R.precision<0||R.precision>6)&&n.push(f(3,`\u6307\u6807\u300C${r||"\
(\u672A\u547D\u540D)"}\u300Dprecision \u5FC5\u987B\u662F 0~6 \u7684\u6574\u6570`)),["zero","exclude","keep_null"].includes(R.nullHandling)||n.push(f(3,`\u6307\u6807\u300C${r||"(\u672A\u547D\u540D)"}\u300Dn\
ullHandling \u5FC5\u987B\u662F zero/exclude/keep_null`)),/\bdw\.[a-z]/.test(R.formula)&&n.push(f(3,`\u6307\u6807\u300C${r||"(\u672A\u547D\u540D)"}\u300D\u516C\u5F0F\u4E0D\u5F97\u51FA\u73B0 FQN`)),m.push(
R)}n.push(...H("\u6307\u6807",m,3));let y=[],D=Array.isArray(c.rules)?c.rules:[];for(let d of D){let r=k(d?.ruleType);if(!r){n.push(f(7,`\u8D28\u91CF\u89C4\u5219\u7C7B\u578B\u300C${d?.ruleType??"(\u7A7A)"}\
\u300D\u4E0D\u5728\u7EDF\u4E00\u8BCD\u8868\u5185`));continue}y.push({type:r.code,label:r.label,dwRuleType:r.dwRuleType,lossy:r.lossy})}return n.length>0||!a?{map:null,issues:n}:{map:{version:1,businessName:s,
requirementId:String(i.requirementId).trim(),owner:String(i.dataOwner).trim(),sourceDoc:`docs/${s}_\u5F00\u53D1\u9700\u6C42.md`,generatedAt:t,refresh:{frequency:a.code,label:a.label,sync:a.sync,window:a.
window,latestAvailableTime:String(l.latestAvailableTime??"").trim(),historyBackfill:String(l.historyBackfill??"").trim()},qualityRules:y,businessObjects:$,metrics:m,dimensions:b.map(d=>({name:String(d.
name).trim(),shortName:String(d.shortName).trim()}))},issues:[]}}p(re,"buildDeliveryMap");var N=class extends Error{static{p(this,"RenderError")}constructor(e){super(e),this.name="RenderError"}},fe=/\||[\r\n]/;function v(s,e){let t=s==null?"":String(s);if(fe.test(t))throw new N(`${e} \u542B\u7AD6\u7EBF\u6216\u6362\
\u884C\uFF0C\u62D2\u7EDD\u6E32\u67D3\uFF08\u8BF7\u4FEE\u6B63\u7ED3\u6784\u5316\u8F93\u5165\u540E\u518D\u63D0\u4EA4\uFF09`);return t}p(v,"assertCellSafe");function ge(s){return`## ${s}. ${U(s).title}`}p(ge,"chapterHeading");function P(s){return s.map(e=>`- ${e}`).join(`
`)}p(P,"bullets");function pe(s){let e=`| ${A.join(" | ")} |`,t=`|${A.map(()=>"----------").join("|")}|`,n=s.map((i,u)=>{let o=`\u7B2C ${u+1} \u6761\u6307\u6807`;return`| ${[v(i.name,`${o}\u300C\u6307\u6807\u540D\u79F0\u300D`),
v(i.domain,`${o}\u300C\u4E3B\u9898\u57DF\u300D`),v(i.definition,`${o}\u300C\u4E1A\u52A1\u5B9A\u4E49\u300D`),v(X.map(c=>i.caliber?.[c.key]).join("\uFF1B"),`${o}\u300C\u8BA1\u7B97\u53E3\u5F84\u300D`),v(
i.filter??"",`${o}\u300C\u8FC7\u6EE4\u6761\u4EF6\u300D`),v(i.dimensions,`${o}\u300C\u4E0B\u94BB\u7EF4\u5EA6\u300D`),v(i.scenario,`${o}\u300C\u5E94\u7528\u573A\u666F\u300D`)].join(" | ")} |`});return[e,
t,...n].join(`
`)}p(pe,"renderMetrics");function he(s,e){switch(s){case 1:return[`**\u9700\u6C42\u7F16\u53F7**\uFF1A${e.requirementId}`,`**\u6570\u636E\u8D1F\u8D23\u4EBA**\uFF1A${e.dataOwner}`,"",`**\u4E1A\u52A1\u76EE\u6807**\uFF1A${e.
businessGoal}`,"","**\u4F7F\u7528\u5BF9\u8C61**\uFF1A",P(e.audiences??[]),"","**\u51B3\u7B56\u573A\u666F**\uFF1A",P(e.decisionScenes??[]),"",`**\u671F\u671B\u4EF7\u503C**\uFF1A${e.expectedValue}`].join(
`
`);case 2:return(e.scenes??[]).map((t,n)=>[`### \u573A\u666F ${n+1}\uFF1A${t.name}`,`- \u5206\u6790\u76EE\u7684\uFF1A${t.purpose}`,`- \u5206\u6790\u7EF4\u5EA6\uFF1A${(t.dimensions??[]).join("\u3001")}`,
`- \u671F\u671B\u7C92\u5EA6\uFF1A${t.granularity}`].join(`
`)).join(`

`);case 3:return pe(e);case 4:return[`**\u6570\u636E\u65F6\u95F4\u8303\u56F4**\uFF1A${e.timeRange}`,"","**\u6E90\u7CFB\u7EDF\u4E0E\u4E1A\u52A1\u5BF9\u8C61**\uFF1A",(e.sourceSystems??[]).map(t=>`- \u6E90\u7CFB\u7EDF\uFF1A${t.
name}\uFF1B\u4E1A\u52A1\u5BF9\u8C61\uFF1A${t.businessObject}\uFF1B\u67E5\u8BC1\u4F9D\u636E\uFF1A${t.verification}`).join(`
`),"","**\u52A0\u5DE5\u903B\u8F91**\uFF1A",(e.processingSteps??[]).map((t,n)=>`${n+1}. ${t}`).join(`
`)].join(`
`);case 5:return[`**\u66F4\u65B0\u9891\u7387**\uFF1A${C(e)?.label??e.updateFrequency}`,`**\u6700\u665A\u53EF\u7528\u65F6\u95F4**\uFF1A${e.latestAvailableTime}`,`**\u5386\u53F2\u56DE\u6EAF\u8303\u56F4**\uFF1A${e.
historyBackfill}`].join(`
`);case 6:return(e.outputs??[]).map(t=>`- \u8F93\u51FA\u65B9\u5F0F\uFF1A${t.type}\uFF1B\u4F7F\u7528\u65B9\uFF1A${t.consumer}\uFF1B\u8BBF\u95EE\u65B9\u5F0F\uFF1A${t.access}`).join(`
`);case 7:return(e.rules??[]).map(t=>`- \u89C4\u5219\u7C7B\u578B\uFF1A${k(t.ruleType)?.label??t.ruleType}\uFF1B\u8BF4\u660E\uFF1A${t.description}\uFF1B\u53EF\u63A5\u53D7\u504F\u5DEE\uFF1A${t.tolerance}`).
join(`
`);case 8:return[`**\u4F18\u5148\u7EA7**\uFF1A${e.priority}`,"","**\u9A8C\u6536\u6807\u51C6**\uFF1A",P(e.criteria??[])].join(`
`);case 9:{let t=e.questions??[];return t.length?t.map(n=>`- \u95EE\u9898\uFF1A${n.question}\uFF1B\u5F71\u54CD\uFF1A${n.impact}`).join(`
`):"- \u6682\u65E0"}default:throw new N(`\u672A\u77E5\u7AE0\u8282\uFF1A${s}`)}}p(he,"renderBody");function ye(s,e){return`${ge(s)}

${he(s,e)}
`}p(ye,"renderChapter");function ue(s,e){let t=j.map(n=>{let i=e[n.id];if(i===void 0)throw new N(`\u7B2C ${n.id} \u7AE0\u7F3A\u5C11\u7ED3\u6784\u5316\u6570\u636E\uFF0C\u65E0\u6CD5\u6E32\u67D3`);return ye(
n.id,i)});return[`# ${s} \u5F00\u53D1\u9700\u6C42`,"",...t].join(`
`)}p(ue,"renderDocument");function oe(s){let e=s.replace(/\r\n?/g,`
`).split(`
`),t=[],n=[],i=null;for(let u of e){let o=/^##(?!#)\s+(.*\S)\s*$/.exec(u);if(o){let l=o[1].replace(/^\d+\s*[.、)．]\s*/,"").trim(),c=j.find(h=>l.includes(h.match));i={id:c?c.id:null,heading:u,lines:[]},
n.push(i);continue}i?i.lines.push(u):t.push(u)}return{preamble:t,sections:n}}p(oe,"splitSections");function $e(s){return se(s)}p($e,"splitRowText");function be(s,e){let t=[],n=s.map((m,y)=>/^\s*\|/.test(
m)?y:-1).filter(m=>m>=0);if(n.length<3)return{lines:e,conflicts:t};let i=n[0],u=n[n.length-1],o=s.slice(0,i),l=s.slice(u+1),c=s.slice(i,i+2),h=ce(s.slice(i+2,u+1)),a=new Map;for(let m of h)m[0]&&a.set(
m[0],m);let $=ce(e.filter(m=>/^\s*\|/.test(m)).slice(2));for(let m of $){let y=m[0];if(!y)continue;let D=a.get(y);if(!D){h.push(m),a.set(y,m);continue}w(D.join("|"))!==w(m.join("|"))&&t.push({chapter:3,
kind:"metric",key:y,existing:D.join(" | "),incoming:m.join(" | ")})}let b=[...c,...h.map(m=>`| ${m.join(" | ")} |`)];return{lines:[...o,...b,...l],conflicts:t}}p(be,"mergeMetricTable");function ce(s){
return s.filter(e=>e.trim().length>0).map($e)}p(ce,"objectRows");function Se(s,e,t){let n=[];if(s===2){let o=[...e],l=new Map;for(let c of le(e))l.set(w(c[0]??""),c);for(let c of le(t)){let h=w(c[0]??
"");if(!h)continue;let a=l.get(h);if(a){w(a.join(" "))!==w(c.join(" "))&&n.push({chapter:s,kind:"scene",key:c[0],existing:a[0],incoming:c[0]});continue}l.set(h,c),o.push("",...c)}return{lines:S(o),conflicts:n}}
let i=new Set(e.map(w).filter(Boolean)),u=[...e];for(let o of t){let l=w(o);if(!l||i.has(l))continue;let c=/^\*\*([^*]+)\*\*：(.+)$/.exec(l);if(c){let h=e.find(a=>w(a).startsWith(`**${c[1]}**\uFF1A`));
if(h){n.push({chapter:s,kind:"scalar",key:c[1],existing:h,incoming:o.trim()});continue}}i.add(l),u.push(o)}return{lines:S(u),conflicts:n}}p(Se,"mergeByLines");function le(s){let e=[],t=null;for(let n of s){
if(/^###\s+/.test(n)){t&&e.push(t),t=[n];continue}t&&t.push(n)}return t&&e.push(t),e.map(n=>S(n))}p(le,"blockSplit");function ae(s,e){if(!s.trim())return{content:e,mode:"created",conflicts:[]};let t=oe(
s),n=oe(e),i=[],u=[...S(t.preamble)];for(let o of j){let l=t.sections.find(b=>b.id===o.id),c=n.sections.find(b=>b.id===o.id);if(!l&&!c)continue;if(!l&&c){u.push("",c.heading,...S(c.lines));continue}if(l&&
!c){u.push("",l.heading,...S(l.lines));continue}let h=S(l.lines),a=S(c.lines),$=o.id===3?be(h,a):Se(o.id,h,a);i.push(...$.conflicts),u.push("",l.heading,...S($.lines))}for(let o of t.sections)o.id===null&&
u.push("",o.heading,...S(o.lines));return{content:`${S(u).join(`
`)}
`,mode:"merged",conflicts:i}}p(ae,"mergeDocs");var He={description:"S3 \u6536\u53E3\uFF08R16\uFF09\uFF1A\u628A .work/sec1~sec9 \u6E32\u67D3\u4E3A\u9700\u6C42\u6587\u6863\uFF0C\u8DD1 Markdown \u6821\u9A8C R01\u2013R07/R10/R15\uFF0C\u68C0\u67E5 A/B \u4E0E C \u7C7B\u7ED3\u8BBA\uFF0C\u589E\u91CF\u5408\u5E76\u540E\u539F\u5B50\u5199\u76D8\u3002\u4EFB\u4E00\u95E8\u7981\u4E0D\u8FC7\u5219\u4E0D\u5199\u76D8\u5E76\u8FD4\u56DE\u963B\u65AD\u539F\u56E0\u3002",
args:{businessName:O.string().min(1),confirmed:O.boolean().optional().describe("\u4EC5\u5728\u7528\u6237\u660E\u786E\u575A\u6301\u300C\u5C31\u7528\u8FD9\u4E2A\u540D\u5B57\u300D\u65F6\u4F20 true\uFF0C\u8DF3\u8FC7\u4E1A\u52A1\u540D\u79F0\u6821\u9A8C\uFF1B\u4E0D\u8981\u81EA\u884C\u4F20 true"),
dryRun:O.boolean().optional().describe("\u4EC5\u6E32\u67D3\u4E0E\u6821\u9A8C\uFF0C\u4E0D\u5199\u76D8")},async execute(s,e){let t=e.directory,n=F("R16"),i=[],u=Z(t,s.businessName),o=J.existsSync(u)?J.readFileSync(
u,"utf8"):"";if(!o){let r=te(s.businessName,{confirmed:s.confirmed});if(!r.ok)return JSON.stringify({ok:!1,rule:n.id,code:r.code,blocking:[{code:r.code,message:r.reason}],hint:r.hint,wrote:!1,message:"\
\u672A\u5199\u76D8\uFF1A\u4F20\u5165\u7684\u4E0D\u662F\u4E1A\u52A1\u540D\u79F0\uFF0C\u6309 hint \u5904\u7406\uFF0C\u4E0D\u8981\u91CD\u8BD5\u3002"})}let l=ne(t),c=j.filter(r=>l[r.id]===void 0).map(r=>r.
id);if(c.length)return JSON.stringify({ok:!1,rule:n.id,code:n.code,blocking:[{code:"E16_SECTION_MISSING",message:`\u7F3A\u5C11\u7AE0\u8282\u7ED3\u6784\u5316\u6570\u636E\uFF1A${c.join(",")}`}],wrote:!1});
let h=ue(s.businessName,l),a=re(s.businessName,l,M());a.issues.length&&i.push({code:F("R19").code,message:`\u4EA4\u4ED8\u6620\u5C04\u4E0D\u5B8C\u6574\uFF08${a.issues.length} \u9879\uFF09\uFF1A${a.issues.
slice(0,8).map(r=>`\u7B2C${r.chapter}\u7AE0 ${r.message}`).join(" / ")}`});let $=B(h);L($)&&i.push({code:"E16_MD_INVALID",message:`Markdown \u6821\u9A8C\u672A\u901A\u8FC7\uFF1A${I($).join(" / ")}`});let b=_(
E(t,"logic-errors.json"));if(!b)i.push({code:"E16_LOGIC_MISSING",message:"\u7F3A\u5C11 .work/logic-errors.json\uFF0C\u8BF7\u5148\u8DD1 check-logic-graph"});else{let r=b.issues.filter(g=>g.severity==="\
error");r.length&&i.push({code:"E16_LOGIC_BLOCKED",message:`\u5B58\u5728 ${r.length} \u6761 error \u7EA7\u903B\u8F91\u95EE\u9898\uFF1A${r.slice(0,5).map(g=>`${g.code}@\u7B2C${g.chapter}\u7AE0`).join("\
,")}`})}let m=_(E(t,"review.json"));if(m){let r=m.findings.filter(g=>g.status==="open"&&g.severity==="blocker");r.length&&i.push({code:"E16_REVIEW_BLOCKED",message:`\u5B58\u5728 ${r.length} \u6761\u672A\u5904\u7406\u7684 bloc\
ker \u7EA7\u5BA1\u67E5\u7ED3\u8BBA\uFF1A${r.slice(0,5).map(g=>g.id).join(",")}`})}let y=ae(o,h);if(y.conflicts.length&&i.push({code:"E16_MERGE_CONFLICT",message:`\u4E0E\u76EE\u6807\u6587\u6863\u51B2\u7A81 ${y.
conflicts.length} \u5904\uFF08\u4E0D\u8986\u76D6\u5DF2\u6709\u5185\u5BB9\uFF09\uFF1A${y.conflicts.slice(0,5).map(r=>`\u7B2C${r.chapter}\u7AE0/${r.key}`).join(",")}`}),i.length)return JSON.stringify({ok:!1,
rule:n.id,code:n.code,blocking:i,conflicts:y.conflicts,mdIssues:I($),wrote:!1,message:"\u672A\u5199\u76D8\u3002\u6309 blocking \u9010\u6761\u4FEE\u6B63\u540E\u91CD\u65B0\u8C03\u7528 finalize-doc\u3002"});
if(s.dryRun)return JSON.stringify({ok:!0,dryRun:!0,mode:y.mode,bytes:Buffer.byteLength(y.content,"utf8"),mdIssues:I($),wrote:!1});V(u,y.content);let D=B(J.readFileSync(u,"utf8"));if(L(D))return i.push(
{code:"E16_POSTCHECK_FAILED",message:`\u843D\u76D8\u540E\u56DE\u8BFB\u6821\u9A8C\u5931\u8D25\uFF1A${I(D).join(" / ")}`}),JSON.stringify({ok:!1,rule:n.id,code:n.code,blocking:i,wrote:!0,target:u});let z=ee(
t,s.businessName);a.map&&Q(z,a.map);let d=E(t,"context.json");return Y(d,r=>({...r??{},businessName:s.businessName,finalizedAt:M(),docBytes:Buffer.byteLength(y.content,"utf8"),metricCount:Array.isArray(
l[3])?l[3].length:0,deliveryFile:a.map?`docs/${s.businessName}_\u4EA4\u4ED8\u6620\u5C04.json`:null})),JSON.stringify({ok:!0,mode:y.mode,target:`docs/${s.businessName}_\u5F00\u53D1\u9700\u6C42.md`,delivery:a.
map?`docs/${s.businessName}_\u4EA4\u4ED8\u6620\u5C04.json`:null,bytes:Buffer.byteLength(y.content,"utf8"),wrote:!0,message:y.mode==="created"?"\u6587\u6863\u5DF2\u521B\u5EFA\u3002":"\u6587\u6863\u5DF2\u589E\u91CF\u5408\u5E76\uFF0C\u5DF2\u6709\u5185\u5BB9\u672A\u88AB\u8986\u76D6\u3002"})}};export{He as default};
