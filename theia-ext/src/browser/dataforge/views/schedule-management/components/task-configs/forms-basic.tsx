import React, { useEffect, useState } from 'react';
import { Plus, X } from 'lucide-react';
import type {
  DSHttpParam,
  DSShellTaskParams,
  DSSqlTaskParams,
  DSPythonTaskParams,
  DSHttpTaskParams,
  DSSubProcessTaskParams,
  DSProcedureTaskParams,
  DSDependentTaskParams,
  DSDependentTaskModel,
  DSDependentTaskItem,
  DSConditionsTaskParams,
  DSSwitchTaskParams,
  DSJavaTaskParams,
  DSWorkflowTaskNode
} from '../../../../types/dolphinscheduler';
import { MOCK_DATASOURCES } from '../../../../types/dolphinscheduler';
import { ResourceSelect } from './ResourceSelect';
import { LocalParamsEditor, StatementsEditor, DatasourceSelect, type TaskFormProps } from './form-kit';

export function ShellForm({ params, onChange }: TaskFormProps<DSShellTaskParams>) {
  const set = <K extends keyof DSShellTaskParams>(key: K, val: DSShellTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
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
        <label>
          脚本<span className="sm-required">*</span>
        </label>
        <textarea
          className="tc-code"
          value={params.rawScript}
          onChange={e => set('rawScript', e.target.value)}
          placeholder="#!/bin/bash&#10;echo 'Hello World'"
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

export function PythonForm({ params, onChange }: TaskFormProps<DSPythonTaskParams>) {
  const set = <K extends keyof DSPythonTaskParams>(key: K, val: DSPythonTaskParams[K]) => onChange({ ...params, [key]: val });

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
          placeholder="print('Hello World')"
          rows={8}
        />
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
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
    </>
  );
}

export function SqlForm({ params, onChange }: TaskFormProps<DSSqlTaskParams>) {
  const set = <K extends keyof DSSqlTaskParams>(key: K, val: DSSqlTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label>数据源</label>
        <DatasourceSelect
          value={params.datasource}
          typeValue={params.type}
          onChange={v => set('datasource', v)}
          onTypeChange={v => set('type', v)}
          datasources={MOCK_DATASOURCES}
          label="数据源"
        />
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>SQL类型</label>
          <div className="tc-radio-group">
            <label className="tc-radio">
              <input type="radio" name="sqlType" checked={params.sqlType === '0'} onChange={() => set('sqlType', '0')} />
              <span>查询</span>
            </label>
            <label className="tc-radio">
              <input type="radio" name="sqlType" checked={params.sqlType === '1'} onChange={() => set('sqlType', '1')} />
              <span>非查询</span>
            </label>
          </div>
        </div>
        {params.sqlType === '0' && (
          <div className="tc-field">
            <label>显示行数</label>
            <input type="number" value={params.displayRows} onChange={e => set('displayRows', parseInt(e.target.value) || 10)} min={1} />
          </div>
        )}
      </div>
      {params.type === 'HIVE' && (
        <div className="tc-field">
          <label>连接参数</label>
          <input type="text" value={params.connParams} onChange={e => set('connParams', e.target.value)} placeholder="Hive连接参数" />
        </div>
      )}
      <div className="tc-field">
        <label>
          SQL语句<span className="sm-required">*</span>
        </label>
        <textarea
          className="tc-code"
          value={params.sql}
          onChange={e => set('sql', e.target.value)}
          placeholder="SELECT * FROM table_name WHERE dt = '${biz_date}'"
          rows={8}
        />
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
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
  );
}

export function ProcedureForm({ params, onChange }: TaskFormProps<DSProcedureTaskParams>) {
  const set = <K extends keyof DSProcedureTaskParams>(key: K, val: DSProcedureTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-field">
        <label>数据源</label>
        <DatasourceSelect
          value={params.datasource}
          typeValue={params.type}
          onChange={v => set('datasource', v)}
          onTypeChange={v => set('type', v)}
          datasources={MOCK_DATASOURCES}
          label="数据源"
        />
      </div>
      <div className="tc-field">
        <label>
          存储过程语句<span className="sm-required">*</span>
        </label>
        <textarea
          className="tc-code"
          value={params.method}
          onChange={e => set('method', e.target.value)}
          placeholder="CALL procedure_name(param1, param2)"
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

export function HttpForm({ params, onChange }: TaskFormProps<DSHttpTaskParams>) {
  const set = <K extends keyof DSHttpTaskParams>(key: K, val: DSHttpTaskParams[K]) => onChange({ ...params, [key]: val });

  const addParam = () =>
    onChange({ ...params, httpParams: [...params.httpParams, { prop: '', httpParametersType: 'PARAMETER', value: '' }] });
  const removeParam = (i: number) => onChange({ ...params, httpParams: params.httpParams.filter((_, idx) => idx !== i) });
  const updateParam = (i: number, field: keyof DSHttpParam, value: string) => {
    const next = [...params.httpParams];
    next[i] = { ...next[i], [field]: value };
    onChange({ ...params, httpParams: next });
  };

  return (
    <>
      <div className="tc-field">
        <label>
          请求地址<span className="sm-required">*</span>
        </label>
        <input type="text" value={params.url} onChange={e => set('url', e.target.value)} placeholder="http://example.com/api" />
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>请求类型</label>
          <select value={params.httpMethod} onChange={e => set('httpMethod', e.target.value as DSHttpTaskParams['httpMethod'])}>
            <option value="GET">GET</option>
            <option value="POST">POST</option>
            <option value="PUT">PUT</option>
            <option value="DELETE">DELETE</option>
          </select>
        </div>
        <div className="tc-field">
          <label>校验条件</label>
          <select
            value={params.httpCheckCondition}
            onChange={e => set('httpCheckCondition', e.target.value as DSHttpTaskParams['httpCheckCondition'])}
          >
            <option value="STATUS_CODE_DEFAULT">状态码默认(200)</option>
            <option value="STATUS_CODE_CUSTOM">状态码自定义</option>
            <option value="BODY_CONTAINS">Body包含</option>
            <option value="BODY_NOT_CONTAINS">Body不包含</option>
          </select>
        </div>
      </div>
      {params.httpCheckCondition !== 'STATUS_CODE_DEFAULT' && (
        <div className="tc-field">
          <label>校验内容</label>
          <input type="text" value={params.condition} onChange={e => set('condition', e.target.value)} placeholder="校验条件值" />
        </div>
      )}
      <div className="tc-field">
        <label>请求参数</label>
        <div className="tc-dynamic-list">
          {params.httpParams.map((p, i) => (
            <div key={i} className="tc-dynamic-list__item">
              <input type="text" value={p.prop} onChange={e => updateParam(i, 'prop', e.target.value)} placeholder="参数名" />
              <select value={p.httpParametersType} onChange={e => updateParam(i, 'httpParametersType', e.target.value)}>
                <option value="PARAMETER">Parameter</option>
                <option value="HEADERS">Headers</option>
                <option value="BODY">Body</option>
              </select>
              <input type="text" value={p.value} onChange={e => updateParam(i, 'value', e.target.value)} placeholder="参数值" />
              <button className="tc-dynamic-list__remove" onClick={() => removeParam(i)}>
                <X size={12} />
              </button>
            </div>
          ))}
          <button className="tc-dynamic-list__add" onClick={addParam}>
            <Plus size={12} /> 添加参数
          </button>
        </div>
      </div>
      {(params.httpMethod === 'POST' || params.httpMethod === 'PUT') && (
        <div className="tc-field">
          <label>请求体</label>
          <textarea
            className="tc-code"
            value={params.httpBody}
            onChange={e => set('httpBody', e.target.value)}
            placeholder='{"key": "value"}'
            rows={6}
          />
        </div>
      )}
      <div className="tc-row">
        <div className="tc-field">
          <label>连接超时(ms)</label>
          <input
            type="number"
            value={params.connectTimeout}
            onChange={e => set('connectTimeout', parseInt(e.target.value) || 60000)}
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

export function JavaForm({ params, onChange, api }: TaskFormProps<DSJavaTaskParams>) {
  const set = <K extends keyof DSJavaTaskParams>(key: K, val: DSJavaTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <>
      <div className="tc-row">
        <div className="tc-field">
          <label>运行类型</label>
          <select value={params.runType} onChange={e => set('runType', e.target.value as DSJavaTaskParams['runType'])}>
            <option value="FAT_JAR">FAT_JAR</option>
            <option value="NORMAL_JAR">NORMAL_JAR</option>
          </select>
        </div>
        <div className="tc-field">
          <label className="tc-switch" style={{ marginTop: 20 }}>
            <input type="checkbox" checked={params.isModulePath} onChange={e => set('isModulePath', e.target.checked)} />
            <span>模块路径</span>
          </label>
        </div>
      </div>
      <div className="tc-field">
        <label>主Class</label>
        <input type="text" value={params.mainClass} onChange={e => set('mainClass', e.target.value)} placeholder="com.example.MainClass" />
      </div>
      {api ? (
        <ResourceSelect
          value={params.mainJar}
          onChange={val => set('mainJar', val)}
          api={api}
          label="主程序包"
          placeholder="请选择主程序包"
        />
      ) : (
        <div className="tc-field">
          <label>主程序包</label>
          <input type="text" value={params.mainJar} onChange={e => set('mainJar', e.target.value)} placeholder="hdfs:///path/to/jar" />
        </div>
      )}
      <div className="tc-field">
        <label>主参数</label>
        <textarea value={params.mainArgs} onChange={e => set('mainArgs', e.target.value)} placeholder="程序运行参数" rows={3} />
      </div>
      <div className="tc-field">
        <label>JVM参数</label>
        <textarea value={params.jvmArgs} onChange={e => set('jvmArgs', e.target.value)} placeholder="-Xmx1g -Xms512m" rows={2} />
      </div>
      <div className="tc-field">
        <label>自定义参数</label>
        <LocalParamsEditor params={params.localParams} onChange={p => set('localParams', p)} />
      </div>
    </>
  );
}

export function SubProcessForm({ params, onChange, workflowDefinitions }: TaskFormProps<DSSubProcessTaskParams>) {
  const set = <K extends keyof DSSubProcessTaskParams>(key: K, val: DSSubProcessTaskParams[K]) => onChange({ ...params, [key]: val });

  return (
    <div className="tc-field">
      <label>
        子工作流<span className="sm-required">*</span>
      </label>
      <select value={params.workflowDefinitionCode} onChange={e => set('workflowDefinitionCode', Number(e.target.value))}>
        <option value={0}>请选择子工作流</option>
        {(workflowDefinitions || []).map(wf => (
          <option key={wf.code} value={wf.code}>
            {wf.name}
          </option>
        ))}
      </select>
      <div className="tc-help-text">选择要嵌套的子工作流定义</div>
    </div>
  );
}

export function DependentForm({ params, onChange, allNodes, currentCode, workflowDefinitions, api }: TaskFormProps<DSDependentTaskParams>) {
  const dependence = params.dependence ?? {
    relation: 'AND' as const,
    dependTaskList: [] as DSDependentTaskModel[],
    failurePolicy: 'DEPENDENT_FAILURE_FAILURE' as const,
    checkInterval: 10,
    failureWaitingTime: 0
  };
  const [projects, setProjects] = useState<{ code: number; name: string }[]>([]);
  // 跨工作流上游任务码 -> 任务名，用于「任务名称」下拉回显真实上游名称
  const [taskNameMap, setTaskNameMap] = useState<Record<number, string>>({});
  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    // 汇总所有依赖项涉及的工作流（项目 + 工作流定义），拉取其任务清单以解析任务名
    const pairs = new Map<number, number>();
    dependence.dependTaskList.forEach(g => {
      g.dependItemList.forEach(it => {
        if (it.definitionCode && it.projectCode) pairs.set(it.definitionCode, it.projectCode);
      });
    });
    const entries = Array.from(pairs.entries());
    if (entries.length === 0) return;
    Promise.all(
      entries.map(([defCode, projCode]) =>
        api.workflowDefinition
          .detail(projCode, defCode)
          .then(res => res?.data?.taskNodes ?? [])
          .catch(() => [] as DSWorkflowTaskNode[])
      )
    ).then(taskSets => {
      if (cancelled) return;
      const map: Record<number, string> = {};
      taskSets.forEach(nodes =>
        nodes.forEach(n => {
          if (n && n.code) map[n.code] = n.name;
        })
      );
      setTaskNameMap(map);
    });
    return () => {
      cancelled = true;
    };
  }, [api]);
  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    api.project
      .list({ pageNo: 1, pageSize: 100 })
      .then((resp: unknown) => {
        if (cancelled) return;
        // 兼容两种返回结构：data 直接为数组，或为分页对象 { totalList: [...] }
        const raw = (resp as { data?: unknown })?.data;
        const list = Array.isArray(raw)
          ? raw
          : Array.isArray((raw as { totalList?: unknown })?.totalList)
            ? (raw as { totalList: { code: number; name: string }[] }).totalList
            : [];
        setProjects(list as { code: number; name: string }[]);
      })
      .catch(() => {
        /* 项目列表加载失败则仅显示项目编码 */
      });
    return () => {
      cancelled = true;
    };
  }, [api]);
  const patch = (p: Partial<typeof dependence>) => onChange({ ...params, dependence: { ...dependence, ...p } });
  const otherNodes = allNodes.filter(n => n.code !== currentCode);
  const workflowList = workflowDefinitions && workflowDefinitions.length > 0 ? workflowDefinitions : null;
  const nodeCodeSet = new Set(otherNodes.map(n => n.code));
  const workflowCodeSet = new Set((workflowList ?? []).map(wf => wf.code));
  const projectCodeSet = new Set(projects.map(p => p.code));

  const addGroup = () => {
    const next = [...dependence.dependTaskList, { dependItemList: [], relation: 'AND' as const }];
    patch({ dependTaskList: next });
  };
  const removeGroup = (gi: number) => patch({ dependTaskList: dependence.dependTaskList.filter((_, i) => i !== gi) });
  const addItem = (gi: number) => {
    const next = [...dependence.dependTaskList];
    const model = next[gi];
    next[gi] = {
      ...model,
      dependItemList: [
        ...model.dependItemList,
        {
          dependentType: 'DEPENDENT_ON_TASK' as const,
          projectCode: 0,
          definitionCode: workflowList ? workflowList[0].code : 0,
          depTaskCode: 0,
          cycle: 'day' as const,
          dateValue: 'today',
          parameterPassing: false
        }
      ]
    };
    patch({ dependTaskList: next });
  };
  const setGroupRelation = (gi: number, relation: 'AND' | 'OR') => {
    const next = [...dependence.dependTaskList];
    next[gi] = { ...next[gi], relation };
    patch({ dependTaskList: next });
  };
  const removeItem = (gi: number, ii: number) => {
    const next = [...dependence.dependTaskList];
    const model = next[gi];
    const dependItemList = model.dependItemList.filter((_, i) => i !== ii);
    if (dependItemList.length === 0) {
      next.splice(gi, 1);
    } else {
      next[gi] = { ...model, dependItemList };
    }
    patch({ dependTaskList: next });
  };
  const updateItem = (gi: number, ii: number, field: keyof DSDependentTaskItem, value: string | number | boolean) => {
    const next = [...dependence.dependTaskList];
    const model = next[gi];
    const dependItemList = [...model.dependItemList];
    dependItemList[ii] = { ...dependItemList[ii], [field]: value };
    next[gi] = { ...model, dependItemList };
    patch({ dependTaskList: next });
  };

  const cycleOptions: { value: DSDependentTaskItem['cycle']; label: string }[] = [
    { value: 'day', label: '天' },
    { value: 'hour', label: '小时' },
    { value: 'week', label: '周' },
    { value: 'month', label: '月' }
  ];
  const dateOptions: Record<string, { value: string; label: string }[]> = {
    day: [
      { value: 'today', label: '今天' },
      { value: 'last1Days', label: '前1天' },
      { value: 'last2Days', label: '前2天' },
      { value: 'last3Days', label: '前3天' },
      { value: 'last7Days', label: '前7天' }
    ],
    hour: [
      { value: 'currentHour', label: '当前小时' },
      { value: 'last1Hour', label: '前1小时' },
      { value: 'last2Hours', label: '前2小时' },
      { value: 'last3Hours', label: '前3小时' },
      { value: 'last24Hours', label: '前24小时' }
    ],
    week: [
      { value: 'thisWeek', label: '本周' },
      { value: 'lastWeek', label: '上周' },
      { value: 'thisWeekBegin', label: '本周周初' },
      { value: 'lastWeekBegin', label: '上周周初' },
      { value: 'lastWeekEnd', label: '上周周末' }
    ],
    month: [
      { value: 'thisMonth', label: '本月' },
      { value: 'lastMonth', label: '上月' },
      { value: 'thisMonthBegin', label: '本月初' },
      { value: 'lastMonthBegin', label: '上月初' },
      { value: 'lastMonthEnd', label: '上月末' }
    ]
  };

  return (
    <>
      <div className="tc-field">
        <label>依赖任务列表</label>
        <div className="tc-dynamic-list">
          {dependence.dependTaskList.map((group, gi) => (
            <div key={gi} className="tc-depend-group">
              <div className="tc-depend-group__head">
                <span className="tc-depend-group__title">依赖组 {gi + 1}</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <label className="tc-inline-select">
                    <span>组内关系</span>
                    <select
                      style={{ minWidth: 70 }}
                      value={group.relation}
                      onChange={e => setGroupRelation(gi, e.target.value as 'AND' | 'OR')}
                    >
                      <option value="AND">AND (且)</option>
                      <option value="OR">OR (或)</option>
                    </select>
                  </label>
                  <button className="tc-dynamic-list__remove" onClick={() => removeGroup(gi)} title="删除依赖组">
                    <X size={12} />
                  </button>
                </div>
              </div>
              {group.dependItemList.map((item, ii) => (
                <div key={ii} className="tc-depend-item">
                  <div className="tc-row">
                    <div className="tc-field">
                      <label>依赖类型</label>
                      <select
                        value={item.dependentType ?? 'DEPENDENT_ON_TASK'}
                        onChange={e => {
                          updateItem(gi, ii, 'dependentType', e.target.value);
                          // 切换依赖类型时重置目标任务
                          updateItem(gi, ii, 'depTaskCode', 0);
                        }}
                      >
                        <option value="DEPENDENT_ON_TASK">依赖于任务</option>
                        <option value="DEPENDENT_ON_WORKFLOW">依赖于工作流</option>
                      </select>
                    </div>
                    <div className="tc-field">
                      <label>
                        项目名称<span className="sm-required">*</span>
                      </label>
                      <select value={item.projectCode} onChange={e => updateItem(gi, ii, 'projectCode', Number(e.target.value))}>
                        {projects.length > 0 ? (
                          <>
                            <option value={0}>选择项目</option>
                            {projects.map(p => (
                              <option key={p.code} value={p.code}>
                                {p.name}
                              </option>
                            ))}
                            {item.projectCode !== 0 && !projectCodeSet.has(item.projectCode) && (
                              <option value={item.projectCode}>项目 #{item.projectCode}</option>
                            )}
                          </>
                        ) : (
                          <option value={item.projectCode}>项目 #{item.projectCode}</option>
                        )}
                      </select>
                    </div>
                  </div>
                  <div className="tc-row">
                    <div className="tc-field">
                      <label>
                        工作流名称<span className="sm-required">*</span>
                      </label>
                      <select value={item.definitionCode} onChange={e => updateItem(gi, ii, 'definitionCode', Number(e.target.value))}>
                        {workflowList && item.definitionCode !== 0 && !workflowCodeSet.has(item.definitionCode) && (
                          <option value={item.definitionCode}>工作流 #{item.definitionCode}</option>
                        )}
                        {workflowList ? (
                          workflowList.map(wf => (
                            <option key={wf.code} value={wf.code}>
                              {wf.name}
                            </option>
                          ))
                        ) : (
                          <option value={0}>当前工作流</option>
                        )}
                      </select>
                    </div>
                    <div className="tc-field">
                      <label>
                        任务名称<span className="sm-required">*</span>
                      </label>
                      <select value={item.depTaskCode} onChange={e => updateItem(gi, ii, 'depTaskCode', Number(e.target.value))}>
                        <option value={0}>选择任务</option>
                        {otherNodes.map(n => (
                          <option key={n.code} value={n.code}>
                            {n.name}
                          </option>
                        ))}
                        {item.depTaskCode !== 0 && !nodeCodeSet.has(item.depTaskCode) && (
                          <option value={item.depTaskCode}>
                            {taskNameMap[item.depTaskCode] ? taskNameMap[item.depTaskCode] : `任务 #${item.depTaskCode}（未在当前工作流）`}
                          </option>
                        )}
                      </select>
                    </div>
                  </div>
                  <div className="tc-field">
                    <label>
                      时间周期<span className="sm-required">*</span>
                    </label>
                    <div style={{ display: 'flex', gap: 4 }}>
                      <select
                        style={{ flex: 1 }}
                        value={item.cycle}
                        onChange={e => {
                          const cycle = e.target.value as DSDependentTaskItem['cycle'];
                          updateItem(gi, ii, 'cycle', cycle);
                          updateItem(gi, ii, 'dateValue', dateOptions[cycle][0].value);
                        }}
                      >
                        {cycleOptions.map(c => (
                          <option key={c.value} value={c.value}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                      <select style={{ flex: 1.4 }} value={item.dateValue} onChange={e => updateItem(gi, ii, 'dateValue', e.target.value)}>
                        {(dateOptions[item.cycle] || dateOptions.day).map(d => (
                          <option key={d.value} value={d.value}>
                            {d.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div className="tc-depend-item__foot">
                    <label className="tc-switch">
                      <input
                        type="checkbox"
                        checked={!!item.parameterPassing}
                        onChange={e => updateItem(gi, ii, 'parameterPassing', e.target.checked)}
                      />
                      <span>参数传递</span>
                    </label>
                    <button className="tc-dynamic-list__remove" onClick={() => removeItem(gi, ii)} title="删除依赖">
                      <X size={12} />
                    </button>
                  </div>
                </div>
              ))}
              <button className="tc-dynamic-list__add" onClick={() => addItem(gi)}>
                <Plus size={12} /> 添加依赖项
              </button>
            </div>
          ))}
          <button className="tc-dynamic-list__add" onClick={addGroup}>
            <Plus size={12} /> 添加依赖组
          </button>
        </div>
      </div>
      <div className="tc-field">
        <label>失败策略</label>
        <select
          value={dependence.failurePolicy}
          onChange={e => patch({ failurePolicy: e.target.value as 'DEPENDENT_FAILURE_FAILURE' | 'DEPENDENT_FAILURE_WAITING' })}
        >
          <option value="DEPENDENT_FAILURE_FAILURE">依赖失败则失败</option>
          <option value="DEPENDENT_FAILURE_WAITING">依赖失败则等待</option>
        </select>
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>检查间隔(秒)</label>
          <input
            type="number"
            value={dependence.checkInterval}
            onChange={e => patch({ checkInterval: parseInt(e.target.value) || 10 })}
            min={1}
          />
        </div>
        {dependence.failurePolicy === 'DEPENDENT_FAILURE_WAITING' && (
          <div className="tc-field">
            <label>等待时间(分钟)</label>
            <input
              type="number"
              value={dependence.failureWaitingTime}
              onChange={e => patch({ failureWaitingTime: parseInt(e.target.value) || 0 })}
              min={0}
            />
          </div>
        )}
      </div>
    </>
  );
}

export function ConditionsForm({ params, onChange, allNodes, currentCode }: TaskFormProps<DSConditionsTaskParams>) {
  const set = <K extends keyof DSConditionsTaskParams>(key: K, val: DSConditionsTaskParams[K]) => onChange({ ...params, [key]: val });
  const otherNodes = allNodes.filter(n => n.code !== currentCode);

  const addDep = () => set('dependTaskList', [...params.dependTaskList, { depTaskCode: 0, status: 'SUCCESS' as const }]);
  const removeDep = (i: number) =>
    set(
      'dependTaskList',
      params.dependTaskList.filter((_, idx) => idx !== i)
    );
  const updateDep = (i: number, field: string, value: number | string) => {
    const next = [...params.dependTaskList];
    next[i] = { ...next[i], [field]: value };
    set('dependTaskList', next);
  };

  return (
    <>
      <div className="tc-field">
        <label>前置任务检查条件</label>
        <div className="tc-dynamic-list">
          {params.dependTaskList.map((dep, i) => (
            <div key={i} className="tc-dynamic-list__item">
              <select value={dep.depTaskCode} onChange={e => updateDep(i, 'depTaskCode', Number(e.target.value))}>
                <option value={0}>选择前置任务</option>
                {otherNodes.map(n => (
                  <option key={n.code} value={n.code}>
                    {n.name}
                  </option>
                ))}
              </select>
              <select value={dep.status} onChange={e => updateDep(i, 'status', e.target.value)}>
                <option value="SUCCESS">成功</option>
                <option value="FAILURE">失败</option>
              </select>
              <button className="tc-dynamic-list__remove" onClick={() => removeDep(i)}>
                <X size={12} />
              </button>
            </div>
          ))}
          <button className="tc-dynamic-list__add" onClick={addDep}>
            <Plus size={12} /> 添加前置条件
          </button>
        </div>
      </div>
      <div className="tc-field">
        <label>条件关系</label>
        <div className="tc-radio-group">
          <label className="tc-radio">
            <input type="radio" name="condRelation" checked={params.relation === 'AND'} onChange={() => set('relation', 'AND')} />
            <span>AND</span>
          </label>
          <label className="tc-radio">
            <input type="radio" name="condRelation" checked={params.relation === 'OR'} onChange={() => set('relation', 'OR')} />
            <span>OR</span>
          </label>
        </div>
      </div>
      <div className="tc-row">
        <div className="tc-field">
          <label>成功分支流向</label>
          <select value={params.successBranch ?? 0} onChange={e => set('successBranch', Number(e.target.value) || null)}>
            <option value={0}>无</option>
            {otherNodes.map(n => (
              <option key={n.code} value={n.code}>
                {n.name}
              </option>
            ))}
          </select>
        </div>
        <div className="tc-field">
          <label>失败分支流向</label>
          <select value={params.failedBranch ?? 0} onChange={e => set('failedBranch', Number(e.target.value) || null)}>
            <option value={0}>无</option>
            {otherNodes.map(n => (
              <option key={n.code} value={n.code}>
                {n.name}
              </option>
            ))}
          </select>
        </div>
      </div>
    </>
  );
}

export function SwitchForm({ params, onChange, allNodes, currentCode }: TaskFormProps<DSSwitchTaskParams>) {
  const set = (val: Partial<DSSwitchTaskParams>) => onChange({ ...params, ...val });
  const otherNodes = allNodes.filter(n => n.code !== currentCode);
  const list = params.switchResult.dependTaskList;

  const addBranch = () => set({ switchResult: { ...params.switchResult, dependTaskList: [...list, { condition: '', nextNode: null }] } });
  const removeBranch = (i: number) => set({ switchResult: { ...params.switchResult, dependTaskList: list.filter((_, idx) => idx !== i) } });
  const updateBranch = (i: number, field: string, value: string | number | null) => {
    const next = [...list];
    next[i] = { ...next[i], [field]: value };
    set({ switchResult: { ...params.switchResult, dependTaskList: next } });
  };

  return (
    <>
      <div className="tc-field">
        <label>条件分支</label>
        <div className="tc-dynamic-list">
          {list.map((branch, i) => (
            <div key={i} className="tc-dynamic-list__item">
              <span className="tc-label-pair">
                <span>条件{i + 1}:</span>
              </span>
              <input
                type="text"
                value={branch.condition}
                onChange={e => updateBranch(i, 'condition', e.target.value)}
                placeholder="条件表达式"
                style={{ flex: 2 }}
              />
              <select value={branch.nextNode ?? 0} onChange={e => updateBranch(i, 'nextNode', Number(e.target.value) || null)}>
                <option value={0}>选择分支任务</option>
                {otherNodes.map(n => (
                  <option key={n.code} value={n.code}>
                    {n.name}
                  </option>
                ))}
              </select>
              <button className="tc-dynamic-list__remove" onClick={() => removeBranch(i)}>
                <X size={12} />
              </button>
            </div>
          ))}
          <button className="tc-dynamic-list__add" onClick={addBranch}>
            <Plus size={12} /> 添加条件分支
          </button>
        </div>
      </div>
      <div className="tc-field">
        <label>默认分支</label>
        <select
          value={params.switchResult.nextNode ?? 0}
          onChange={e => set({ switchResult: { ...params.switchResult, nextNode: Number(e.target.value) || null } })}
        >
          <option value={0}>无默认分支</option>
          {otherNodes.map(n => (
            <option key={n.code} value={n.code}>
              {n.name}
            </option>
          ))}
        </select>
        <div className="tc-help-text">所有条件都不满足时执行的分支</div>
      </div>
    </>
  );
}
