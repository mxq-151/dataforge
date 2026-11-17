import React, { useEffect, useMemo, useState } from 'react';
import { Plus, Trash2, Workflow, X } from 'lucide-react';
import { useToast } from '../../components/Toast';
import { dataIntegrationService } from '../../services/data-integration-service';
import { projectService } from '../../services/project-service';
import type { ProjectInfo } from '../../api/devProject';
import { useAuth } from '../../contexts/AuthContext';
import type { IntegrationOptionsVO, IntegrationTaskDTO, IntegrationTaskVO } from '../../api/dataIntegration';
import type { FormState, TableForm } from './integration-shared';
import {
  DynamicFields,
  FILE_SINK_COMPRESSION,
  ParamsEditor,
  emptyTable,
  parseColumns,
  toTableForm,
  toStringRecord
} from './integration-shared';

// ------------------------------------------------------------------ 任务编辑弹窗

export interface TaskEditorProps {
  options: IntegrationOptionsVO;
  task: IntegrationTaskVO | null;
  onClose: () => void;
  onSaved: () => void;
}

export const TaskEditor: React.FC<TaskEditorProps> = ({ options, task, onClose, onSaved }) => {
  const toast = useToast();
  const { user } = useAuth();
  const [saving, setSaving] = useState(false);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [projectError, setProjectError] = useState<string | null>(null);

  const [form, setForm] = useState<FormState>(() => {
    if (task) {
      const extra = task.extraParams || {};
      return {
        id: task.id,
        taskName: task.taskName,
        taskCode: task.taskCode,
        description: task.description || '',
        projectId: task.projectId ?? '',
        clusterType: task.clusterType,
        jobMode: task.jobMode || 'BATCH',
        triggerType: task.triggerType || 'MANUAL',
        triggerConfig: task.triggerConfig || '',
        sourceType: task.sourceType,
        sourceConfig: toStringRecord(task.sourceConfig),
        targetType: task.targetType,
        targetConfig: toStringRecord(task.targetConfig),
        tables: task.tables && task.tables.length > 0 ? task.tables.map(toTableForm) : [emptyTable()],
        readParallelism: task.readParallelism || 1,
        writeParallelism: task.writeParallelism || 1,
        paramMode: 'kv',
        paramRows: Object.entries(extra).map(([key, value]) => ({
          key,
          value: value === null || value === undefined ? '' : String(value)
        })),
        paramJson: JSON.stringify(extra, null, 2)
      };
    }
    return {
      taskName: '',
      taskCode: '',
      description: '',
      projectId: '',
      clusterType: options.clusterTypes[0]?.code || 'flink-standalone',
      jobMode: 'BATCH',
      triggerType: 'MANUAL',
      triggerConfig: '',
      sourceType: options.sourceTypes[0]?.code || 'mysql',
      sourceConfig: {},
      targetType: options.targetTypes[0]?.code || 'mysql',
      targetConfig: {},
      tables: [emptyTable()],
      readParallelism: 1,
      writeParallelism: 1,
      paramMode: 'kv',
      paramRows: [{ key: '', value: '' }],
      paramJson: '{}'
    };
  });

  // 参数行少于一行时给一个空行，避免无法输入
  useEffect(() => {
    if (form.paramMode === 'kv' && form.paramRows.length === 0) {
      setForm(prev => ({ ...prev, paramRows: [{ key: '', value: '' }] }));
    }
  }, [form.paramMode, form.paramRows.length]);

  // 项目下拉与「开发助手」共用 /development/project/list：后端不做用户过滤，
  // 这里按登录用户的 projectCodes 收敛可见范围（超管全量），与开发助手项目列表一致。
  useEffect(() => {
    let active = true;
    setProjectsLoading(true);
    setProjectError(null);
    projectService
      .list({ current: 1, size: 100 })
      .then(res => {
        if (!active) return;
        if (res.code !== 200) throw new Error(res.message || '获取项目列表失败');
        setProjects(res.data?.records || []);
      })
      .catch(e => {
        if (active) setProjectError(e instanceof Error ? e.message : '获取项目列表失败');
      })
      .finally(() => {
        if (active) setProjectsLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const visibleProjects = useMemo(() => {
    if (user?.isSuperAdmin) return projects;
    const allowed = user?.projectCodes;
    if (!allowed || allowed.length === 0) return [];
    return projects.filter(project => allowed.some(pc => pc.projectCode === project.projectCode));
  }, [projects, user?.isSuperAdmin, user?.projectCodes]);

  const sourceTypeMeta = options.sourceTypes.find(item => item.code === form.sourceType);
  const targetTypeMeta = options.targetTypes.find(item => item.code === form.targetType);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm(prev => ({ ...prev, [key]: value }));

  const patchTable = (uid: string, patch: Partial<TableForm>) =>
    setForm(prev => ({
      ...prev,
      tables: prev.tables.map(item => (item.uid === uid ? { ...item, ...patch } : item))
    }));

  const addTable = () => setForm(prev => ({ ...prev, tables: [...prev.tables, emptyTable()] }));

  const removeTable = (uid: string) =>
    setForm(prev => (prev.tables.length <= 1 ? prev : { ...prev, tables: prev.tables.filter(item => item.uid !== uid) }));

  const resolveExtraParams = (): Record<string, unknown> | null => {
    if (form.paramMode === 'json') {
      try {
        const parsed = JSON.parse(form.paramJson || '{}');
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          toast.error('额外参数 JSON 必须是对象');
          return null;
        }
        return parsed as Record<string, unknown>;
      } catch (e) {
        toast.error(`额外参数 JSON 解析失败：${(e as Error).message}`);
        return null;
      }
    }
    const result: Record<string, unknown> = {};
    form.paramRows.forEach(row => {
      const key = row.key.trim();
      if (key) result[key] = row.value;
    });
    return result;
  };

  const pickConfig = (config: Record<string, string>, fields: { key: string }[]) => {
    const result: Record<string, string> = {};
    fields.forEach(field => {
      const value = config[field.key];
      if (value !== undefined && String(value).trim() !== '') {
        result[field.key] = String(value).trim();
      }
    });
    return result;
  };

  const handleSave = async () => {
    if (!form.taskName.trim()) {
      toast.error('任务名称不能为空');
      return;
    }
    if (!form.projectId) {
      toast.error('请选择所属项目（项目编码将作为数据血缘 namespace）');
      return;
    }
    if (!form.targetType) {
      toast.error('请选择目标端类型');
      return;
    }

    const missing: string[] = [];
    (sourceTypeMeta?.readFields || []).forEach(field => {
      if (field.required && !String(form.sourceConfig[field.key] || '').trim()) {
        missing.push(`源端-${field.label}`);
      }
    });
    (targetTypeMeta?.writeFields || []).forEach(field => {
      if (field.required && !String(form.targetConfig[field.key] || '').trim()) {
        missing.push(`目标端-${field.label}`);
      }
    });
    if (missing.length > 0) {
      toast.error(`请填写必填参数：${missing.join('、')}`);
      return;
    }

    // 文件系统目标端：格式与压缩算法必须兼容（后端保存时同样会校验）
    if (form.targetType === 'hdfs' || form.targetType === 's3') {
      const format = String(form.targetConfig.format || 'parquet').toLowerCase();
      const compression = String(form.targetConfig.compression || '').toLowerCase();
      const allowed = FILE_SINK_COMPRESSION[format];
      if (!allowed) {
        toast.error(`不支持的文件格式：${format}，可选：${Object.keys(FILE_SINK_COMPRESSION).join(' / ')}`);
        return;
      }
      if (compression && compression !== 'auto' && !allowed.includes(compression)) {
        toast.error(`文件格式 ${format} 不支持压缩算法 ${compression}，可选：${allowed.join(' / ')}`);
        return;
      }
    }

    if (form.tables.length === 0) {
      toast.error('至少需要配置一张需要同步的表');
      return;
    }
    const tables = form.tables.map(item => ({
      sourceTable: item.sourceTable.trim(),
      excludeColumns: parseColumns(item.excludeColumnsText)
    }));
    const seenTables = new Set<string>();
    for (let i = 0; i < tables.length; i++) {
      const table = tables[i].sourceTable;
      if (!table) {
        toast.error(`第 ${i + 1} 行的源表不能为空`);
        return;
      }
      // 表清单前缀语义随源端类型不同：库名（MySQL/PG/OceanBase）/ schema（SQL Server/Db2）/ 不允许前缀（Oracle）
      const dot = table.indexOf('.');
      const configuredDb = String(form.sourceConfig.database || '').trim();
      if (dot >= 0) {
        const prefix = table.slice(0, dot).trim();
        const tablePart = table.slice(dot + 1).trim();
        if (!tablePart) {
          toast.error(`第 ${i + 1} 行源表「${table}」缺少表名`);
          return;
        }
        if (form.sourceType === 'oracle') {
          toast.error(`第 ${i + 1} 行源表「${table}」不要带前缀，Oracle 的 schema 请在源端配置里填写`);
          return;
        }
        if (
          (form.sourceType === 'mysql' ||
            form.sourceType === 'postgresql' ||
            form.sourceType === 'oceanbase' ||
            form.sourceType === 'mongodb' ||
            form.sourceType === 'tidb') &&
          configuredDb &&
          prefix.toLowerCase() !== configuredDb.toLowerCase()
        ) {
          toast.error(`第 ${i + 1} 行源表「${table}」的库名与源端数据库「${configuredDb}」不一致，请只填表名`);
          return;
        }
      }
      const normalized = table.toLowerCase();
      if (seenTables.has(normalized)) {
        toast.error(`源表「${table}」重复配置，请只保留一条`);
        return;
      }
      seenTables.add(normalized);
    }

    const extraParams = resolveExtraParams();
    if (!extraParams) return;

    const payload: IntegrationTaskDTO = {
      id: form.id,
      taskName: form.taskName.trim(),
      taskCode: form.taskCode.trim() || undefined,
      description: form.description.trim(),
      projectId: Number(form.projectId),
      sourceType: form.sourceType,
      sourceConfig: pickConfig(form.sourceConfig, sourceTypeMeta?.readFields || []),
      targetType: form.targetType,
      targetConfig: pickConfig(form.targetConfig, targetTypeMeta?.writeFields || []),
      tables: tables.map((item, index) => ({ ...item, sortNo: index })),
      clusterType: form.clusterType,
      readParallelism: Number(form.readParallelism) || 1,
      writeParallelism: Number(form.writeParallelism) || 1,
      jobMode: form.jobMode,
      triggerType: form.triggerType,
      triggerConfig: form.triggerType === 'CRON' ? form.triggerConfig : '',
      extraParams
    };

    setSaving(true);
    try {
      if (form.id) {
        await dataIntegrationService.update(payload);
      } else {
        await dataIntegrationService.create(payload);
      }
      toast.info(form.id ? '任务已保存，重新上线后生效' : '任务已创建（草稿）');
      onSaved();
      onClose();
    } catch {
      // 错误已由全局 apiErrorHandler 提示
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="di-modal-overlay" onClick={onClose}>
      <div className="di-modal di-modal--editor" onClick={e => e.stopPropagation()}>
        <div className="di-modal__header">
          <div className="di-modal__title">
            <Workflow size={16} />
            <span>{form.id ? '编辑数据集成任务' : '新建数据集成任务'}</span>
          </div>
          <button className="di-btn di-btn--ghost di-btn--icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="di-modal__body">
          <section className="di-section">
            <h4 className="di-section__title">基本信息</h4>
            <div className="di-form__grid">
              <label className="di-field">
                <span className="di-field__label">
                  任务名称<em className="di-field__required">*</em>
                </span>
                <input
                  className="di-input"
                  value={form.taskName}
                  placeholder="如：订单库同步到数仓"
                  onChange={e => set('taskName', e.target.value)}
                />
              </label>
              <label className="di-field">
                <span className="di-field__label">任务编码</span>
                <input
                  className="di-input"
                  value={form.taskCode}
                  placeholder="留空自动生成"
                  onChange={e => set('taskCode', e.target.value)}
                />
              </label>
              <label className="di-field">
                <span className="di-field__label">
                  运行集群<em className="di-field__required">*</em>
                </span>
                <select className="di-input di-select" value={form.clusterType} onChange={e => set('clusterType', e.target.value)}>
                  {options.clusterTypes.map(item => (
                    <option key={item.code} value={item.code}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="di-field">
                <span className="di-field__label">作业模式</span>
                <select className="di-input di-select" value={form.jobMode} onChange={e => set('jobMode', e.target.value)}>
                  {options.jobModes.map(item => (
                    <option key={item.code} value={item.code}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="di-field">
                <span className="di-field__label">触发方式</span>
                <select className="di-input di-select" value={form.triggerType} onChange={e => set('triggerType', e.target.value)}>
                  {options.triggerTypes.map(item => (
                    <option key={item.code} value={item.code}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
              {form.triggerType === 'CRON' && (
                <label className="di-field">
                  <span className="di-field__label">Cron 表达式</span>
                  <input
                    className="di-input"
                    value={form.triggerConfig}
                    placeholder="0 0 2 * * ?"
                    onChange={e => set('triggerConfig', e.target.value)}
                  />
                </label>
              )}
              <label className="di-field">
                <span className="di-field__label">
                  所属项目<em className="di-field__required">*</em>
                </span>
                <select
                  className="di-input di-select"
                  value={form.projectId}
                  disabled={projectsLoading}
                  onChange={e => set('projectId', e.target.value ? Number(e.target.value) : '')}
                >
                  <option value="">
                    {projectsLoading ? '加载中...' : visibleProjects.length === 0 ? '暂无可选项目' : '请选择所属项目'}
                  </option>
                  {form.projectId !== '' && !visibleProjects.some(item => item.id === form.projectId) && (
                    <option value={form.projectId}>
                      {task?.projectName || task?.projectCode || `项目#${form.projectId}`}（当前不可见）
                    </option>
                  )}
                  {visibleProjects.map(item => (
                    <option key={item.id} value={item.id}>
                      {item.projectName}（{item.projectCode}）
                    </option>
                  ))}
                </select>
                <span className={`di-form__hint ${form.id && !form.projectId ? 'di-form__hint--warn' : ''}`}>
                  {form.id && !form.projectId
                    ? '该历史任务未记录所属项目，请补齐后再保存/上线'
                    : projectError || '项目列表与开发助手一致；项目编码将作为血缘 namespace'}
                </span>
              </label>
              <label className="di-field di-field--wide">
                <span className="di-field__label">描述</span>
                <textarea
                  className="di-input di-textarea"
                  rows={2}
                  value={form.description}
                  placeholder="任务用途、口径说明等"
                  onChange={e => set('description', e.target.value)}
                />
              </label>
            </div>
          </section>

          <section className="di-section">
            <h4 className="di-section__title">
              源端配置
              <select
                className="di-input di-select di-section__select"
                value={form.sourceType}
                onChange={e => {
                  set('sourceType', e.target.value);
                  set('sourceConfig', {});
                }}
              >
                {options.sourceTypes.map(item => (
                  <option key={item.code} value={item.code}>
                    {item.label}
                  </option>
                ))}
              </select>
            </h4>
            <DynamicFields
              fields={sourceTypeMeta?.readFields || []}
              value={form.sourceConfig}
              onChange={next => set('sourceConfig', next)}
            />
          </section>

          <section className="di-section">
            <h4 className="di-section__title">
              目标端配置
              <select
                className="di-input di-select di-section__select"
                value={form.targetType}
                onChange={e => {
                  set('targetType', e.target.value);
                  set('targetConfig', {});
                }}
              >
                {options.targetTypes.map(item => (
                  <option key={item.code} value={item.code}>
                    {item.label}
                  </option>
                ))}
              </select>
            </h4>
            <DynamicFields
              fields={targetTypeMeta?.writeFields || []}
              value={form.targetConfig}
              onChange={next => set('targetConfig', next)}
            />
          </section>

          <section className="di-section">
            <h4 className="di-section__title">
              需要同步的表（{form.tables.length}）<span className="di-section__hint">目标标识由服务端按命名模板推导，无需逐表配置</span>
              <button type="button" className="di-btn di-btn--secondary di-btn--xs" onClick={addTable}>
                <Plus size={12} /> 添加表
              </button>
            </h4>
            <div className="di-tables">
              <div className="di-tables__head">
                <span />
                <span>
                  {form.sourceType === 'sqlserver' || form.sourceType === 'db2'
                    ? '源表名（可填 schema.表名）'
                    : form.sourceType === 'oracle'
                      ? '源表名（schema 由源端配置决定）'
                      : form.sourceType === 'mongodb'
                        ? '集合名（库名由源端数据库决定）'
                        : '源表名（库名由源端数据库决定）'}
                </span>
                <span>排除字段（逗号分隔，可留空）</span>
                <span />
              </div>
              {form.tables.map((table, index) => (
                <div key={table.uid} className="di-tables__row">
                  <span className="di-tables__index">{index + 1}</span>
                  <input
                    className="di-input"
                    value={table.sourceTable}
                    placeholder={form.sourceType === 'sqlserver' || form.sourceType === 'db2' ? '如 dbo.orders' : '如 orders'}
                    onChange={e => patchTable(table.uid, { sourceTable: e.target.value })}
                  />
                  <input
                    className="di-input"
                    value={table.excludeColumnsText}
                    placeholder="如 id, create_time"
                    onChange={e => patchTable(table.uid, { excludeColumnsText: e.target.value })}
                  />
                  <button
                    type="button"
                    className="di-btn di-btn--ghost di-btn--icon"
                    title={form.tables.length <= 1 ? '至少保留一张表' : '删除该表'}
                    disabled={form.tables.length <= 1}
                    onClick={() => removeTable(table.uid)}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              ))}
            </div>
          </section>

          <section className="di-section">
            <h4 className="di-section__title">读写并行度</h4>
            <div className="di-form__grid">
              <label className="di-field">
                <span className="di-field__label">读并行度</span>
                <input
                  className="di-input"
                  type="number"
                  min={1}
                  value={form.readParallelism}
                  onChange={e => set('readParallelism', Number(e.target.value))}
                />
              </label>
              <label className="di-field">
                <span className="di-field__label">写并行度</span>
                <input
                  className="di-input"
                  type="number"
                  min={1}
                  value={form.writeParallelism}
                  onChange={e => set('writeParallelism', Number(e.target.value))}
                />
              </label>
            </div>
          </section>

          <section className="di-section">
            <h4 className="di-section__title">其他参数（动态透传）</h4>
            <ParamsEditor
              rows={form.paramRows}
              jsonText={form.paramJson}
              mode={form.paramMode}
              onRowsChange={rows => set('paramRows', rows)}
              onJsonChange={text => set('paramJson', text)}
              onModeChange={mode => set('paramMode', mode)}
            />
          </section>
        </div>
        <div className="di-modal__footer">
          <button className="di-btn di-btn--secondary" onClick={onClose}>
            取消
          </button>
          <button className="di-btn di-btn--primary" disabled={saving} onClick={handleSave}>
            {saving ? '保存中...' : '保存'}
          </button>
        </div>
      </div>
    </div>
  );
};
