import{f as I,k as q,n as d,o as R,p as g,q as O,r as j,s as w,t as A}from"./chunks/chunk-C5RKAVGH.js";import"./chunks/chunk-RZRMRMAD.js";import{p as T,q as y}from"./chunks/chunk-EAMMMM2Y.js";import{a as p,
b as f,e as x,f as S,g as M}from"./chunks/chunk-R672HJ65.js";import v from"node:fs";import C from"node:path";function $(n){return n?n.replace(/'/g,"''"):""}p($,"quoteComment");function _(n){return["/*",...n.map(t=>` * ${t}`)," */"].join(`
`)}p(_,"header");function l(n){return n.fqn.split(".").pop()}p(l,"columnName");function H(n,t){return n.columns.filter(o=>t||!o.partition)}p(H,"auditAndNormalColumns");function P(n,t){let o=y[t]??T[n.
layer]?.datasource??"dw_hive",c=_([`@\u5907\u6CE8: \u5EFA\u8868 DDL\uFF0C\u5BF9\u5E94\u903B\u8F91\u8868 ${n.fqn}`,`@\u5F15\u64CE: ${t}`,"@\u4F9D\u8D56: \u65E0",`@\u6570\u636E\u6E90: ${o}`,`@\u4EA7\u51FA\u8868: ${n.
fqn}`]),r=`${n.layer}.${d(n)}`,u=n.partition_spec.columns;if(t==="hive"){let i=H(n,!1).map(s=>`  ${l(s)} ${s.type} COMMENT '${$(s.comment??s.cn_name)}'`).join(`,
`),a=n.columns.filter(s=>s.partition).map(s=>`  ${l(s)} ${s.type} COMMENT '${$(s.comment??s.cn_name)}'`).join(`,
`);return`${c}
CREATE TABLE IF NOT EXISTS ${r} (
${i}
)
COMMENT '${$(n.cn_name??n.fqn)}'
PARTITIONED BY (
${a}
)
STORED AS PARQUET;`}if(t==="doris"||t==="starrocks"){let i=n.columns.map(e=>`  ${l(e)} ${e.type}${e.comment||e.cn_name?` COMMENT '${$(e.comment??e.cn_name)}'`:""}`).join(`,
`),a=u[0]??"dt",s=n.grain.join(", ");return`${c}
CREATE TABLE IF NOT EXISTS ${r} (
${i}
)
ENGINE = OLAP
DUPLICATE KEY(${s})
PARTITION BY RANGE(${a}) ()
DISTRIBUTED BY HASH(${s}) BUCKETS 10${t==="doris"?`
PROPERTIES (
  "dynamic_partition.enable" = "true",
  "dynamic_partition.time_unit" = "DAY",
  "dynamic_partition.start" = "-92",
  "dynamic_partition.end" = "3",
  "dynamic_partition.prefix" = "p",
  "replication_num" = "3"
)`:""};`}if(t==="clickhouse"){let i=n.columns.map(s=>`  ${l(s)} ${s.type}${s.comment||s.cn_name?` COMMENT '${$(s.comment??s.cn_name)}'`:""}`).join(`,
`),a=u[0]??"dt";return`${c}
CREATE TABLE IF NOT EXISTS ${r} (
${i}
)
ENGINE = MergeTree()
PARTITION BY toYYYYMM(${a})
ORDER BY (${n.grain.join(", ")});`}let m=n.columns.map(i=>`  ${l(i)} ${i.type}${i.comment||i.cn_name?` COMMENT '${$(i.comment??i.cn_name)}'`:""}`).join(`,
`);return`${c}
CREATE TABLE IF NOT EXISTS ${r} (
${m}
)
WITH (
  'connector' = 'kafka',
  'topic' = '${d(n)}',
  'properties.bootstrap.servers' = '\${bootstrap_servers}',
  'format' = 'json'
);`}p(P,"buildDdl");function D(n,t={}){let o=t.project??n.produced_by?.split(".")[0]??"dw_project",c=d(n),r=t.dependsOn??n.sources.filter(a=>a!==n.fqn).map(a=>`${o}.${a.split(".")[2]}`),u=t.params??{day:"\
$[yyyyMMdd-1]"},m=Object.entries(u).map(([a,s])=>`${a}: "${s}"`).join(", "),i=r.length>0?`[${r.join(", ")}]`:"[]";return`# \u7531 dw_scaffold \u6309\u5951\u7EA6\u751F\u6210\uFF1B\u8986\u76D6\u9ED8\u8BA4\u503C\u5FC5\u987B\u663E\u5F0F\u5199\u5728\u672C\u6587\u4EF6\uFF083.7\uFF09
task_name: ${c}
project: ${o}
schedule_type: cron
cron: "0 30 0 * * ? *"
timeout_min: 120
retry: {times: 2, interval_min: 5}
alarm_group: dw_p1
priority: medium
queue: dw_batch
worker_group: default
params: {${m}}
depends_on: ${i}
`}p(D,"buildScheduling");function L(n,t={}){let o=t.project??n.produced_by?.split(".")[0]??"dw_project",c=`${d(n)}_dqc`,r=t.dependsOn??[`${o}.${d(n)}`],u=t.params??{day:"$[yyyyMMdd-1]"},m=Object.entries(
u).map(([i,a])=>`${i}: "${a}"`).join(", ");return`task_name: ${c}
project: ${o}
schedule_type: cron
cron: "0 50 0 * * ? *"
timeout_min: 60
retry: {times: 2, interval_min: 5}
alarm_group: dw_p1
priority: medium
queue: dw_dqc
worker_group: default
params: {${m}}
depends_on: [${r.join(", ")}]
`}p(L,"buildDqcScheduling");function U(n){return n.physical_engine==="hive"?"kyuubi":n.physical_engine}p(U,"sqlEngineOf");function W(n,t="dw_project"){let o=n.sources.length>0?n.sources.map(i=>`${t}.${i.
split(".")[2]}`).join(","):"\u65E0",c=n.columns.map(i=>`  ${l(i)}`).join(`,
`),r=_([`@\u5907\u6CE8: ${n.cn_name??n.fqn}\uFF08\u9AA8\u67B6\uFF0C\u9700\u6309\u5951\u7EA6\u8865\u5168\u52A0\u5DE5\u903B\u8F91\uFF09`,`@\u5F15\u64CE: ${U(n)}`,`@\u4F9D\u8D56: ${o}`,`@\u6570\u636E\u6E90: ${y[n.
physical_engine]??"dw_hive"}`,"@\u7A0B\u5E8F\u53C2\u6570: --day ${day}",`@\u4EA7\u51FA\u8868: ${n.fqn}`,...n.columns.some(i=>i.metric_codes?.length)?[`@\u6307\u6807\u7F16\u7801: ${[...new Set(n.columns.
flatMap(i=>i.metric_codes??[]))].join(",")}`]:[]]),u=q(n.period)?"(dt = '${day}', hour = '${hour}')":"(dt = '${day}')",m=n.sources[0]??n.fqn;return`${r}
INSERT OVERWRITE TABLE ${n.fqn} PARTITION ${u}
SELECT
${c}
FROM ${m}
WHERE dt = '\${day}';
`}p(W,"buildSqlScaffold");function X(n,t="dw_project"){let o=n.sources.length>0?n.sources.map(r=>`${t}.${r.split(".")[2]}`).join(","):"\u65E0",c=n.sources[0]??n.fqn;return`"""
 * @\u5907\u6CE8: ${n.cn_name??n.fqn}\uFF08\u9AA8\u67B6\uFF0C\u9700\u6309\u5951\u7EA6\u8865\u5168\u52A0\u5DE5\u903B\u8F91\uFF09
 * @\u5F15\u64CE: spark-python
 * @\u4F9D\u8D56: ${o}
 * @\u7A0B\u5E8F\u53C2\u6570: --day \${day}
 * @\u6570\u636E\u6E90: ${T[n.layer]?.datasource??"dw_hive"}
 * @\u4EA7\u51FA\u8868: ${n.fqn}
"""
import sys

from pyspark.sql import SparkSession


def main(day: str) -> None:
    spark = SparkSession.builder.appName("${d(n)}").enableHiveSupport().getOrCreate()
    source = spark.read.table("${c}")
    result = source.filter(source.dt == day)
    result.write.mode("overwrite").insertInto("${n.fqn}")


if __name__ == "__main__":
    args = dict(zip(sys.argv[1::2], sys.argv[2::2]))
    main(args.get("--day", ""))
`}p(X,"buildPysparkScaffold");function Q(n,t="dw_project"){let o=n.sources.length>0?n.sources.map(r=>`${t}.${r.split(".")[2]}`).join(","):"\u65E0",c=d(n).split("_").map(r=>r.charAt(0).toUpperCase()+r.
slice(1)).join("");return`${_([`@\u5907\u6CE8: ${n.cn_name??n.fqn}\uFF08\u9AA8\u67B6\uFF0C\u9700\u6309\u5951\u7EA6\u8865\u5168\u52A0\u5DE5\u903B\u8F91\uFF09`,"@\u5F15\u64CE: spark-scala",`@\u4F9D\u8D56: ${o}`,
"@\u7A0B\u5E8F\u53C2\u6570: --day ${day}",`@\u6570\u636E\u6E90: ${T[n.layer]?.datasource??"dw_hive"}`,`@\u4EA7\u51FA\u8868: ${n.fqn}`])}
import org.apache.spark.sql.SparkSession

object ${c} {
  def main(args: Array[String]): Unit = {
    val params = args.grouped(2).collect { case Array(k, v) => k -> v }.toMap
    val day = params.getOrElse("--day", "")
    val spark = SparkSession.builder().enableHiveSupport().getOrCreate()
    val source = spark.table("${n.sources[0]??n.fqn}")
    val result = source.filter(source("dt") === day)
    result.write.mode("overwrite").insertInto("${n.fqn}")
  }
}
`}p(Q,"buildSparkScalaScaffold");function K(n,t="dw_project"){let o=n.sources.length>0?n.sources.map(r=>`${t}.${r.split(".")[2]}`).join(","):"\u65E0",c=d(n).split("_").map(r=>r.charAt(0).toUpperCase()+
r.slice(1)).join("");return`${_([`@\u5907\u6CE8: ${n.cn_name??n.fqn}\uFF08\u9AA8\u67B6\uFF0C\u9700\u6309\u5951\u7EA6\u8865\u5168\u62D3\u6251\uFF09`,"@\u5F15\u64CE: flink-scala",`@\u4F9D\u8D56: ${o}`,"\
@\u7A0B\u5E8F\u53C2\u6570: --day ${day}","@\u6570\u636E\u6E90: dw_flink",`@\u4EA7\u51FA\u8868: ${n.fqn}`])}
import org.apache.flink.streaming.api.environment.StreamExecutionEnvironment
import org.apache.flink.table.api.bridge.java.StreamTableEnvironment

object ${c} {
  def main(args: Array[String]): Unit = {
    val env = StreamExecutionEnvironment.getExecutionEnvironment
    val tableEnv = StreamTableEnvironment.create(env)
    tableEnv.executeSql(
      s"""
         |INSERT INTO ${n.layer}.${d(n)}
         |SELECT ${n.columns.map(l).join(", ")}
         |FROM ${n.sources.headOption.getOrElse(n.fqn)}
         |""".stripMargin
    )
    env.execute("${d(n)}")
  }
}
`}p(K,"buildFlinkScalaScaffold");function B(n,t={}){let o=t.stack??R(n);return o==="pyspark"?X(n,t.project):o==="spark-jvm"?Q(n,t.project):o==="flink-jvm"?K(n,t.project):W(n,t.project)}p(B,"buildCodeS\
caffold");function G(n,t="dw_project"){let c=n.quality_rules.find(u=>u.rule_type==="pk_unique")?.params?.keys??n.grain;return`${_([`@\u5907\u6CE8: ${n.fqn} \u7684 DQC \u6821\u9A8C\uFF08\u4E3B\u952E\u552F\u4E00 + \u884C\u6570\u6CE2\u52A8\uFF09`,
`@\u5F15\u64CE: ${U(n)}`,`@\u4F9D\u8D56: ${t}.${d(n)}`,"@\u7A0B\u5E8F\u53C2\u6570: --day ${day}",`@\u6570\u636E\u6E90: ${y[n.physical_engine]??"dw_hive"}`,`@\u4EA7\u51FA\u8868: ${n.fqn}`])}
-- \u89C4\u5219 1\uFF1Apk_unique\uFF08grain \u5217\u7EC4\u5408\u552F\u4E00\uFF0C\u91CD\u590D\u7387\u5FC5\u987B\u4E3A 0\uFF09
SELECT ${c.join(", ")}, COUNT(*) AS dup_cnt
FROM ${n.fqn}
WHERE dt = '\${day}'
GROUP BY ${c.join(", ")}
HAVING COUNT(*) > 1;

-- \u89C4\u5219 2\uFF1Arow_count_fluctuation\uFF08\u4E0E\u524D 7 \u5929\u5747\u503C\u504F\u5DEE <= 50%\uFF09
SELECT
  '\${day}' AS dt,
  COUNT(*) AS row_cnt,
  ABS(COUNT(*) - AVG(COUNT(*)) OVER (ORDER BY dt ROWS BETWEEN 7 PRECEDING AND 1 PRECEDING))
    / NULLIF(AVG(COUNT(*)) OVER (ORDER BY dt ROWS BETWEEN 7 PRECEDING AND 1 PRECEDING), 0) AS deviation
FROM ${n.fqn}
WHERE dt >= date_sub('\${day}', 7)
GROUP BY dt;
`}p(G,"buildDqcScaffold");var z=`<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.dataforge.dw</groupId>
  <artifactId>{{artifactId}}</artifactId>
  <version>1.0.0</version>
  <properties>
    <maven.compiler.source>1.8</maven.compiler.source>
    <maven.compiler.target>1.8</maven.compiler.target>
    <scala.version>{{scalaVersion}}</scala.version>
  </properties>
  <dependencies>
    {{dependencies}}
  </dependencies>
</project>
`,Y=`pyspark>=3.5
`,F=`# \u5916\u90E8\u540C\u6B65\u4EFB\u52A1\u767D\u540D\u5355\uFF08R12\uFF09\uFF1AODS external \u8868\u4E0E\u67E5\u8BE2\u526F\u672C\u540C\u6B65\u4EFB\u52A1\u5728\u6B64\u767B\u8BB0
tasks:
  - task_name: ods_example_source_df
    project: dw_project
    output_fqn: dw.ods.ods_example_source_df
    schedule: "0 0 1 * * ?"
`;function V(n){return z.replace("{{artifactId}}",n.artifactId).replace("{{scalaVersion}}",n.scalaVersion??"2.12.18").replace("{{dependencies}}",n.dependencies??"<dependency><groupId>org.apache.spark<\
/groupId><artifactId>spark-sql_2.12</artifactId><version>3.5.0</version><scope>provided</scope></dependency>")}p(V,"buildPom");var J=["ddl","code","dqc","schedule","dqc_schedule","pom","requirements","external_tasks","all"];function Z(n,t,o,c){let r=C.join(n,t);return v.existsSync(r)&&!c?{path:t,written:!1}:(v.mkdirSync(C.dirname(
r),{recursive:!0}),v.writeFileSync(r,o,"utf8"),{path:t,written:!0})}p(Z,"writeFile");var fn={description:"\u811A\u624B\u67B6\uFF1A\u6309\u5951\u7EA6\u751F\u6210 DDL/\u4EE3\u7801\u9AA8\u67B6/DQC/\u8C03\u5EA6/pom/requirements/external_tasks\uFF1B\u9ED8\u8BA4\u9884\u89C8\uFF0Cwrite=true \u843D\u76D8\uFF0C\u5DF2\u6709\u6587\u4EF6\u9ED8\u8BA4\u4E0D\u8986\u76D6\uFF08force \u8986\
\u76D6\uFF09\u3002",args:{action:f.enum(J),runId:f.string().optional(),contractPath:f.string().optional(),table:f.string().optional(),engine:f.string().optional(),stack:f.string().optional(),project:f.
string().optional(),moduleDir:f.string().optional(),write:f.boolean().optional(),force:f.boolean().optional()},async execute(n,t){let o=x(t);try{let c=n.runId??"",{contract:r,findings:u}=I(o,c);if(!r)
return S({action:n.action,ok:!1,findings:u});let m=n.project??"dw_project",i=n.table?r.tables.filter(e=>e.fqn===n.table):r.tables;if(n.table&&i.length===0)return S({action:n.action,ok:!1,error:`\u5951\u7EA6\u4E2D\u4E0D\u5B58\u5728\
 ${n.table}`});let a=[],s=p(e=>{let h=!e.external;if(n.action==="ddl"||n.action==="all"){let k=n.engine?[n.engine]:A(e);for(let N of k)a.push({path:w(e,N),content:P(e,N)})}if(h&&(n.action==="code"||n.
action==="all")&&a.push({path:g(e),content:B(e,{project:m,stack:n.stack})}),h&&(n.action==="dqc"||n.action==="all")&&a.push({path:O(e),content:G(e,m)}),h&&(n.action==="schedule"||n.action==="all")&&a.
push({path:j(d(e)),content:D(e,{project:m})}),h&&(n.action==="dqc_schedule"||n.action==="all")&&a.push({path:j(`${d(e)}_dqc`),content:L(e,{project:m})}),(n.action==="pom"||n.action==="all")&&e.stack!==
void 0&&["spark-jvm","flink-jvm"].includes(e.stack)){let k=n.moduleDir??C.dirname(g(e));a.push({path:`${k}/pom.xml`,content:V({artifactId:`${e.layer}-${e.domain}`})})}},"addTable");if(n.action==="requ\
irements")a.push({path:"code/pyspark/requirements.txt",content:Y});else if(n.action==="external_tasks")a.push({path:".dwagent/external_tasks.yaml",content:F});else for(let e of i)s(e);let E=a.map(e=>n.
write?Z(o,e.path,e.content,!!n.force):{path:e.path,written:!1,preview:e.content});return S({action:n.action,count:E.length,written:E.filter(e=>e.written).length,files:E.map(e=>({path:e.path,written:e.
written})),previews:n.write?void 0:E.slice(0,3)})}catch(c){return M(c)}}};export{fn as default};
