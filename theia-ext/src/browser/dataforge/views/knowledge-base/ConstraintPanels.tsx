/**
 * 知识库「规范词表 / 形状约束」面板。
 *
 * 两者都读最新发布约束包的同一份详情（GET /api/ontology/releases/latest）：
 * - 规范词表：OWL 实体类 / 关系 / 枚举词表；
 * - 形状约束：SHACL 形状。
 *
 * 样式与资产管理「本体模型」共用 asset-catalog/OntologyPanel.css（同一套 .ontology-panel 视觉）。
 */

import React, { useState, useEffect, useCallback } from 'react';
import { RefreshCw, AlertCircle, ShieldCheck } from 'lucide-react';
import { ontologyApi } from '../../api/ontology';
import type { ReleaseDetailVO, ReleaseConstraints, ReleaseVocabulary } from '../../api/ontology';
import { splitEntityClasses, formatRelationDomains } from './vocabulary-view';
import '../asset-catalog/OntologyPanel.css';

/** 规范词表面板：最新发布约束包 g:vocab/{v} 里的 OWL 实体类 / 关系 / 枚举词表。 */
export const VocabularyPanel: React.FC = () => {
  const [release, setRelease] = useState<ReleaseDetailVO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const loadRelease = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await ontologyApi.latestRelease();
      if (res.code === 200 && res.data && res.data.outcome === 'ok' && res.data.data) {
        setRelease(res.data.data);
      } else {
        const detail = res.data?.error ? `${res.data.error.code} ${res.data.error.message}` : `HTTP ${res.code}`;
        setError(`规范词表读取失败: ${detail}`);
        setRelease(null);
      }
    } catch (err) {
      console.error('规范词表读取失败:', err);
      setError('规范词表读取失败：后端不可达或未授权');
      setRelease(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadRelease();
  }, [loadRelease]);

  const vocab: ReleaseVocabulary | null = release?.vocabulary || null;
  const classSplit = vocab ? splitEntityClasses(vocab.entityClasses) : { concrete: [], abstract: [] };
  const enumEntries = vocab
    ? Object.entries(vocab.vocabularies || {}).filter(([, value]) => Array.isArray(value))
    : [];

  return (
    <div className="ontology-panel">
      <div className="ontology-panel__header">
        <div className="ontology-panel__header-actions">
          {release && (
            <>
              <span className="ontology-panel__stat">约束包 {release.releaseVersion} · {release.status}</span>
              <span className="ontology-panel__stat">实体类 {release.entityClassCount}</span>
              <span className="ontology-panel__stat">关系 {release.relationCount}</span>
            </>
          )}
        </div>
        <button className="ontology-panel__btn" onClick={loadRelease} disabled={loading} title="刷新">
          <RefreshCw size={13} className={loading ? 'ontology-panel__spin' : ''} />
        </button>
      </div>

      {error && (
        <div className="ontology-panel__notice ontology-panel__notice--error">
          <AlertCircle size={13} />
          <span>{error}</span>
          <button className="ontology-panel__btn" onClick={loadRelease}>
            <RefreshCw size={12} />
            重试
          </button>
        </div>
      )}

      {!error && !vocab && (
        <div className="ontology-panel__detail">
          <div className="ontology-panel__detail-empty">{loading ? '读取中...' : '暂无已发布的规范词表'}</div>
        </div>
      )}

      {vocab && (
        <div className="ontology-panel__detail">
          {release!.publishedAt && (
            <div className="ontology-panel__release-head">
              <span className="ontology-panel__badge ontology-panel__badge--type">{release!.releaseVersion}</span>
              <span className="ontology-panel__badge">{release!.status}</span>
              <span className="ontology-panel__badge" title={release!.checksumSha256}>
                checksum {(release!.checksumSha256 || '').slice(0, 12)}…
              </span>
              <span className="ontology-panel__badge">发布于 {new Date(release!.publishedAt).toLocaleString()}</span>
            </div>
          )}
          {vocab.description && <p className="ontology-panel__description">{vocab.description}</p>}

      <div className="ontology-panel__section-title">实体类（OWL Class，{classSplit.concrete.length}）</div>
      <table className="ontology-panel__columns">
        <thead>
          <tr>
            <th>类</th>
            <th>说明</th>
            <th>允许的关系</th>
          </tr>
        </thead>
        <tbody>
          {classSplit.concrete.map(cls => (
            <tr key={cls.name}>
              <td className="ontology-panel__td-type">{cls.name}</td>
              <td>{cls.label || '—'}</td>
              <td>
                {(cls.relations || []).length > 0 ? (
                  <div className="ontology-panel__chips">
                    {cls.relations!.map(rel => (
                      <span key={rel} className="ontology-panel__badge">{rel}</span>
                    ))}
                  </div>
                ) : (
                  '—'
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {classSplit.abstract.length > 0 && (
        <>
          <div className="ontology-panel__section-title">
            抽象父类（类层次，不计实体数，{classSplit.abstract.length}）
          </div>
          <div className="ontology-panel__chips">
            {classSplit.abstract.map(cls => (
              <span key={cls.name} className="ontology-panel__badge" title={cls.label || cls.name}>
                {cls.name}
                {cls.label ? ` · ${cls.label}` : ''}
              </span>
            ))}
          </div>
        </>
      )}

      <div className="ontology-panel__section-title">关系（OWL Property，{vocab.relations.length}）</div>
      <table className="ontology-panel__columns">
        <thead>
          <tr>
            <th>关系</th>
            <th>定义域</th>
            <th>值域</th>
            <th>多值</th>
          </tr>
        </thead>
        <tbody>
          {vocab.relations.map(rel => (
            <tr key={rel.name}>
              <td className="ontology-panel__td-type">{rel.name}</td>
              <td>{formatRelationDomains(rel) || '—'}</td>
              <td>{rel.range || '—'}</td>
              <td>{rel.multiValued ? '✓' : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="ontology-panel__section-title">词表配置（封闭枚举集合，{enumEntries.length} 组）</div>
      <div className="ontology-panel__enum-list">
        {enumEntries.map(([key, values]) => (
          <div key={key} className="ontology-panel__enum-row">
            <span className="ontology-panel__enum-key">{key}</span>
            <div className="ontology-panel__chips">
              {(values as unknown[]).map(value => (
                <span key={String(value)} className="ontology-panel__badge">{String(value)}</span>
              ))}
            </div>
          </div>
        ))}
      </div>
        </div>
      )}
    </div>
  );
};

/** 形状约束面板：最新发布约束包 g:shapes/{v} 里的 SHACL 形状。 */
export const ShapesPanel: React.FC = () => {
  const [release, setRelease] = useState<ReleaseDetailVO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const loadRelease = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await ontologyApi.latestRelease();
      if (res.code === 200 && res.data && res.data.outcome === 'ok' && res.data.data) {
        setRelease(res.data.data);
      } else {
        const detail = res.data?.error ? `${res.data.error.code} ${res.data.error.message}` : `HTTP ${res.code}`;
        setError(`形状约束读取失败: ${detail}`);
        setRelease(null);
      }
    } catch (err) {
      console.error('形状约束读取失败:', err);
      setError('形状约束读取失败：后端不可达或未授权');
      setRelease(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadRelease();
  }, [loadRelease]);

  const constraints: ReleaseConstraints | null = release?.constraints || null;

  return (
    <div className="ontology-panel">
      <div className="ontology-panel__header">
        <div className="ontology-panel__header-actions">
          {constraints && (
            <>
              <span className="ontology-panel__stat">约束包 {release!.releaseVersion} · {release!.status}</span>
              <span className="ontology-panel__stat">形状 {constraints.shapes.length}</span>
            </>
          )}
        </div>
        <button className="ontology-panel__btn" onClick={loadRelease} disabled={loading} title="刷新">
          <RefreshCw size={13} className={loading ? 'ontology-panel__spin' : ''} />
        </button>
      </div>

      {error && (
        <div className="ontology-panel__notice ontology-panel__notice--error">
          <AlertCircle size={13} />
          <span>{error}</span>
          <button className="ontology-panel__btn" onClick={loadRelease}>
            <RefreshCw size={12} />
            重试
          </button>
        </div>
      )}

      {!error && !constraints && (
        <div className="ontology-panel__detail">
          <div className="ontology-panel__detail-empty">{loading ? '读取中...' : '暂无已发布的形状约束'}</div>
        </div>
      )}

      {constraints && (
        <div className="ontology-panel__detail">
          <div className="ontology-panel__release-head">
            <span className="ontology-panel__badge ontology-panel__badge--type">{release!.releaseVersion}</span>
            <span className="ontology-panel__badge">{release!.status}</span>
            <span className="ontology-panel__badge" title={release!.checksumSha256}>
              checksum {(release!.checksumSha256 || '').slice(0, 12)}…
            </span>
            {release!.publishedAt && (
              <span className="ontology-panel__badge">发布于 {new Date(release!.publishedAt).toLocaleString()}</span>
            )}
          </div>
          {constraints.description && (
            <div className="ontology-panel__shape-scope">
              <p className="ontology-panel__description">{constraints.description}</p>
            </div>
          )}
          <div className="ontology-panel__shape-grid">
            {constraints.shapes.map(shape => (
              <div key={shape.targetClass} className="ontology-panel__shape-card">
                <div className="ontology-panel__shape-title">
                  <ShieldCheck size={13} className="ontology-panel__icon--domain" />
                  sh:targetClass {shape.targetClass}
                </div>
                <div className="ontology-panel__shape-props">
                  {shape.properties.map(prop => (
                    <div key={prop.path} className="ontology-panel__shape-prop">
                      <code className="ontology-panel__shape-path">sh:path {prop.path}</code>
                      {prop.required && <span className="ontology-panel__badge ontology-panel__badge--pk">必填</span>}
                      {prop.minCount !== undefined && (
                        <span className="ontology-panel__badge">minCount {prop.minCount}</span>
                      )}
                      {prop.enum && prop.enum.length > 0 && (
                        <div className="ontology-panel__chips">
                          {prop.enum.map(value => (
                            <span key={value} className="ontology-panel__badge ontology-panel__badge--type">
                              {value}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
