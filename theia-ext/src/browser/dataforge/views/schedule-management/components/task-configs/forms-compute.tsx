import React from 'react';
import { Plus, X } from 'lucide-react';
import type {
  DSSparkTaskParams,
  DSFlinkTaskParams,
  DSMrTaskParams,
  DSK8sTaskParams,
  DSFlinkStreamTaskParams,
  DSGrpcTaskParams,
  DSEmrTaskParams,
  DSZeppelinTaskParams,
  DSJupyterTaskParams,
  DSMlflowTaskParams,
  DSOpenmldbTaskParams,
  DSDvcTaskParams,
  DSDinkyTaskParams,
  DSSagemakerTaskParams,
  DSKubeflowTaskParams,
  DSAliyunServerlessSparkTaskParams
} from '../../../../types/dolphinscheduler';
import { ResourceSelect } from './ResourceSelect';
import { AppNameField, LocalParamsEditor, type TaskFormProps } from './form-kit';

export function SparkForm({ params, onChange, api, appName }: TaskFormProps<DSSparkTaskParams>) {
  const set = <K extends keyof DSSparkTaskParams>(key: K, val: DSSparkTaskParams[K]) => onChange({ ...params, [key]: val });
  const isSql = params.programType === 'SQL';

  return (
    <>
      <div className="tc-row">
        <div className="tc-field">
          <label>程序类型</label>
          <select value={params.programType} onChange={e => set('programType', e.target.value as DSSparkTaskParams['programType'])}>
            <option value="JAVA">JAVA</option>
            <option value="SCALA">SCALA</option>
            <option value="PYTHON">PYTHON</option>
            <option value="SQL">SQL</option>
          </select>
        </div>
        {isSql && (
          <div className="tc-field">
            <label>SQL执行类型</label>
            <select value={params.sqlExecutionType} onChange={e => set('sqlExecutionType', e.target.value as 'SCRIPT' | 'FILE')}>
              <option value="SCRIPT">脚本</option>
              <option value="FILE">文件</option>
            </select>
          </div>
        )}
      </div>
      {!isSql && (
        <div className="tc-field">
          <label>主Class</label>
          <input
            type="text"
            value={params.mainClass}
            onChange={e => set('mainClass', e.target.value)}
            placeholder="com.example.MainClass"
          />
        </div>
      )}
      {api ? (
        <ResourceSelect
          value={params.mainJar}
          onChange={val => set('mainJar', val)}
          api={api}
          label="主Jar包"
          placeholder="请选择主Jar包"
        />
      ) : (
        <div className="tc-field">
          <label>主Jar包</label>
          <input type="text" value={params.mainJar} onChange={e => set('mainJar', e.target.value)} placeholder="hdfs:///path/to/jar" />
        </div>
      )}
      {isSql && params.sqlExecutionType === 'SCRIPT' && (
        <div className="tc-field">
          <label>SQL脚本</label>
          <textarea
            className="tc-code"
            value={params.rawScript}
            onChange={e => set('rawScript', e.target.value)}
            placeholder="SELECT * FROM table"
            rows={6}
          />
        </div>
      )}
      <div className="tc-row">
        <div className="tc-field">
          <label>Master</label>
          <input type="text" value={params.master} onChange={e => set('master', e.target.value)} placeholder="yarn / spark://host:port" />
        </div>
        <div className="tc-field">
          <label>部署模式</label>
          <select value={params.deployMode} onChange={e => set('deployMode', e.target.value)}>
            <option value="cluster">cluster</option>
            <option value="client">client</option>
            <option value="local">local</option>
          </select>
        </div>
      </div>
      <AppNameField autoValue={appName} value={params.appName} placeholder="Spark Application" onChange={v => set('appName', v)} />
      <div className="tc-row">
        <div className="tc-field">
          <label>Driver核心数</label>
          <input type="number" value={params.driverCores} onChange={e => set('driverCores', parseInt(e.target.value) || 1)} min={1} />
        </div>
        <div className="tc-field">
          <label>Driver内存</label>
          <input type="text" value={params.driverMemory} onChange={e => set('driverMemory', e.target.value)} placeholder="512M" />
        </div>
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>Executor数量</label>
          <input type="number" value={params.numExecutors} onChange={e => set('numExecutors', parseInt(e.target.value) || 2)} min={1} />
        </div>
        <div className="tc-field">
          <label>Executor内存</label>
          <input type="text" value={params.executorMemory} onChange={e => set('executorMemory', e.target.value)} placeholder="2G" />
        </div>
      </div>
      <div className="tc-field">
        <label>Executor核心数</label>
        <input type="number" value={params.executorCores} onChange={e => set('executorCores', parseInt(e.target.value) || 2)} min={1} />
      </div>
      <div className="tc-field">
        <label>YARN队列</label>
        <input type="text" value={params.yarnQueue} onChange={e => set('yarnQueue', e.target.value)} placeholder="default" />
      </div>
      <div className="tc-field">
        <label>主参数</label>
        <textarea value={params.mainArgs} onChange={e => set('mainArgs', e.target.value)} placeholder="程序运行参数" rows={3} />
      </div>
      <div className="tc-field">
        <label>其他参数</label>
        <textarea value={params.others} onChange={e => set('others', e.target.value)} placeholder="--conf spark.xxx=yyy" rows={2} />
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function FlinkForm({ params, onChange, api, appName }: TaskFormProps<DSFlinkTaskParams>) {
  const set = <K extends keyof DSFlinkTaskParams>(key: K, val: DSFlinkTaskParams[K]) => onChange({ ...params, [key]: val });
  const isSql = params.programType === 'SQL';

  return (
    <>
      <div className="tc-field">
        <label>程序类型</label>
        <select value={params.programType} onChange={e => set('programType', e.target.value as DSFlinkTaskParams['programType'])}>
          <option value="JAVA">JAVA</option>
          <option value="SCALA">SCALA</option>
          <option value="PYTHON">PYTHON</option>
          <option value="SQL">SQL</option>
        </select>
      </div>
      {!isSql && (
        <div className="tc-field">
          <label>主Class</label>
          <input
            type="text"
            value={params.mainClass}
            onChange={e => set('mainClass', e.target.value)}
            placeholder="com.example.MainClass"
          />
        </div>
      )}
      {api ? (
        <ResourceSelect
          value={params.mainJar}
          onChange={val => set('mainJar', val)}
          api={api}
          label="主Jar包"
          placeholder="请选择主Jar包"
        />
      ) : (
        <div className="tc-field">
          <label>主Jar包</label>
          <input type="text" value={params.mainJar} onChange={e => set('mainJar', e.target.value)} placeholder="hdfs:///path/to/jar" />
        </div>
      )}
      <div className="tc-field">
        <label>部署模式</label>
        <select value={params.deployMode} onChange={e => set('deployMode', e.target.value)}>
          {isSql ? (
            <>
              <option value="cluster">cluster</option>
              <option value="local">local</option>
              <option value="standalone">standalone</option>
            </>
          ) : (
            <>
              <option value="cluster">cluster</option>
              <option value="application">application</option>
              <option value="local">local</option>
            </>
          )}
        </select>
      </div>
      {isSql && (
        <>
          <div className="tc-field">
            <label>初始化脚本</label>
            <textarea
              className="tc-code"
              value={params.initScript}
              onChange={e => set('initScript', e.target.value)}
              placeholder="SET table.sql-dialect=default;"
              rows={4}
            />
          </div>
          <div className="tc-field">
            <label>
              SQL脚本<span className="sm-required">*</span>
            </label>
            <textarea
              className="tc-code"
              value={params.rawScript}
              onChange={e => set('rawScript', e.target.value)}
              placeholder="INSERT INTO target SELECT * FROM source"
              rows={8}
            />
          </div>
        </>
      )}
      <div className="tc-field">
        <label>Flink版本</label>
        <select value={params.flinkVersion} onChange={e => set('flinkVersion', e.target.value)}>
          <option value="&lt;1.10">&lt;1.10</option>
          <option value="1.10-1.12">1.10-1.12</option>
          <option value="&gt;=1.12">&gt;=1.12</option>
        </select>
      </div>
      <AppNameField autoValue={appName} value={params.appName} placeholder="Flink Application" onChange={v => set('appName', v)} />
      <div className="tc-row">
        <div className="tc-field">
          <label>JobManager内存</label>
          <input type="text" value={params.jobManagerMemory} onChange={e => set('jobManagerMemory', e.target.value)} placeholder="1G" />
        </div>
        <div className="tc-field">
          <label>TaskManager内存</label>
          <input type="text" value={params.taskManagerMemory} onChange={e => set('taskManagerMemory', e.target.value)} placeholder="2G" />
        </div>
      </div>
      <div className="tc-row tc-row--3">
        <div className="tc-field">
          <label>Slot数</label>
          <input type="number" value={params.slot} onChange={e => set('slot', parseInt(e.target.value) || 1)} min={1} />
        </div>
        <div className="tc-field">
          <label>TaskManager数</label>
          <input type="number" value={params.taskManager} onChange={e => set('taskManager', parseInt(e.target.value) || 2)} min={1} />
        </div>
        <div className="tc-field">
          <label>并行度</label>
          <input type="number" value={params.parallelism} onChange={e => set('parallelism', parseInt(e.target.value) || 1)} min={1} />
        </div>
      </div>
      <div className="tc-field">
        <label>YARN队列</label>
        <input type="text" value={params.yarnQueue} onChange={e => set('yarnQueue', e.target.value)} placeholder="default" />
      </div>
      <div className="tc-field">
        <label>主参数</label>
        <textarea value={params.mainArgs} onChange={e => set('mainArgs', e.target.value)} placeholder="程序运行参数" rows={3} />
      </div>
      <div className="tc-field">
        <label>其他参数</label>
        <textarea value={params.others} onChange={e => set('others', e.target.value)} placeholder="-Dkey=value" rows={2} />
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function MrForm({ params, onChange, api, appName }: TaskFormProps<DSMrTaskParams>) {
  const set = <K extends keyof DSMrTaskParams>(key: K, val: DSMrTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label>程序类型</label>
        <select value={params.programType} onChange={e => set('programType', e.target.value as DSMrTaskParams['programType'])}>
          <option value="JAVA">JAVA</option>
          <option value="SCALA">SCALA</option>
          <option value="PYTHON">PYTHON</option>
        </select>
      </div>
      {params.programType !== 'PYTHON' && (
        <div className="tc-field">
          <label>主Class</label>
          <input
            type="text"
            value={params.mainClass}
            onChange={e => set('mainClass', e.target.value)}
            placeholder="com.example.MainClass"
          />
        </div>
      )}
      {api ? (
        <ResourceSelect
          value={params.mainJar}
          onChange={val => set('mainJar', val)}
          api={api}
          label="主Jar包"
          placeholder="请选择主Jar包"
        />
      ) : (
        <div className="tc-field">
          <label>主Jar包</label>
          <input type="text" value={params.mainJar} onChange={e => set('mainJar', e.target.value)} placeholder="hdfs:///path/to/jar" />
        </div>
      )}
      <AppNameField autoValue={appName} value={params.appName} placeholder="MapReduce Application" onChange={v => set('appName', v)} />
      <div className="tc-field">
        <label>主参数</label>
        <textarea value={params.mainArgs} onChange={e => set('mainArgs', e.target.value)} placeholder="程序运行参数" rows={3} />
      </div>
      <div className="tc-field">
        <label>YARN队列</label>
        <input type="text" value={params.yarnQueue} onChange={e => set('yarnQueue', e.target.value)} placeholder="default" />
      </div>
      <div className="tc-field">
        <label>其他参数</label>
        <textarea value={params.others} onChange={e => set('others', e.target.value)} placeholder="-Dmapred.xxx=yyy" rows={2} />
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function FlinkStreamForm({ params, onChange }: TaskFormProps<DSFlinkStreamTaskParams>) {
  const set = <K extends keyof DSFlinkStreamTaskParams>(key: K, val: DSFlinkStreamTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-row">
        <div className="tc-field">
          <label>程序类型</label>
          <select value={params.programType} onChange={e => set('programType', e.target.value as DSFlinkStreamTaskParams['programType'])}>
            <option value="JAVA">JAVA</option>
            <option value="SCALA">SCALA</option>
            <option value="PYTHON">PYTHON</option>
          </select>
        </div>
        <div className="tc-field">
          <label>Flink版本</label>
          <select value={params.flinkVersion} onChange={e => set('flinkVersion', e.target.value)}>
            <option value="&lt;1.10">&lt;1.10</option>
            <option value="1.10-1.12">1.10-1.12</option>
            <option value="&gt;=1.12">&gt;=1.12</option>
          </select>
        </div>
      </div>
      <div className="tc-field">
        <label>部署模式</label>
        <select value={params.deployMode} onChange={e => set('deployMode', e.target.value)}>
          <option value="cluster">cluster</option>
          <option value="local">local</option>
          <option value="standalone">standalone</option>
        </select>
      </div>
      <div className="tc-field">
        <label>SQL脚本</label>
        <textarea
          className="tc-code"
          value={params.rawScript}
          onChange={e => set('rawScript', e.target.value)}
          placeholder="INSERT INTO target SELECT * FROM source"
          rows={8}
        />
      </div>
      <div className="tc-field">
        <label>初始化脚本</label>
        <textarea
          className="tc-code"
          value={params.initScript}
          onChange={e => set('initScript', e.target.value)}
          placeholder="SET table.sql-dialect=default;"
          rows={4}
        />
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>JobManager内存</label>
          <input type="text" value={params.jobManagerMemory} onChange={e => set('jobManagerMemory', e.target.value)} placeholder="1G" />
        </div>
        <div className="tc-field">
          <label>TaskManager内存</label>
          <input type="text" value={params.taskManagerMemory} onChange={e => set('taskManagerMemory', e.target.value)} placeholder="2G" />
        </div>
      </div>
      <div className="tc-row tc-row--3">
        <div className="tc-field">
          <label>Slot数</label>
          <input type="number" value={params.slot} onChange={e => set('slot', parseInt(e.target.value) || 1)} min={1} />
        </div>
        <div className="tc-field">
          <label>TaskManager数</label>
          <input type="number" value={params.taskManager} onChange={e => set('taskManager', parseInt(e.target.value) || 2)} min={1} />
        </div>
        <div className="tc-field">
          <label>并行度</label>
          <input type="number" value={params.parallelism} onChange={e => set('parallelism', parseInt(e.target.value) || 1)} min={1} />
        </div>
      </div>
      <div className="tc-field">
        <label>YARN队列</label>
        <input type="text" value={params.yarnQueue} onChange={e => set('yarnQueue', e.target.value)} placeholder="default" />
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function K8sForm({ params, onChange }: TaskFormProps<DSK8sTaskParams>) {
  const set = <K extends keyof DSK8sTaskParams>(key: K, val: DSK8sTaskParams[K]) => onChange({ ...params, [key]: val });

  const addLabel = () => set('customizedLabels', [...params.customizedLabels, { key: '', value: '' }]);
  const removeLabel = (i: number) =>
    set(
      'customizedLabels',
      params.customizedLabels.filter((_, idx) => idx !== i)
    );
  const updateLabel = (i: number, field: 'key' | 'value', val: string) => {
    const next = [...params.customizedLabels];
    next[i] = { ...next[i], [field]: val };
    set('customizedLabels', next);
  };

  return (
    <>
      <div className="tc-field">
        <label>
          命名空间<span className="sm-required">*</span>
        </label>
        <input type="text" value={params.namespace} onChange={e => set('namespace', e.target.value)} placeholder="default" />
      </div>
      <div className="tc-field">
        <label>
          镜像地址<span className="sm-required">*</span>
        </label>
        <input type="text" value={params.image} onChange={e => set('image', e.target.value)} placeholder="nginx:latest" />
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>镜像拉取策略</label>
          <select
            value={params.imagePullPolicy}
            onChange={e => set('imagePullPolicy', e.target.value as DSK8sTaskParams['imagePullPolicy'])}
          >
            <option value="IfNotPresent">IfNotPresent</option>
            <option value="Always">Always</option>
            <option value="Never">Never</option>
          </select>
        </div>
        <div className="tc-field">
          <label>拉取密钥</label>
          <input type="text" value={params.pullSecret} onChange={e => set('pullSecret', e.target.value)} placeholder="registry-secret" />
        </div>
      </div>
      <div className="tc-field">
        <label>执行命令</label>
        <textarea value={params.command} onChange={e => set('command', e.target.value)} placeholder="/bin/sh -c" rows={2} />
      </div>
      <div className="tc-field">
        <label>命令参数</label>
        <textarea value={params.args} onChange={e => set('args', e.target.value)} placeholder="echo 'Hello K8S'" rows={2} />
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>最小CPU(核)</label>
          <input
            type="number"
            value={params.minCpuCores || ''}
            onChange={e => set('minCpuCores', parseFloat(e.target.value) || 0)}
            min={0}
            step={0.1}
          />
        </div>
        <div className="tc-field">
          <label>最小内存</label>
          <input
            type="text"
            value={params.minMemorySpace}
            onChange={e => set('minMemorySpace', e.target.value)}
            placeholder="100Mi / 1Gi"
          />
        </div>
      </div>
      <div className="tc-field">
        <label>自定义标签</label>
        <div className="tc-dynamic-list">
          {params.customizedLabels.map((lbl, i) => (
            <div key={i} className="tc-dynamic-list__item">
              <input type="text" value={lbl.key} onChange={e => updateLabel(i, 'key', e.target.value)} placeholder="标签键" />
              <input type="text" value={lbl.value} onChange={e => updateLabel(i, 'value', e.target.value)} placeholder="标签值" />
              <button className="tc-dynamic-list__remove" onClick={() => removeLabel(i)}>
                <X size={12} />
              </button>
            </div>
          ))}
          <button className="tc-dynamic-list__add" onClick={addLabel}>
            <Plus size={12} /> 添加标签
          </button>
        </div>
      </div>
    </>
  );
}

export function EmrForm({ params, onChange }: TaskFormProps<DSEmrTaskParams>) {
  const set = <K extends keyof DSEmrTaskParams>(key: K, val: DSEmrTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label>程序类型</label>
        <select value={params.programType} onChange={e => set('programType', e.target.value as DSEmrTaskParams['programType'])}>
          <option value="ADD_JOB_FLOW_STEPS">ADD_JOB_FLOW_STEPS</option>
          <option value="RUN_JOB_FLOW">RUN_JOB_FLOW</option>
          <option value="TERMINATE_JOB_FLOW">TERMINATE_JOB_FLOW</option>
          <option value="TERMINATE_CLUSTER">TERMINATE_CLUSTER</option>
        </select>
      </div>
      <div className="tc-field">
        <label>JobFlow定义JSON</label>
        <textarea
          className="tc-code"
          value={params.jobFlowDefinitionJSON}
          onChange={e => set('jobFlowDefinitionJSON', e.target.value)}
          placeholder='{"Steps": [{"Jar": "command-runner.jar", "Args": ["spark-submit", ...]}]}'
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

export function ZeppelinForm({ params, onChange }: TaskFormProps<DSZeppelinTaskParams>) {
  const set = <K extends keyof DSZeppelinTaskParams>(key: K, val: DSZeppelinTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label>
          RestEndpoint<span className="sm-required">*</span>
        </label>
        <input
          type="text"
          value={params.restEndpoint}
          onChange={e => set('restEndpoint', e.target.value)}
          placeholder="http://localhost:8080"
        />
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>用户名</label>
          <input type="text" value={params.username} onChange={e => set('username', e.target.value)} placeholder="admin" />
        </div>
        <div className="tc-field">
          <label>密码</label>
          <input type="password" value={params.password} onChange={e => set('password', e.target.value)} placeholder="密码" />
        </div>
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>
            Note ID<span className="sm-required">*</span>
          </label>
          <input type="text" value={params.noteId} onChange={e => set('noteId', e.target.value)} placeholder="2A94M5J1Z" />
        </div>
        <div className="tc-field">
          <label>Paragraph ID</label>
          <input type="text" value={params.paragraphId} onChange={e => set('paragraphId', e.target.value)} placeholder="留空执行整个Note" />
        </div>
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function JupyterForm({ params, onChange }: TaskFormProps<DSJupyterTaskParams>) {
  const set = <K extends keyof DSJupyterTaskParams>(key: K, val: DSJupyterTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label>
          脚本<span className="sm-required">*</span>
        </label>
        <textarea
          className="tc-code"
          value={params.rawScript}
          onChange={e => set('rawScript', e.target.value)}
          placeholder="print('Hello Jupyter')"
          rows={8}
        />
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>CPU配额</label>
          <input type="number" value={params.cpuQuota} onChange={e => set('cpuQuota', parseInt(e.target.value) || -1)} min={-1} />
          <div className="tc-help-text">-1 表示不限制</div>
        </div>
        <div className="tc-field">
          <label>最大内存(MB)</label>
          <input type="number" value={params.memoryMax} onChange={e => set('memoryMax', parseInt(e.target.value) || -1)} min={-1} />
          <div className="tc-help-text">-1 表示不限制</div>
        </div>
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function MlflowForm({ params, onChange }: TaskFormProps<DSMlflowTaskParams>) {
  const set = <K extends keyof DSMlflowTaskParams>(key: K, val: DSMlflowTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-row">
        <div className="tc-field">
          <label>MLflow任务类型</label>
          <select
            value={params.mlflowTaskType}
            onChange={e => set('mlflowTaskType', e.target.value as DSMlflowTaskParams['mlflowTaskType'])}
          >
            <option value="MLflow Projects">MLflow Projects</option>
            <option value="MLflow Models">MLflow Models</option>
            <option value="MLflow AutoML">MLflow AutoML</option>
          </select>
        </div>
        <div className="tc-field">
          <label>Tracking URI</label>
          <input
            type="text"
            value={params.mlflowTrackingUri}
            onChange={e => set('mlflowTrackingUri', e.target.value)}
            placeholder="http://127.0.0.1:5000"
          />
        </div>
      </div>
      {params.mlflowTaskType === 'MLflow Projects' && (
        <>
          <div className="tc-row">
            <div className="tc-field">
              <label>Job类型</label>
              <select
                value={params.mlflowJobType}
                onChange={e => set('mlflowJobType', e.target.value as DSMlflowTaskParams['mlflowJobType'])}
              >
                <option value="CustomProject">自定义项目</option>
                <option value="GitHubProject">GitHub项目</option>
              </select>
            </div>
            <div className="tc-field">
              <label>算法</label>
              <input type="text" value={params.algorithm} onChange={e => set('algorithm', e.target.value)} placeholder="svm" />
            </div>
          </div>
          <div className="tc-field">
            <label>自定义项目参数</label>
            <LocalParamsEditor params={params.mlflowCustomProjectParameters} onChange={p => set('mlflowCustomProjectParameters', p)} />
          </div>
        </>
      )}
      {params.mlflowTaskType === 'MLflow Models' && (
        <div className="tc-row">
          <div className="tc-field">
            <label>部署类型</label>
            <select value={params.deployType} onChange={e => set('deployType', e.target.value as DSMlflowTaskParams['deployType'])}>
              <option value="MLFLOW">MLFLOW</option>
              <option value="DOCKER">DOCKER</option>
            </select>
          </div>
          <div className="tc-field">
            <label>部署端口</label>
            <input type="text" value={params.deployPort} onChange={e => set('deployPort', e.target.value)} placeholder="7000" />
          </div>
        </div>
      )}
      {params.mlflowTaskType === 'MLflow AutoML' && (
        <div className="tc-field">
          <label>AutoML工具</label>
          <select value={params.automlTool} onChange={e => set('automlTool', e.target.value as DSMlflowTaskParams['automlTool'])}>
            <option value="flaml">FLAML</option>
          </select>
        </div>
      )}
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function OpenmldbForm({ params, onChange }: TaskFormProps<DSOpenmldbTaskParams>) {
  const set = <K extends keyof DSOpenmldbTaskParams>(key: K, val: DSOpenmldbTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-row">
        <div className="tc-field">
          <label>
            ZooKeeper地址<span className="sm-required">*</span>
          </label>
          <input type="text" value={params.zk} onChange={e => set('zk', e.target.value)} placeholder="localhost:2181" />
        </div>
        <div className="tc-field">
          <label>ZK路径</label>
          <input type="text" value={params.zkPath} onChange={e => set('zkPath', e.target.value)} placeholder="/openmldb" />
        </div>
      </div>
      <div className="tc-field">
        <label>执行模式</label>
        <select value={params.executeMode} onChange={e => set('executeMode', e.target.value as DSOpenmldbTaskParams['executeMode'])}>
          <option value="offline">离线</option>
          <option value="online">在线</option>
        </select>
      </div>
      <div className="tc-field">
        <label>
          SQL语句<span className="sm-required">*</span>
        </label>
        <textarea
          className="tc-code"
          value={params.sql}
          onChange={e => set('sql', e.target.value)}
          placeholder="SELECT * FROM table_name"
          rows={6}
        />
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function DvcForm({ params, onChange }: TaskFormProps<DSDvcTaskParams>) {
  const set = <K extends keyof DSDvcTaskParams>(key: K, val: DSDvcTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label>DVC任务类型</label>
        <select value={params.dvcTaskType} onChange={e => set('dvcTaskType', e.target.value as DSDvcTaskParams['dvcTaskType'])}>
          <option value="Upload">上传</option>
          <option value="Download">下载</option>
        </select>
      </div>
      <div className="tc-field">
        <label>DVC仓库</label>
        <input
          type="text"
          value={params.dvcRepository}
          onChange={e => set('dvcRepository', e.target.value)}
          placeholder="https://github.com/user/repo"
        />
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>版本</label>
          <input type="text" value={params.dvcVersion} onChange={e => set('dvcVersion', e.target.value)} placeholder="v1.0" />
        </div>
        <div className="tc-field">
          <label>数据路径</label>
          <input type="text" value={params.dvcDataPath} onChange={e => set('dvcDataPath', e.target.value)} placeholder="data/dataset" />
        </div>
      </div>
      <div className="tc-field">
        <label>存储URL</label>
        <input type="text" value={params.dvcStoreUrl} onChange={e => set('dvcStoreUrl', e.target.value)} placeholder="s3://bucket/path" />
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function DinkyForm({ params, onChange }: TaskFormProps<DSDinkyTaskParams>) {
  const set = <K extends keyof DSDinkyTaskParams>(key: K, val: DSDinkyTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label>Dinky地址</label>
        <input type="text" value={params.dinkyUrl} onChange={e => set('dinkyUrl', e.target.value)} placeholder="http://localhost:8888" />
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>
            Dinky任务ID<span className="sm-required">*</span>
          </label>
          <input type="number" value={params.dinkyTaskId} onChange={e => set('dinkyTaskId', parseInt(e.target.value) || 0)} min={0} />
        </div>
        <div className="tc-field">
          <label>任务类型</label>
          <input type="text" value={params.dinkyTaskType} onChange={e => set('dinkyTaskType', e.target.value)} placeholder="FlinkSQL" />
        </div>
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function SagemakerForm({ params, onChange }: TaskFormProps<DSSagemakerTaskParams>) {
  const set = <K extends keyof DSSagemakerTaskParams>(key: K, val: DSSagemakerTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-row">
        <div className="tc-field">
          <label>AWS区域</label>
          <input type="text" value={params.awsRegion} onChange={e => set('awsRegion', e.target.value)} placeholder="us-east-1" />
        </div>
        <div className="tc-field">
          <label>Job类型</label>
          <select
            value={params.sagemakerJobType}
            onChange={e => set('sagemakerJobType', e.target.value as DSSagemakerTaskParams['sagemakerJobType'])}
          >
            <option value="TrainingJob">TrainingJob</option>
            <option value="TransformJob">TransformJob</option>
            <option value="Endpoint">Endpoint</option>
          </select>
        </div>
      </div>
      <div className="tc-field">
        <label>Job配置JSON</label>
        <textarea
          className="tc-code"
          value={params.sagemakerJobConfigJSON}
          onChange={e => set('sagemakerJobConfigJSON', e.target.value)}
          placeholder='{"AlgorithmSpecification": {"TrainingImage": "...", "TrainingInputMode": "File"}}'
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

export function KubeflowForm({ params, onChange }: TaskFormProps<DSKubeflowTaskParams>) {
  const set = <K extends keyof DSKubeflowTaskParams>(key: K, val: DSKubeflowTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label>命名空间</label>
        <input
          type="text"
          value={params.kubeflowNamespace}
          onChange={e => set('kubeflowNamespace', e.target.value)}
          placeholder="kubeflow"
        />
      </div>
      <div className="tc-field">
        <label>
          Pipeline YAML<span className="sm-required">*</span>
        </label>
        <textarea
          className="tc-code"
          value={params.kubeflowPipelineYaml}
          onChange={e => set('kubeflowPipelineYaml', e.target.value)}
          placeholder="apiVersion: pipelines.kubeflow.org/v1alpha5"
          rows={8}
        />
      </div>
      <div className="tc-field">
        <label>Pipeline参数</label>
        <LocalParamsEditor params={params.kubeflowParameters} onChange={p => set('kubeflowParameters', p)} />
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function AliyunServerlessSparkForm({ params, onChange }: TaskFormProps<DSAliyunServerlessSparkTaskParams>) {
  const set = <K extends keyof DSAliyunServerlessSparkTaskParams>(key: K, val: DSAliyunServerlessSparkTaskParams[K]) =>
    onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label>
          RestEndpoint<span className="sm-required">*</span>
        </label>
        <input
          type="text"
          value={params.restEndpoint}
          onChange={e => set('restEndpoint', e.target.value)}
          placeholder="https://xxx.cn-hangzhou.aliyuncs.com"
        />
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>用户名</label>
          <input type="text" value={params.username} onChange={e => set('username', e.target.value)} placeholder="AccessKey ID" />
        </div>
        <div className="tc-field">
          <label>密码</label>
          <input type="password" value={params.password} onChange={e => set('password', e.target.value)} placeholder="AccessKey Secret" />
        </div>
      </div>
      <div className="tc-field">
        <label>Job ID</label>
        <input type="text" value={params.jobId} onChange={e => set('jobId', e.target.value)} placeholder="Spark Job ID" />
      </div>
      <div className="tc-field">
        <label>Job配置JSON</label>
        <textarea
          className="tc-code"
          value={params.sparkJobConfigJSON}
          onChange={e => set('sparkJobConfigJSON', e.target.value)}
          placeholder='{"name": "spark-job", "file": "oss://..."}'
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

export function GrpcForm({ params, onChange }: TaskFormProps<DSGrpcTaskParams>) {
  const set = <K extends keyof DSGrpcTaskParams>(key: K, val: DSGrpcTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label>
          请求地址<span className="sm-required">*</span>
        </label>
        <input type="text" value={params.url} onChange={e => set('url', e.target.value)} placeholder="localhost:50051" />
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>凭证类型</label>
          <select
            value={params.grpcCredentialType}
            onChange={e => set('grpcCredentialType', e.target.value as DSGrpcTaskParams['grpcCredentialType'])}
          >
            <option value="INSECURE">INSECURE</option>
            <option value="TLS">TLS</option>
            <option value="TOKEN">TOKEN</option>
          </select>
        </div>
        <div className="tc-field">
          <label>校验条件</label>
          <select
            value={params.grpcCheckCondition}
            onChange={e => set('grpcCheckCondition', e.target.value as DSGrpcTaskParams['grpcCheckCondition'])}
          >
            <option value="STATUS_CODE_DEFAULT">状态码默认</option>
            <option value="STATUS_CODE_CUSTOM">状态码自定义</option>
            <option value="BODY_CONTAINS">Body包含</option>
            <option value="BODY_NOT_CONTAINS">Body不包含</option>
          </select>
        </div>
      </div>
      {params.grpcCheckCondition !== 'STATUS_CODE_DEFAULT' && (
        <div className="tc-field">
          <label>校验内容</label>
          <input type="text" value={params.condition} onChange={e => set('condition', e.target.value)} placeholder="校验条件值" />
        </div>
      )}
      <div className="tc-field">
        <label>服务定义JSON</label>
        <textarea
          className="tc-code"
          value={params.grpcServiceDefinitionJSON}
          onChange={e => set('grpcServiceDefinitionJSON', e.target.value)}
          placeholder='{"service": "MyService", "method": "MyMethod"}'
          rows={6}
        />
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>连接超时(ms)</label>
          <input
            type="number"
            value={params.grpcConnectTimeoutMs}
            onChange={e => set('grpcConnectTimeoutMs', parseInt(e.target.value) || 60000)}
            min={0}
          />
        </div>
        <div className="tc-field">
          <label>Socket超时(ms)</label>
          <input
            type="number"
            value={params.socketTimeout}
            onChange={e => set('socketTimeout', parseInt(e.target.value) || 60000)}
            min={0}
          />
        </div>
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}
