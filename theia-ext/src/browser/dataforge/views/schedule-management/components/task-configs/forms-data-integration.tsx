import React from 'react';
import type {
  DSDataXTaskParams,
  DSSeaTunnelTaskParams,
  DSSqoopTaskParams,
  DSChunjunTaskParams,
  DSHiveCliTaskParams,
  DSDmsTaskParams,
  DSDatasyncTaskParams,
  DSLinkisTaskParams,
  DSDataFactoryTaskParams,
  DSRemoteShellTaskParams
} from '../../../../types/dolphinscheduler';
import { MOCK_DATASOURCES } from '../../../../types/dolphinscheduler';
import { LocalParamsEditor, StatementsEditor, DatasourceSelect, type TaskFormProps } from './form-kit';

export function DataXForm({ params, onChange }: TaskFormProps<DSDataXTaskParams>) {
  const set = <K extends keyof DSDataXTaskParams>(key: K, val: DSDataXTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label className="tc-switch">
          <input type="checkbox" checked={params.customConfig} onChange={e => set('customConfig', e.target.checked)} />
          <span>使用自定义JSON模板</span>
        </label>
      </div>
      {params.customConfig ? (
        <>
          <div className="tc-field">
            <label>
              JSON模板<span className="sm-required">*</span>
            </label>
            <textarea
              className="tc-code"
              value={params.json}
              onChange={e => set('json', e.target.value)}
              placeholder='{"job":{"content":[],"setting":{}}}'
              rows={12}
            />
          </div>
        </>
      ) : (
        <>
          <div className="tc-field">
            <label>源数据源</label>
            <DatasourceSelect
              value={params.datasource}
              typeValue={params.dsType}
              onChange={v => set('datasource', v)}
              onTypeChange={v => set('dsType', v)}
              datasources={MOCK_DATASOURCES}
              label="源数据源"
            />
          </div>
          <div className="tc-field">
            <label>
              SQL抽取语句<span className="sm-required">*</span>
            </label>
            <textarea
              className="tc-code"
              value={params.sql}
              onChange={e => set('sql', e.target.value)}
              placeholder="SELECT * FROM source_table WHERE dt = '${biz_date}'"
              rows={6}
            />
          </div>
          <div className="tc-field">
            <label>目标数据源</label>
            <DatasourceSelect
              value={params.dtDatasource}
              typeValue={params.dtType}
              onChange={v => set('dtDatasource', v)}
              onTypeChange={v => set('dtType', v)}
              datasources={MOCK_DATASOURCES}
              label="目标数据源"
            />
          </div>
          <div className="tc-field">
            <label>
              目标表名<span className="sm-required">*</span>
            </label>
            <input type="text" value={params.targetTable} onChange={e => set('targetTable', e.target.value)} placeholder="target_table" />
          </div>
          <div className="tc-field">
            <label>前置SQL</label>
            <StatementsEditor items={params.preStatements} onChange={s => set('preStatements', s)} label="前置SQL语句" />
          </div>
          <div className="tc-field">
            <label>后置SQL</label>
            <StatementsEditor items={params.postStatements} onChange={s => set('postStatements', s)} label="后置SQL语句" />
          </div>
          <div className="tc-row">
            <div className="tc-field">
              <label>限流(字节)</label>
              <input type="number" value={params.jobSpeedByte} onChange={e => set('jobSpeedByte', parseInt(e.target.value) || 0)} min={0} />
              <div className="tc-help-text">0 表示不限流</div>
            </div>
            <div className="tc-field">
              <label>限流(记录数)</label>
              <input
                type="number"
                value={params.jobSpeedRecord}
                onChange={e => set('jobSpeedRecord', parseInt(e.target.value) || 0)}
                min={0}
              />
            </div>
          </div>
          <div className="tc-row">
            <div className="tc-field">
              <label>JVM最小内存(GB)</label>
              <input type="number" value={params.xms} onChange={e => set('xms', parseInt(e.target.value) || 1)} min={1} />
            </div>
            <div className="tc-field">
              <label>JVM最大内存(GB)</label>
              <input type="number" value={params.xmx} onChange={e => set('xmx', parseInt(e.target.value) || 1)} min={1} />
            </div>
          </div>
        </>
      )}
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function SeaTunnelForm({ params, onChange }: TaskFormProps<DSSeaTunnelTaskParams>) {
  const set = <K extends keyof DSSeaTunnelTaskParams>(key: K, val: DSSeaTunnelTaskParams[K]) => onChange({ ...params, [key]: val });
  const isFlink = params.startupScript.includes('flink');
  const isSpark = params.startupScript.includes('spark');

  return (
    <>
      <div className="tc-field">
        <label>启动脚本</label>
        <select value={params.startupScript} onChange={e => set('startupScript', e.target.value)}>
          <option value="seatunnel.sh">seatunnel.sh (Spark)</option>
          <option value="seatunnel-flink.sh">seatunnel-flink.sh (Flink 1.13+)</option>
          <option value="seatunnel-flink-213.sh">seatunnel-flink-213.sh (Flink 1.13+ Scala 2.13)</option>
          <option value="seatunnel-spark.sh">seatunnel-spark.sh (Spark 2.x)</option>
          <option value="seatunnel-spark-3.sh">seatunnel-spark-3.sh (Spark 3.x)</option>
        </select>
      </div>
      {isFlink && (
        <div className="tc-field">
          <label>运行模式</label>
          <select value={params.runMode} onChange={e => set('runMode', e.target.value as DSSeaTunnelTaskParams['runMode'])}>
            <option value="NONE">NONE</option>
            <option value="RUN">RUN</option>
            <option value="RUN_APPLICATION">RUN_APPLICATION</option>
          </select>
        </div>
      )}
      {isSpark && (
        <>
          <div className="tc-row">
            <div className="tc-field">
              <label>部署模式</label>
              <select value={params.deployMode} onChange={e => set('deployMode', e.target.value)}>
                <option value="client">client</option>
                <option value="cluster">cluster</option>
                <option value="local">local</option>
              </select>
            </div>
            <div className="tc-field">
              <label>Master</label>
              <select value={params.master} onChange={e => set('master', e.target.value)}>
                <option value="YARN">YARN</option>
                <option value="LOCAL">LOCAL</option>
                <option value="SPARK">SPARK</option>
                <option value="MESOS">MESOS</option>
              </select>
            </div>
          </div>
          {(params.master === 'SPARK' || params.master === 'MESOS') && (
            <div className="tc-field">
              <label>Master URL</label>
              <input
                type="text"
                value={params.masterUrl}
                onChange={e => set('masterUrl', e.target.value)}
                placeholder="spark://host:7077"
              />
            </div>
          )}
        </>
      )}
      <div className="tc-field">
        <label className="tc-switch">
          <input type="checkbox" checked={params.useCustom} onChange={e => set('useCustom', e.target.checked)} />
          <span>使用自定义配置</span>
        </label>
      </div>
      {params.useCustom ? (
        <div className="tc-field">
          <label>
            SeaTunnel配置(HOCON)<span className="sm-required">*</span>
          </label>
          <textarea
            className="tc-code"
            value={params.rawScript}
            onChange={e => set('rawScript', e.target.value)}
            placeholder={'env { execution.parallelism = 1 }\nsource { } \ntransform { }\nsink { }'}
            rows={12}
          />
        </div>
      ) : (
        <div className="tc-field">
          <label>配置文件</label>
          <input
            type="text"
            value={params.resourceList[0] || ''}
            onChange={e => set('resourceList', e.target.value ? [e.target.value] : [])}
            placeholder="hdfs:///path/to/config.conf"
          />
        </div>
      )}
    </>
  );
}

export function SqoopForm({ params, onChange }: TaskFormProps<DSSqoopTaskParams>) {
  const set = <K extends keyof DSSqoopTaskParams>(key: K, val: DSSqoopTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label className="tc-switch">
          <input type="checkbox" checked={params.isCustomTask} onChange={e => set('isCustomTask', e.target.checked)} />
          <span>自定义任务</span>
        </label>
      </div>
      {params.isCustomTask ? (
        <div className="tc-field">
          <label>自定义Shell脚本</label>
          <textarea
            className="tc-code"
            value={params.localParams?.[0]?.value || ''}
            onChange={e => {
              const lp = [{ prop: 'shell', direct: 'IN' as const, type: 'VARCHAR' as const, value: e.target.value }];
              set('localParams', lp);
            }}
            placeholder="sqoop import --connect jdbc:mysql://..."
            rows={8}
          />
        </div>
      ) : (
        <>
          <div className="tc-row">
            <div className="tc-field">
              <label>方向</label>
              <select value={params.modelType} onChange={e => set('modelType', e.target.value as 'import' | 'export')}>
                <option value="import">导入(import)</option>
                <option value="export">导出(export)</option>
              </select>
            </div>
            <div className="tc-field">
              <label>并发数</label>
              <input type="number" value={params.concurrency} onChange={e => set('concurrency', parseInt(e.target.value) || 1)} min={1} />
            </div>
          </div>
          <div className="tc-row">
            <div className="tc-field">
              <label>源数据源类型</label>
              <select value={params.sourceType} onChange={e => set('sourceType', e.target.value)}>
                <option value="MYSQL">MYSQL</option>
                <option value="HIVE">HIVE</option>
                <option value="HDFS">HDFS</option>
                <option value="POSTGRESQL">POSTGRESQL</option>
                <option value="ORACLE">ORACLE</option>
              </select>
            </div>
            <div className="tc-field">
              <label>目标类型</label>
              <select value={params.targetType} onChange={e => set('targetType', e.target.value)}>
                <option value="HIVE">HIVE</option>
                <option value="HDFS">HDFS</option>
                <option value="MYSQL">MYSQL</option>
                <option value="POSTGRESQL">POSTGRESQL</option>
                <option value="ORACLE">ORACLE</option>
              </select>
            </div>
          </div>
          <div className="tc-field">
            <label>SplitBy字段</label>
            <input type="text" value={params.splitBy} onChange={e => set('splitBy', e.target.value)} placeholder="id" />
          </div>
          {params.targetType === 'HDFS' && (
            <div className="tc-row">
              <div className="tc-field">
                <label className="tc-switch">
                  <input
                    type="checkbox"
                    checked={params.targetHdfsDeleteTargetDir}
                    onChange={e => set('targetHdfsDeleteTargetDir', e.target.checked)}
                  />
                  <span>删除目标目录</span>
                </label>
              </div>
              <div className="tc-field">
                <label>压缩编码</label>
                <select value={params.targetHdfsCompressionCodec} onChange={e => set('targetHdfsCompressionCodec', e.target.value)}>
                  <option value="snappy">snappy</option>
                  <option value="gzip">gzip</option>
                  <option value="lz4">lz4</option>
                  <option value="none">不压缩</option>
                </select>
              </div>
            </div>
          )}
          {params.targetType === 'HIVE' && (
            <div className="tc-row">
              <div className="tc-field">
                <label className="tc-switch">
                  <input
                    type="checkbox"
                    checked={params.targetHiveCreateTable}
                    onChange={e => set('targetHiveCreateTable', e.target.checked)}
                  />
                  <span>自动建表</span>
                </label>
              </div>
              <div className="tc-field">
                <label className="tc-switch">
                  <input
                    type="checkbox"
                    checked={params.targetHiveOverWrite}
                    onChange={e => set('targetHiveOverWrite', e.target.checked)}
                  />
                  <span>覆盖写入</span>
                </label>
              </div>
            </div>
          )}
        </>
      )}
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function ChunjunForm({ params, onChange }: TaskFormProps<DSChunjunTaskParams>) {
  const set = <K extends keyof DSChunjunTaskParams>(key: K, val: DSChunjunTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-row">
        <div className="tc-field">
          <label>部署模式</label>
          <select value={params.deployMode} onChange={e => set('deployMode', e.target.value as DSChunjunTaskParams['deployMode'])}>
            <option value="local">local</option>
            <option value="standalone">standalone</option>
            <option value="yarn-session">yarn-session</option>
            <option value="yarn-per-job">yarn-per-job</option>
          </select>
        </div>
        <div className="tc-field">
          <label className="tc-switch" style={{ marginTop: 20 }}>
            <input type="checkbox" checked={params.customConfig} onChange={e => set('customConfig', e.target.checked)} />
            <span>自定义JSON</span>
          </label>
        </div>
      </div>
      {params.customConfig ? (
        <div className="tc-field">
          <label>
            JSON配置<span className="sm-required">*</span>
          </label>
          <textarea
            className="tc-code"
            value={params.json}
            onChange={e => set('json', e.target.value)}
            placeholder='{"job":{"content":[{"reader":{}, "writer":{}}]}}'
            rows={12}
          />
        </div>
      ) : (
        <>
          <div className="tc-field">
            <label>源数据源</label>
            <DatasourceSelect
              value={params.datasource}
              typeValue={params.dsType}
              onChange={v => set('datasource', v)}
              onTypeChange={v => set('dsType', v)}
              datasources={MOCK_DATASOURCES}
              label="源数据源"
            />
          </div>
          <div className="tc-field">
            <label>目标数据源</label>
            <DatasourceSelect
              value={params.dtDatasource}
              typeValue={params.dtType}
              onChange={v => set('dtDatasource', v)}
              onTypeChange={v => set('dtType', v)}
              datasources={MOCK_DATASOURCES}
              label="目标数据源"
            />
          </div>
          <div className="tc-field">
            <label>前置SQL</label>
            <StatementsEditor items={params.preStatements} onChange={s => set('preStatements', s)} label="前置SQL语句" />
          </div>
          <div className="tc-field">
            <label>后置SQL</label>
            <StatementsEditor items={params.postStatements} onChange={s => set('postStatements', s)} label="后置SQL语句" />
          </div>
        </>
      )}
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function DatasyncForm({ params, onChange }: TaskFormProps<DSDatasyncTaskParams>) {
  const set = <K extends keyof DSDatasyncTaskParams>(key: K, val: DSDatasyncTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label>
          DataSync任务ID<span className="sm-required">*</span>
        </label>
        <input type="text" value={params.datasyncTaskId} onChange={e => set('datasyncTaskId', e.target.value)} placeholder="任务ID" />
      </div>
      <div className="tc-field">
        <label>配置JSON</label>
        <textarea
          className="tc-code"
          value={params.datasyncConfigJSON}
          onChange={e => set('datasyncConfigJSON', e.target.value)}
          placeholder='{"type": "sync", "source": {}, "target": {}}'
          rows={8}
        />
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function DmsForm({ params, onChange }: TaskFormProps<DSDmsTaskParams>) {
  const set = <K extends keyof DSDmsTaskParams>(key: K, val: DSDmsTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label>
          DMS任务ID<span className="sm-required">*</span>
        </label>
        <input type="text" value={params.dmsTaskId} onChange={e => set('dmsTaskId', e.target.value)} placeholder="任务ID" />
      </div>
      <div className="tc-field">
        <label className="tc-switch">
          <input type="checkbox" checked={params.isRestartTask} onChange={e => set('isRestartTask', e.target.checked)} />
          <span>重启任务</span>
        </label>
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function HiveCliForm({ params, onChange }: TaskFormProps<DSHiveCliTaskParams>) {
  const set = <K extends keyof DSHiveCliTaskParams>(key: K, val: DSHiveCliTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label>执行类型</label>
        <select
          value={params.hiveCliTaskExecutionType}
          onChange={e => set('hiveCliTaskExecutionType', e.target.value as DSHiveCliTaskParams['hiveCliTaskExecutionType'])}
        >
          <option value="SCRIPT">脚本</option>
          <option value="FILE">文件</option>
        </select>
      </div>
      <div className="tc-field">
        <label>
          HiveSQL<span className="sm-required">*</span>
        </label>
        <textarea
          className="tc-code"
          value={params.hiveSql}
          onChange={e => set('hiveSql', e.target.value)}
          placeholder="INSERT INTO TABLE target SELECT * FROM source"
          rows={8}
        />
      </div>
      <div className="tc-field">
        <label>HiveCLI参数</label>
        <input
          type="text"
          value={params.hiveCliArgs}
          onChange={e => set('hiveCliArgs', e.target.value)}
          placeholder="--hivevar key=value"
        />
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function LinkisForm({ params, onChange }: TaskFormProps<DSLinkisTaskParams>) {
  const set = <K extends keyof DSLinkisTaskParams>(key: K, val: DSLinkisTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label className="tc-switch">
          <input type="checkbox" checked={params.useCustom} onChange={e => set('useCustom', e.target.checked)} />
          <span>自定义脚本</span>
        </label>
      </div>
      {params.useCustom ? (
        <div className="tc-field">
          <label>
            脚本<span className="sm-required">*</span>
          </label>
          <textarea
            className="tc-code"
            value={params.rawScript}
            onChange={e => set('rawScript', e.target.value)}
            placeholder="SELECT * FROM table"
            rows={8}
          />
        </div>
      ) : (
        <div className="tc-field">
          <label>JobContent</label>
          <textarea
            className="tc-code"
            value={params.linkisJobContent}
            onChange={e => set('linkisJobContent', e.target.value)}
            placeholder='{"code": "SELECT 1", "engineType": "spark"}'
            rows={6}
          />
        </div>
      )}
      <div className="tc-field">
        <label>参数脚本</label>
        <LocalParamsEditor params={params.paramScript} onChange={p => set('paramScript', p)} />
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>CPU配额</label>
          <input type="number" value={params.cpuQuota} onChange={e => set('cpuQuota', parseInt(e.target.value) || -1)} min={-1} />
        </div>
        <div className="tc-field">
          <label>最大内存(MB)</label>
          <input type="number" value={params.memoryMax} onChange={e => set('memoryMax', parseInt(e.target.value) || -1)} min={-1} />
        </div>
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function DataFactoryForm({ params, onChange }: TaskFormProps<DSDataFactoryTaskParams>) {
  const set = <K extends keyof DSDataFactoryTaskParams>(key: K, val: DSDataFactoryTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label>
          工厂名称<span className="sm-required">*</span>
        </label>
        <input type="text" value={params.factoryName} onChange={e => set('factoryName', e.target.value)} placeholder="Data Factory名称" />
      </div>
      <div className="tc-field">
        <label>资源组名称</label>
        <input
          type="text"
          value={params.resourceGroupName}
          onChange={e => set('resourceGroupName', e.target.value)}
          placeholder="资源组名称"
        />
      </div>
      <div className="tc-field">
        <label>Pipeline名称</label>
        <input type="text" value={params.pipelineName} onChange={e => set('pipelineName', e.target.value)} placeholder="Pipeline名称" />
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function RemoteShellForm({ params, onChange }: TaskFormProps<DSRemoteShellTaskParams>) {
  const set = <K extends keyof DSRemoteShellTaskParams>(key: K, val: DSRemoteShellTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label>SSH数据源</label>
        <DatasourceSelect
          value={params.datasource}
          typeValue="SSH"
          onChange={v => set('datasource', v)}
          onTypeChange={() => {}}
          datasources={MOCK_DATASOURCES}
          label="SSH数据源"
        />
      </div>
      <div className="tc-field">
        <label>
          脚本<span className="sm-required">*</span>
        </label>
        <textarea
          className="tc-code"
          value={params.rawScript}
          onChange={e => set('rawScript', e.target.value)}
          placeholder="#!/bin/bash&#10;echo 'Hello Remote'"
          rows={8}
        />
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>CPU配额</label>
          <input type="number" value={params.cpuQuota} onChange={e => set('cpuQuota', parseInt(e.target.value) || -1)} min={-1} />
        </div>
        <div className="tc-field">
          <label>最大内存(MB)</label>
          <input type="number" value={params.memoryMax} onChange={e => set('memoryMax', parseInt(e.target.value) || -1)} min={-1} />
        </div>
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}
