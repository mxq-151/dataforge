import{a as ie}from"./chunks/chunk-VC7GHQFE.js";import{a as re,c as w,d as se,e as R,f as L,g as I,h as H}from"./chunks/chunk-2Y5TGUQE.js";import{a as te}from"./chunks/chunk-HOCKQ5EZ.js";import{B as X,H as B,
M as E,R as Z,S as ee,V as ne,a as M,b as Q,c as V,d as Y,e as A,l as j,m as U,o as x,q as T,r as q,s as K,u as F,v as W,x as C,z as k}from"./chunks/chunk-GEAEPGB3.js";import{a as O}from"./chunks/chunk-RQNZHQE3.js";
import{a as p}from"./chunks/chunk-X6B6YRKW.js";import J from"node:fs";var ge="E19_DELIVERY_INCOMPLETE";function f(r,e){return{code:ge,chapter:r,message:e}}p(f,"issue");function oe(r,e,t){let n=[],s=e.name||e.shortName||"(\u672A\u547D\u540D)";return e.name?.trim()||n.push(
f(t,`${r}\u300C${s}\u300D\u7F3A\u5C11\u4E2D\u6587\u540D`)),e.shortName?.trim()?(q.test(e.shortName)||n.push(f(t,`${r}\u300C${s}\u300D\u77ED\u540D ${e.shortName} \u5FC5\u987B\u662F\u5C0F\u5199\u5B57\u6BCD\u5F00\u5934\u7684 snake_case`)),
e.shortName.length>F&&n.push(f(t,`${r}\u300C${s}\u300D\u77ED\u540D\u8D85\u8FC7 ${F} \u5B57\u7B26`))):n.push(f(t,`${r}\u300C${s}\u300D\u7F3A\u5C11\u82F1\u6587\u77ED\u540D shortName`)),e.domainCode?.trim()?
K.test(e.domainCode)||n.push(f(t,`${r}\u300C${s}\u300D\u57DF\u7801 ${e.domainCode} \u5FC5\u987B\u662F\u5C0F\u5199\u82F1\u6587\u5B57\u6BCD/\u6570\u5B57`)):n.push(f(t,`${r}\u300C${s}\u300D\u7F3A\u5C11\u57DF\u7801 domainCode`)),
(!e.layer||!T.includes(e.layer))&&n.push(f(t,`${r}\u300C${s}\u300D\u5206\u5C42\u5FC5\u987B\u662F ${T.join("/")}`)),n}p(oe,"checkName");function P(r,e,t){let n=[],s=new Set;for(let l of e){let o=l.shortName?.
trim();o&&(s.has(o)&&n.push(f(t,`${r}\u77ED\u540D\u91CD\u590D\uFF1A${o}`)),s.add(o))}return n}p(P,"duplicateIssues");function ce(r,e,t){let n=[],s=e[1]??{},l=e[2]??{},o=e[4]??{},u=e[5]??{},c=e[7]??{},
h=Array.isArray(e[3])?e[3]:[];s.requirementId?.trim()||n.push(f(1,"\u7F3A\u5C11\u9700\u6C42\u7F16\u53F7 requirementId")),s.dataOwner?.trim()||n.push(f(1,"\u7F3A\u5C11\u6570\u636E\u8D1F\u8D23\u4EBA dataOwner"));
let a=C(u);a||n.push(f(5,`\u5237\u65B0\u5468\u671F\u65E0\u6CD5\u5F52\u4E00\u5316\uFF1B\u5FC5\u987B\u4ECE ${W.map(d=>d.label).join("/")} \u4E2D\u9009\u62E9`));let b=Array.isArray(o.deliveryObjects)?o.deliveryObjects:
[];b.length===0&&n.push(f(4,"\u7F3A\u5C11\u4EA4\u4ED8\u5BF9\u8C61 deliveryObjects\uFF08\u8868\u77ED\u540D/\u57DF\u7801/\u5206\u5C42\uFF09"));for(let d of b)n.push(...oe("\u4EA4\u4ED8\u5BF9\u8C61",d,4));
n.push(...P("\u4EA4\u4ED8\u5BF9\u8C61",b,4));let S=Array.isArray(l.deliveryDimensions)?l.deliveryDimensions:[];S.length===0&&n.push(f(2,"\u7F3A\u5C11\u7EF4\u5EA6\u4EA4\u4ED8\u79CD\u5B50 deliveryDimensions\uFF08\u7EF4\u5EA6\u82F1\u6587\u77ED\u540D\uFF09"));
for(let d of S){let y=String(d?.name??d?.shortName??"(\u672A\u547D\u540D)").trim();String(d?.name??"").trim()||n.push(f(2,`\u7EF4\u5EA6\u300C${y}\u300D\u7F3A\u5C11\u4E2D\u6587\u540D`)),String(d?.shortName??
"").trim()?q.test(d.shortName)||n.push(f(2,`\u7EF4\u5EA6\u300C${y}\u300D\u77ED\u540D ${d.shortName} \u5FC5\u987B\u662F\u5C0F\u5199\u5B57\u6BCD\u5F00\u5934\u7684 snake_case`)):n.push(f(2,`\u7EF4\u5EA6\u300C${y}\
\u300D\u7F3A\u5C11\u82F1\u6587\u77ED\u540D shortName`))}n.push(...P("\u7EF4\u5EA6",S,2)),h.length===0&&n.push(f(3,"\u7B2C 3 \u7AE0\u6307\u6807\u4E3A\u7A7A\uFF0C\u65E0\u6CD5\u751F\u6210\u4EA4\u4ED8\u6620\u5C04"));
let m=[];for(let d of h){let y=String(d?.name??"").trim(),i=d?.delivery;if(!i){n.push(f(3,`\u6307\u6807\u300C${y||"(\u672A\u547D\u540D)"}\u300D\u7F3A\u5C11 delivery\uFF08shortName/domainCode/layer \u53CA\u516C\u5F0F/\u5355\u4F4D/\u7CBE\u5EA6/\u7A7A\u503C/\u53BB\u91CD/\u65F6\u95F4\u5B57\u6BB5/SL\
A/\u8D1F\u8D23\u4EBA\uFF09`));continue}let $={name:y,shortName:String(i.shortName??"").trim(),domainCode:String(i.domainCode??"").trim(),layer:String(i.layer??"").trim(),formula:String(i.formula??"").
trim(),unit:String(i.unit??"").trim(),precision:Number(i.precision),nullHandling:String(i.nullHandling??"").trim(),dedupRule:String(i.dedupRule??"").trim(),timeField:String(i.timeField??"").trim(),sla:String(
i.sla??"").trim(),owner:String(i.owner??"").trim(),filter:String(d?.filter??"").trim(),scenario:String(d?.scenario??"").trim()};n.push(...oe("\u6307\u6807",$,3));for(let[G,fe]of[["formula","\u516C\u5F0F"],
["unit","\u5355\u4F4D"],["dedupRule","\u53BB\u91CD\u89C4\u5219"],["timeField","\u65F6\u95F4\u5B57\u6BB5"],["sla","SLA"],["owner","\u8D1F\u8D23\u4EBA"],["scenario","\u5E94\u7528\u573A\u666F"]])$[G]||n.
push(f(3,`\u6307\u6807\u300C${y||"(\u672A\u547D\u540D)"}\u300D\u7F3A\u5C11 ${fe}\uFF08${G}\uFF09`));(!Number.isInteger($.precision)||$.precision<0||$.precision>6)&&n.push(f(3,`\u6307\u6807\u300C${y||"\
(\u672A\u547D\u540D)"}\u300Dprecision \u5FC5\u987B\u662F 0~6 \u7684\u6574\u6570`)),["zero","exclude","keep_null"].includes($.nullHandling)||n.push(f(3,`\u6307\u6807\u300C${y||"(\u672A\u547D\u540D)"}\u300Dn\
ullHandling \u5FC5\u987B\u662F zero/exclude/keep_null`)),/\bdw\.[a-z]/.test($.formula)&&n.push(f(3,`\u6307\u6807\u300C${y||"(\u672A\u547D\u540D)"}\u300D\u516C\u5F0F\u4E0D\u5F97\u51FA\u73B0 FQN`)),m.push(
$)}n.push(...P("\u6307\u6807",m,3));let g=[],D=Array.isArray(c.rules)?c.rules:[];for(let d of D){let y=k(d?.ruleType);if(!y){n.push(f(7,`\u8D28\u91CF\u89C4\u5219\u7C7B\u578B\u300C${d?.ruleType??"(\u7A7A)"}\
\u300D\u4E0D\u5728\u7EDF\u4E00\u8BCD\u8868\u5185`));continue}g.push({type:y.code,label:y.label,dwRuleType:y.dwRuleType,lossy:y.lossy})}return n.length>0||!a?{map:null,issues:n}:{map:{version:1,businessName:r,
requirementId:String(s.requirementId).trim(),owner:String(s.dataOwner).trim(),sourceDoc:`docs/${r}_\u5F00\u53D1\u9700\u6C42.md`,generatedAt:t,refresh:{frequency:a.code,label:a.label,sync:a.sync,window:a.
window,latestAvailableTime:String(u.latestAvailableTime??"").trim(),historyBackfill:String(u.historyBackfill??"").trim()},qualityRules:g,businessObjects:b,metrics:m,dimensions:S.map(d=>({name:String(d.
name).trim(),shortName:String(d.shortName).trim()}))},issues:[]}}p(ce,"buildDeliveryMap");var N=class extends Error{static{p(this,"RenderError")}constructor(e){super(e),this.name="RenderError"}},pe=/\||[\r\n]/;function v(r,e){let t=r==null?"":String(r);if(pe.test(t))throw new N(`${e} \u542B\u7AD6\u7EBF\u6216\u6362\
\u884C\uFF0C\u62D2\u7EDD\u6E32\u67D3\uFF08\u8BF7\u4FEE\u6B63\u7ED3\u6784\u5316\u8F93\u5165\u540E\u518D\u63D0\u4EA4\uFF09`);return t}p(v,"assertCellSafe");function he(r){return`## ${r}. ${U(r).title}`}p(he,"chapterHeading");function z(r){return r.map(e=>`- ${e}`).join(`
`)}p(z,"bullets");function ye(r){let e=`| ${x.join(" | ")} |`,t=`|${x.map(()=>"----------").join("|")}|`,n=r.map((s,l)=>{let o=`\u7B2C ${l+1} \u6761\u6307\u6807`;return`| ${[v(s.name,`${o}\u300C\u6307\u6807\u540D\u79F0\u300D`),
v(s.domain,`${o}\u300C\u4E3B\u9898\u57DF\u300D`),v(s.definition,`${o}\u300C\u4E1A\u52A1\u5B9A\u4E49\u300D`),v(X.map(c=>s.caliber?.[c.key]).join("\uFF1B"),`${o}\u300C\u8BA1\u7B97\u53E3\u5F84\u300D`),v(
s.filter??"",`${o}\u300C\u8FC7\u6EE4\u6761\u4EF6\u300D`),v(s.dimensions,`${o}\u300C\u4E0B\u94BB\u7EF4\u5EA6\u300D`),v(s.scenario,`${o}\u300C\u5E94\u7528\u573A\u666F\u300D`)].join(" | ")} |`});return[e,
t,...n].join(`
`)}p(ye,"renderMetrics");function $e(r,e){switch(r){case 1:return[`**\u9700\u6C42\u7F16\u53F7**\uFF1A${e.requirementId}`,`**\u6570\u636E\u8D1F\u8D23\u4EBA**\uFF1A${e.dataOwner}`,"",`**\u4E1A\u52A1\u76EE\u6807**\uFF1A${e.
businessGoal}`,"","**\u4F7F\u7528\u5BF9\u8C61**\uFF1A",z(e.audiences??[]),"","**\u51B3\u7B56\u573A\u666F**\uFF1A",z(e.decisionScenes??[]),"",`**\u671F\u671B\u4EF7\u503C**\uFF1A${e.expectedValue}`].join(
`
`);case 2:return(e.scenes??[]).map((t,n)=>[`### \u573A\u666F ${n+1}\uFF1A${t.name}`,`- \u5206\u6790\u76EE\u7684\uFF1A${t.purpose}`,`- \u5206\u6790\u7EF4\u5EA6\uFF1A${(t.dimensions??[]).join("\u3001")}`,
`- \u671F\u671B\u7C92\u5EA6\uFF1A${t.granularity}`].join(`
`)).join(`

`);case 3:return ye(e);case 4:return[`**\u6570\u636E\u65F6\u95F4\u8303\u56F4**\uFF1A${e.timeRange}`,"","**\u6E90\u7CFB\u7EDF\u4E0E\u4E1A\u52A1\u5BF9\u8C61**\uFF1A",(e.sourceSystems??[]).map(t=>`- \u6E90\u7CFB\u7EDF\uFF1A${t.
name}\uFF1B\u4E1A\u52A1\u5BF9\u8C61\uFF1A${t.businessObject}\uFF1B\u67E5\u8BC1\u4F9D\u636E\uFF1A${t.verification}`).join(`
`),"","**\u52A0\u5DE5\u903B\u8F91**\uFF1A",(e.processingSteps??[]).map((t,n)=>`${n+1}. ${t}`).join(`
`)].join(`
`);case 5:return[`**\u66F4\u65B0\u9891\u7387**\uFF1A${C(e)?.label??e.updateFrequency}`,`**\u6700\u665A\u53EF\u7528\u65F6\u95F4**\uFF1A${e.latestAvailableTime}`,`**\u5386\u53F2\u56DE\u6EAF\u8303\u56F4**\uFF1A${e.
historyBackfill}`].join(`
`);case 6:return(e.outputs??[]).map(t=>`- \u8F93\u51FA\u65B9\u5F0F\uFF1A${t.type}\uFF1B\u4F7F\u7528\u65B9\uFF1A${t.consumer}\uFF1B\u8BBF\u95EE\u65B9\u5F0F\uFF1A${t.access}`).join(`
`);case 7:return(e.rules??[]).map(t=>`- \u89C4\u5219\u7C7B\u578B\uFF1A${k(t.ruleType)?.label??t.ruleType}\uFF1B\u8BF4\u660E\uFF1A${t.description}\uFF1B\u53EF\u63A5\u53D7\u504F\u5DEE\uFF1A${t.tolerance}`).
join(`
`);case 8:return[`**\u4F18\u5148\u7EA7**\uFF1A${e.priority}`,"","**\u9A8C\u6536\u6807\u51C6**\uFF1A",z(e.criteria??[])].join(`
`);case 9:{let t=e.questions??[];return t.length?t.map(n=>`- \u95EE\u9898\uFF1A${n.question}\uFF1B\u5F71\u54CD\uFF1A${n.impact}`).join(`
`):"- \u6682\u65E0"}default:throw new N(`\u672A\u77E5\u7AE0\u8282\uFF1A${r}`)}}p($e,"renderBody");function be(r,e){return`${he(r)}

${$e(r,e)}
`}p(be,"renderChapter");function me(r,e){let t=j.map(n=>{let s=e[n.id];if(s===void 0)throw new N(`\u7B2C ${n.id} \u7AE0\u7F3A\u5C11\u7ED3\u6784\u5316\u6570\u636E\uFF0C\u65E0\u6CD5\u6E32\u67D3`);return be(
n.id,s)});return[`# ${r} \u5F00\u53D1\u9700\u6C42`,"",...t].join(`
`)}p(me,"renderDocument");function le(r){let e=r.replace(/\r\n?/g,`
`).split(`
`),t=[],n=[],s=null;for(let l of e){let o=/^##(?!#)\s+(.*\S)\s*$/.exec(l);if(o){let u=o[1].replace(/^\d+\s*[.、)．]\s*/,"").trim(),c=j.find(h=>u.includes(h.match));s={id:c?c.id:null,heading:l,lines:[]},
n.push(s);continue}s?s.lines.push(l):t.push(l)}return{preamble:t,sections:n}}p(le,"splitSections");function Se(r){return se(r)}p(Se,"splitRowText");function Re(r,e){let t=[],n=r.map((m,g)=>/^\s*\|/.test(
m)?g:-1).filter(m=>m>=0);if(n.length<3)return{lines:e,conflicts:t};let s=n[0],l=n[n.length-1],o=r.slice(0,s),u=r.slice(l+1),c=r.slice(s,s+2),h=ue(r.slice(s+2,l+1)),a=new Map;for(let m of h)m[0]&&a.set(
m[0],m);let b=ue(e.filter(m=>/^\s*\|/.test(m)).slice(2));for(let m of b){let g=m[0];if(!g)continue;let D=a.get(g);if(!D){h.push(m),a.set(g,m);continue}w(D.join("|"))!==w(m.join("|"))&&t.push({chapter:3,
kind:"metric",key:g,existing:D.join(" | "),incoming:m.join(" | ")})}let S=[...c,...h.map(m=>`| ${m.join(" | ")} |`)];return{lines:[...o,...S,...u],conflicts:t}}p(Re,"mergeMetricTable");function ue(r){
return r.filter(e=>e.trim().length>0).map(Se)}p(ue,"objectRows");function we(r,e,t){let n=[];if(r===2){let o=[...e],u=new Map;for(let c of ae(e))u.set(w(c[0]??""),c);for(let c of ae(t)){let h=w(c[0]??
"");if(!h)continue;let a=u.get(h);if(a){w(a.join(" "))!==w(c.join(" "))&&n.push({chapter:r,kind:"scene",key:c[0],existing:a[0],incoming:c[0]});continue}u.set(h,c),o.push("",...c)}return{lines:R(o),conflicts:n}}
let s=new Set(e.map(w).filter(Boolean)),l=[...e];for(let o of t){let u=w(o);if(!u||s.has(u))continue;let c=/^\*\*([^*]+)\*\*：(.+)$/.exec(u);if(c){let h=e.find(a=>w(a).startsWith(`**${c[1]}**\uFF1A`));
if(h){n.push({chapter:r,kind:"scalar",key:c[1],existing:h,incoming:o.trim()});continue}}s.add(u),l.push(o)}return{lines:R(l),conflicts:n}}p(we,"mergeByLines");function ae(r){let e=[],t=null;for(let n of r){
if(/^###\s+/.test(n)){t&&e.push(t),t=[n];continue}t&&t.push(n)}return t&&e.push(t),e.map(n=>R(n))}p(ae,"blockSplit");function de(r,e){if(!r.trim())return{content:e,mode:"created",conflicts:[]};let t=le(
r),n=le(e),s=[],l=[...R(t.preamble)];for(let o of j){let u=t.sections.find(S=>S.id===o.id),c=n.sections.find(S=>S.id===o.id);if(!u&&!c)continue;if(!u&&c){l.push("",c.heading,...R(c.lines));continue}if(u&&
!c){l.push("",u.heading,...R(u.lines));continue}let h=R(u.lines),a=R(c.lines),b=o.id===3?Re(h,a):we(o.id,h,a);s.push(...b.conflicts),l.push("",u.heading,...R(b.lines))}for(let o of t.sections)o.id===null&&
l.push("",o.heading,...R(o.lines));return{content:`${R(l).join(`
`)}
`,mode:"merged",conflicts:s}}p(de,"mergeDocs");var Ge={description:"S3 \u6536\u53E3\uFF08R16\uFF09\uFF1A\u628A run \u76EE\u5F55\u4E0B\u7684 sec1~sec9 \u6E32\u67D3\u4E3A\u9700\u6C42\u6587\u6863\uFF0C\u8DD1 Markdown \u6821\u9A8C R01\u2013R07/R10/R15\uFF0C\u68C0\u67E5 A/B \u4E0E C \u7C7B\u7ED3\u8BBA\uFF0C\u589E\u91CF\u5408\u5E76\u540E\u539F\u5B50\u5199\u76D8\u3002\u4EFB\u4E00\u95E8\u7981\u4E0D\u8FC7\u5219\u4E0D\u5199\u76D8\u5E76\u8FD4\u56DE\u963B\u65AD\u539F\u56E0\u3002",
args:{businessName:O.string().min(1),confirmed:O.boolean().optional().describe("\u4EC5\u5728\u7528\u6237\u660E\u786E\u575A\u6301\u300C\u5C31\u7528\u8FD9\u4E2A\u540D\u5B57\u300D\u65F6\u4F20 true\uFF0C\u8DF3\u8FC7\u4E1A\u52A1\u540D\u79F0\u6821\u9A8C\uFF1B\u4E0D\u8981\u81EA\u884C\u4F20 true"),
dryRun:O.boolean().optional().describe("\u4EC5\u6E32\u67D3\u4E0E\u6821\u9A8C\uFF0C\u4E0D\u5199\u76D8")},async execute(r,e){let t=e.directory,n=B("R16"),s=[],l=Z(t,r.businessName),o=J.existsSync(l)?J.readFileSync(
l,"utf8"):"";if(!o){let i=re(r.businessName,{confirmed:r.confirmed});if(!i.ok)return JSON.stringify({ok:!1,rule:n.id,code:i.code,blocking:[{code:i.code,message:i.reason}],hint:i.hint,wrote:!1,message:"\
\u672A\u5199\u76D8\uFF1A\u4F20\u5165\u7684\u4E0D\u662F\u4E1A\u52A1\u540D\u79F0\uFF0C\u6309 hint \u5904\u7406\uFF0C\u4E0D\u8981\u91CD\u8BD5\u3002"})}let u=ne(t),c=j.filter(i=>u[i.id]===void 0).map(i=>i.
id);if(c.length)return JSON.stringify({ok:!1,rule:n.id,code:n.code,blocking:[{code:"E16_SECTION_MISSING",message:`\u7F3A\u5C11\u7AE0\u8282\u7ED3\u6784\u5316\u6570\u636E\uFF1A${c.join(",")}`}],wrote:!1});
let h=me(r.businessName,u),a=ce(r.businessName,u,A());a.issues.length&&s.push({code:B("R19").code,message:`\u4EA4\u4ED8\u6620\u5C04\u4E0D\u5B8C\u6574\uFF08${a.issues.length} \u9879\uFF09\uFF1A${a.issues.
slice(0,8).map(i=>`\u7B2C${i.chapter}\u7AE0 ${i.message}`).join(" / ")}`});let b=L(h);H(b)&&s.push({code:"E16_MD_INVALID",message:`Markdown \u6821\u9A8C\u672A\u901A\u8FC7\uFF1A${I(b).join(" / ")}`});let S=M(
E(t,"logic-errors.json"));if(!S)s.push({code:"E16_LOGIC_MISSING",message:"\u7F3A\u5C11 run \u76EE\u5F55\u4E0B\u7684 logic-errors.json\uFF0C\u8BF7\u5148\u8DD1 check-logic-graph"});else{let i=S.issues.filter(
$=>$.severity==="error");i.length&&s.push({code:"E16_LOGIC_BLOCKED",message:`\u5B58\u5728 ${i.length} \u6761 error \u7EA7\u903B\u8F91\u95EE\u9898\uFF1A${i.slice(0,5).map($=>`${$.code}@\u7B2C${$.chapter}\
\u7AE0`).join(",")}`})}let m=M(E(t,"review.json"));if(m){let i=m.findings.filter($=>$.status==="open"&&$.severity==="blocker");i.length&&s.push({code:"E16_REVIEW_BLOCKED",message:`\u5B58\u5728 ${i.length}\
 \u6761\u672A\u5904\u7406\u7684 blocker \u7EA7\u5BA1\u67E5\u7ED3\u8BBA\uFF1A${i.slice(0,5).map($=>$.id).join(",")}`})}let g=de(o,h);if(g.conflicts.length&&s.push({code:"E16_MERGE_CONFLICT",message:`\u4E0E\u76EE\
\u6807\u6587\u6863\u51B2\u7A81 ${g.conflicts.length} \u5904\uFF08\u4E0D\u8986\u76D6\u5DF2\u6709\u5185\u5BB9\uFF09\uFF1A${g.conflicts.slice(0,5).map(i=>`\u7B2C${i.chapter}\u7AE0/${i.key}`).join(",")}`}),
s.length)return JSON.stringify({ok:!1,rule:n.id,code:n.code,blocking:s,conflicts:g.conflicts,mdIssues:I(b),wrote:!1,message:"\u672A\u5199\u76D8\u3002\u6309 blocking \u9010\u6761\u4FEE\u6B63\u540E\u91CD\u65B0\u8C03\u7528 finalize-doc\u3002"});
if(r.dryRun)return JSON.stringify({ok:!0,dryRun:!0,mode:g.mode,bytes:Buffer.byteLength(g.content,"utf8"),mdIssues:I(b),wrote:!1});V(l,g.content);let D=L(J.readFileSync(l,"utf8"));if(H(D))return s.push(
{code:"E16_POSTCHECK_FAILED",message:`\u843D\u76D8\u540E\u56DE\u8BFB\u6821\u9A8C\u5931\u8D25\uFF1A${I(D).join(" / ")}`}),JSON.stringify({ok:!1,rule:n.id,code:n.code,blocking:s,wrote:!0,target:l});let _=ee(
t,r.businessName);a.map&&Q(_,a.map);let d=E(t,"context.json");Y(d,i=>({...i??{},businessName:r.businessName,finalizedAt:A(),docBytes:Buffer.byteLength(g.content,"utf8"),metricCount:Array.isArray(u[3])?
u[3].length:0,deliveryFile:a.map?`docs/${r.businessName}_\u4EA4\u4ED8\u6620\u5C04.json`:null})),te(t,{finalize:{ok:!0,blocking:0,file:l},decision:{by:"orchestrator",type:"doc.finalize",summary:`\u5B9A\u7A3F ${r.
businessName}\uFF08${g.mode}\uFF09`,refs:[l,...a.map?[_]:[]]}});let y=null;try{let i=ie(t);y={dryRun:!0,deleteCount:i.deletes.length,willDelete:i.deletes.slice(0,50),keptCount:i.kept.length,note:"\u5B9A\u7A3F\u540E\u81EA\
\u52A8\u751F\u6210\u4FDD\u7559\u8BA1\u5212\uFF0C\u672A\u5220\u9664\u4EFB\u4F55\u6587\u4EF6\uFF1B\u786E\u8BA4\u540E\u8C03 req-retention({ dryRun:false })\u3002"}}catch(i){y={dryRun:!0,error:String(i?.message??
i)}}return JSON.stringify({ok:!0,mode:g.mode,target:`docs/${r.businessName}_\u5F00\u53D1\u9700\u6C42.md`,delivery:a.map?`docs/${r.businessName}_\u4EA4\u4ED8\u6620\u5C04.json`:null,bytes:Buffer.byteLength(
g.content,"utf8"),wrote:!0,retention:y,message:g.mode==="created"?"\u6587\u6863\u5DF2\u521B\u5EFA\u3002":"\u6587\u6863\u5DF2\u589E\u91CF\u5408\u5E76\uFF0C\u5DF2\u6709\u5185\u5BB9\u672A\u88AB\u8986\u76D6\u3002"})}};export{Ge as default};
