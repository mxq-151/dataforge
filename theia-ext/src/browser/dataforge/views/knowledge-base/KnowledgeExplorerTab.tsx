/**
 * 知识探索：在同一个不可变发布版上执行资源搜索、只读 SPARQL、推理与业务 Schema 查看。
 *
 * 所有发布态请求都显式携带顶部选中的 publishVersion；切换版本时清空旧结果，避免把
 * 不同版本的命中、图查询或推理结论混在一起。业务 Schema 是动态业务结构，不是 OWL 词表。
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Braces,
  BrainCircuit,
  ChevronRight,
  Database,
  LoaderCircle,
  Play,
  RotateCw,
  Search,
  SearchCode,
  Waypoints
} from 'lucide-react';
import { ApiError } from '../../api';
import { ontologyApi } from '../../api/ontology';
import type {
  BusinessSchemaVO,
  PublishVersionVO,
  ReasoningResultVO,
  SearchHit,
  SearchResultVO,
  SparqlResultVO
} from '../../api/ontology';
import './KnowledgeExplorerTab.css';

type ExplorerTab = 'search' | 'sparql' | 'reasoning' | 'schema';

interface ExplorerError {
  message: string;
  code: number | null;
}

interface SearchCriteria {
  query: string;
  entityType: string;
  domains: string;
  layers: string;
}

interface LastSearch {
  criteria: SearchCriteria;
  offset: number;
}

interface CapabilityState {
  loading: boolean;
  intents: string[];
  error: string | null;
  usingFallback: boolean;
}

const ENTITY_TYPES = [
  'BusinessEntity',
  'BusinessRelation',
  'BusinessTerm',
  'Metric',
  'CleaningRule',
  'QualityRule',
  'SourceEntity'
] as const;

const FALLBACK_INTENT = 'relation-path';
const SEARCH_PAGE_SIZE = 20;
const DEFAULT_SPARQL = 'SELECT ?s ?p ?o WHERE { ?s ?p ?o } LIMIT 20';

const TABS: Array<{ key: ExplorerTab; label: string; icon: React.ReactNode }> = [
  { key: 'search', label: '资源搜索', icon: <Search size={13} /> },
  { key: 'sparql', label: 'SPARQL', icon: <Waypoints size={13} /> },
  { key: 'reasoning', label: '推理', icon: <BrainCircuit size={13} /> },
  { key: 'schema', label: '业务 Schema', icon: <Braces size={13} /> }
];

function toExplorerError(error: unknown): ExplorerError {
  if (error instanceof ApiError) {
    return { code: error.code, message: error.message || `请求失败（${error.code}）` };
  }
  if (error instanceof Error) {
    return { code: null, message: error.message || '请求失败' };
  }
  return { code: null, message: String(error || '请求失败') };
}

function unwrap<T>(response: { code: number; message?: string; data: T }, fallback: string): T {
  if (response.code !== 200 || response.data === null || response.data === undefined) {
    throw new Error(response.message || fallback);
  }
  return response.data;
}

function formatJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatTime(value?: string | null): string {
  if (!value) {
    return '-';
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function formatScore(score?: number | null): string {
  return typeof score === 'number' && Number.isFinite(score) ? score.toFixed(4) : '-';
}

function splitSeeds(value: string): string[] {
  const seen = new Set<string>();
  return value
    .split(/[,，\n\r]+/)
    .map(item => item.trim())
    .filter(item => {
      if (!item || seen.has(item)) {
        return false;
      }
      seen.add(item);
      return true;
    });
}

function normalizeFilter(value: string): string {
  return value
    .split(/[,，]/)
    .map(item => item.trim())
    .filter(Boolean)
    .join(',');
}

/**
 * 把注释、字符串和合法 IRI 替换为空白，仅保留用于语句类型判断的代码。
 * 这样既支持 `# 注释`，也不会误删 IRI 中的 # 或字符串里的写操作关键字。
 */
function maskSparqlNonCode(input: string): string {
  let output = '';
  let index = 0;

  while (index < input.length) {
    const char = input[index];
    const next = input[index + 1];

    if (char === '#') {
      while (index < input.length && input[index] !== '\n' && input[index] !== '\r') {
        output += ' ';
        index += 1;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      const triple = input.slice(index, index + 3) === char.repeat(3);
      const delimiter = triple ? char.repeat(3) : char;
      output += ' '.repeat(delimiter.length);
      index += delimiter.length;
      while (index < input.length) {
        if (input[index] === '\\') {
          output += '  ';
          index += 2;
          continue;
        }
        if (input.startsWith(delimiter, index)) {
          output += ' '.repeat(delimiter.length);
          index += delimiter.length;
          break;
        }
        output += input[index] === '\n' || input[index] === '\r' ? input[index] : ' ';
        index += 1;
      }
      continue;
    }

    if (char === '<' && next && !/\s/.test(next)) {
      const iri = /^<[^<>\s]*>/.exec(input.slice(index));
      if (iri) {
        output += ' '.repeat(iri[0].length);
        index += iri[0].length;
        continue;
      }
    }

    output += char;
    index += 1;
  }

  return output;
}

/** 仅允许带 PREFIX 序言的 SELECT / ASK；同时拦截分号后追加的更新语句。 */
export function validateReadOnlySparql(query: string): string | null {
  const code = maskSparqlNonCode(query);
  let prologue = code.trim();
  if (!prologue) {
    return '请输入 SPARQL 查询。';
  }

  // PREFIX / BASE 后的 IRI 已被掩码；逐个移除序言关键字与前缀名即可找到查询类型。
  for (;;) {
    const prefix = /^PREFIX\s+[^\s:]*:/i.exec(prologue);
    const base = /^BASE\b/i.exec(prologue);
    const match = prefix ?? base;
    if (!match) {
      break;
    }
    prologue = prologue.slice(match[0].length).trim();
  }

  const firstKeyword = /^([A-Za-z]+)/.exec(prologue)?.[1]?.toUpperCase();
  if (firstKeyword !== 'SELECT' && firstKeyword !== 'ASK') {
    return '仅允许只读 SELECT 或 ASK 查询；INSERT、DELETE 等写操作已被阻止。';
  }

  if (
    /(?<![\w?:$])(?:INSERT|DELETE|DROP|CLEAR|LOAD|CREATE|MOVE|COPY|ADD)\b/i.test(code)
  ) {
    return '查询中包含写操作关键字，仅允许只读 SELECT / ASK。';
  }
  return null;
}

function sparqlCellText(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  return typeof value === 'object' ? formatJson(value) : String(value);
}

const LoadingState: React.FC<{ label: string }> = ({ label }) => (
  <div className="ke__state ke__state--loading" role="status">
    <LoaderCircle size={18} className="ke__spin" />
    <span>{label}</span>
  </div>
);

const EmptyState: React.FC<{ title: string; detail?: string }> = ({ title, detail }) => (
  <div className="ke__state">
    <SearchCode size={22} />
    <div className="ke__state-title">{title}</div>
    {detail && <div className="ke__state-detail">{detail}</div>}
  </div>
);

interface ErrorNoticeProps {
  error: ExplorerError;
  onRetry?: () => void;
  retryLabel?: string;
  selectedVersion: number | null;
  projectionRetrying: boolean;
  onRetryProjection: () => void;
}

const ErrorNotice: React.FC<ErrorNoticeProps> = ({
  error,
  onRetry,
  retryLabel = '重试',
  selectedVersion,
  projectionRetrying,
  onRetryProjection
}) => {
  const graphHint =
    error.code === 410
      ? '所选发布版的图已不可用，或版本已被淘汰（410）。'
      : error.code === 503
        ? '图服务暂不可用，或投影尚未就绪（503）。'
        : null;

  return (
    <div className="ke__error" role="alert">
      <div className="ke__error-body">
        <strong>{graphHint || '请求失败'}</strong>
        <span>{error.message}</span>
      </div>
      <div className="ke__error-actions">
        {error.code === 503 && selectedVersion !== null && (
          <button
            type="button"
            className="biz-model__btn ke__btn ke__btn--small"
            onClick={onRetryProjection}
            disabled={projectionRetrying}
          >
            <RotateCw size={12} className={projectionRetrying ? 'ke__spin' : undefined} />
            重试投影
          </button>
        )}
        {onRetry && (
          <button
            type="button"
            className="biz-model__btn ke__btn ke__btn--small"
            onClick={onRetry}
          >
            {retryLabel}
          </button>
        )}
      </div>
    </div>
  );
};

const KnowledgeExplorerTab: React.FC = () => {
  const [activeTab, setActiveTab] = useState<ExplorerTab>('search');

  // 发布版本初始化与全局选择。
  const [versions, setVersions] = useState<PublishVersionVO[]>([]);
  const [currentVersion, setCurrentVersion] = useState<number | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [versionLoading, setVersionLoading] = useState(true);
  const [versionError, setVersionError] = useState<ExplorerError | null>(null);
  const [versionReload, setVersionReload] = useState(0);
  const selectedVersionRef = useRef<number | null>(null);
  selectedVersionRef.current = selectedVersion;

  // 搜索状态。
  const [searchForm, setSearchForm] = useState<SearchCriteria>({
    query: '',
    entityType: '',
    domains: '',
    layers: ''
  });
  const [lastSearch, setLastSearch] = useState<LastSearch | null>(null);
  const [searchResult, setSearchResult] = useState<SearchResultVO | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<ExplorerError | null>(null);
  const [expandedHits, setExpandedHits] = useState<Set<string>>(new Set());
  const searchSeq = useRef(0);

  // SPARQL 状态。
  const [sparqlQuery, setSparqlQuery] = useState(DEFAULT_SPARQL);
  const [lastSparqlQuery, setLastSparqlQuery] = useState<string | null>(null);
  const [sparqlResult, setSparqlResult] = useState<SparqlResultVO | null>(null);
  const [sparqlLoading, setSparqlLoading] = useState(false);
  const [sparqlError, setSparqlError] = useState<ExplorerError | null>(null);
  const sparqlSeq = useRef(0);

  // 推理状态。
  const [capabilityReload, setCapabilityReload] = useState(0);
  const [capabilities, setCapabilities] = useState<CapabilityState>({
    loading: true,
    intents: [],
    error: null,
    usingFallback: false
  });
  const [intent, setIntent] = useState('');
  const [seedsText, setSeedsText] = useState('');
  const [depth, setDepth] = useState(1);
  const [limit, setLimit] = useState(50);
  const [reasoningResult, setReasoningResult] = useState<ReasoningResultVO | null>(null);
  const [reasoningLoading, setReasoningLoading] = useState(false);
  const [reasoningError, setReasoningError] = useState<ExplorerError | null>(null);
  const reasoningSeq = useRef(0);

  // 业务 Schema 状态。
  const [schema, setSchema] = useState<BusinessSchemaVO | null>(null);
  const [schemaLoading, setSchemaLoading] = useState(false);
  const [schemaError, setSchemaError] = useState<ExplorerError | null>(null);
  const schemaSeq = useRef(0);
  const schemaLoadedVersion = useRef<number | null>(null);

  // 投影重试与轻量结果提示。
  const [projectionRetrying, setProjectionRetrying] = useState(false);
  const [projectionNotice, setProjectionNotice] = useState<{
    kind: 'ok' | 'error';
    text: string;
  } | null>(null);

  /** 同时初始化 current 与 versions；current 的 404 是“尚无当前版”的正常情况。 */
  useEffect(() => {
    let cancelled = false;
    setVersionLoading(true);

    const load = async () => {
      const [currentSettled, versionsSettled] = await Promise.allSettled([
        ontologyApi.getPublishCurrent(),
        ontologyApi.listPublishVersions(20)
      ]);
      if (cancelled) {
        return;
      }

      const failures: ExplorerError[] = [];
      let nextCurrent: number | null = null;
      let nextVersions: PublishVersionVO[] | null = null;

      if (currentSettled.status === 'fulfilled') {
        try {
          const data = unwrap(currentSettled.value, '当前发布版读取失败');
          nextCurrent = Number(data.publishVersion ?? data.stateRevision) || null;
        } catch (error) {
          const parsed = toExplorerError(error);
          if (parsed.code !== 404) {
            failures.push(parsed);
          }
        }
      } else {
        const parsed = toExplorerError(currentSettled.reason);
        if (parsed.code !== 404) {
          failures.push(parsed);
        }
      }

      if (versionsSettled.status === 'fulfilled') {
        try {
          const data = unwrap(versionsSettled.value, '发布版本列表读取失败');
          nextVersions = Array.isArray(data) ? data : [];
        } catch (error) {
          const parsed = toExplorerError(error);
          if (parsed.code !== 404) {
            failures.push(parsed);
          }
        }
      } else {
        const parsed = toExplorerError(versionsSettled.reason);
        if (parsed.code !== 404) {
          failures.push(parsed);
        }
      }

      if (nextVersions) {
        setVersions(nextVersions);
      }
      setCurrentVersion(nextCurrent);
      setVersionError(
        failures.length > 0
          ? {
              code: failures[0].code,
              message: failures.map(item => item.message).join('；')
            }
          : null
      );

      const available = new Set<number>(nextVersions?.map(item => item.publishVersion) ?? []);
      if (nextCurrent !== null) {
        available.add(nextCurrent);
      }
      const firstVersion = nextVersions?.[0]?.publishVersion ?? nextCurrent;

      setSelectedVersion(previous => {
        // 版本列表失败不等于旧版本失效；保留用户选择，current 读取成功时仍可加入下拉。
        if (previous !== null && nextVersions === null) {
          return previous;
        }
        if (previous !== null && available.has(previous)) {
          return previous;
        }
        if (nextCurrent !== null && available.has(nextCurrent)) {
          return nextCurrent;
        }
        return firstVersion ?? null;
      });
      setVersionLoading(false);
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [versionReload]);

  const versionNumbers = useMemo(() => {
    const values = new Set<number>(versions.map(item => item.publishVersion));
    if (currentVersion !== null) {
      values.add(currentVersion);
    }
    return Array.from(values).sort((a, b) => b - a);
  }, [versions, currentVersion]);

  const versionByNumber = useMemo(() => {
    const map = new Map<number, PublishVersionVO>();
    versions.forEach(item => map.set(item.publishVersion, item));
    return map;
  }, [versions]);

  /** 版本切换：在绘制前让所有在途请求失效，并清空旧版本结果。 */
  useLayoutEffect(() => {
    searchSeq.current += 1;
    sparqlSeq.current += 1;
    reasoningSeq.current += 1;
    schemaSeq.current += 1;

    setLastSearch(null);
    setSearchResult(null);
    setSearchLoading(false);
    setSearchError(null);
    setExpandedHits(new Set());

    setLastSparqlQuery(null);
    setSparqlResult(null);
    setSparqlLoading(false);
    setSparqlError(null);

    setReasoningResult(null);
    setReasoningLoading(false);
    setReasoningError(null);
    setCapabilities({ loading: true, intents: [], error: null, usingFallback: false });
    setIntent('');

    setSchema(null);
    setSchemaLoading(false);
    setSchemaError(null);
    schemaLoadedVersion.current = null;

    setProjectionNotice(null);
  }, [selectedVersion]);

  /** 能力清单本身不带版本，但按要求随版本切换重新装载；无版本时不发请求。 */
  useEffect(() => {
    let cancelled = false;
    if (selectedVersion === null) {
      setCapabilities({ loading: false, intents: [], error: null, usingFallback: false });
      setIntent('');
      return () => {
        cancelled = true;
      };
    }

    setCapabilities({ loading: true, intents: [], error: null, usingFallback: false });
    setIntent('');

    const loadCapabilities = async () => {
      try {
        const response = await ontologyApi.getReasoningCapabilities();
        const data = unwrap(response, '推理能力清单读取失败');
        if (cancelled) {
          return;
        }
        const intents = Array.isArray(data.intents) ? data.intents.filter(Boolean) : [];
        setCapabilities({ loading: false, intents, error: null, usingFallback: false });
        setIntent(previous => (intents.includes(previous) ? previous : intents[0] ?? ''));
      } catch (error) {
        if (cancelled) {
          return;
        }
        const parsed = toExplorerError(error);
        setCapabilities({
          loading: false,
          intents: [FALLBACK_INTENT],
          error: parsed.message,
          usingFallback: true
        });
        setIntent(FALLBACK_INTENT);
      }
    };

    void loadCapabilities();
    return () => {
      cancelled = true;
    };
  }, [selectedVersion, capabilityReload]);

  const runSearch = useCallback(
    async (criteria: SearchCriteria, offset: number) => {
      const version = selectedVersion;
      if (version === null) {
        return;
      }
      const query = criteria.query.trim();
      if (!query) {
        searchSeq.current += 1;
        setSearchLoading(false);
        setSearchResult(null);
        setExpandedHits(new Set());
        setSearchError({ code: null, message: '请输入搜索关键词。' });
        return;
      }

      const seq = ++searchSeq.current;
      setSearchLoading(true);
      setSearchError(null);
      setSearchResult(null);
      setExpandedHits(new Set());

      try {
        const filters: Record<string, string> = {};
        const domains = normalizeFilter(criteria.domains);
        const layers = normalizeFilter(criteria.layers);
        if (domains) {
          filters.domains = domains;
        }
        if (layers) {
          filters.layers = layers;
        }

        const response = await ontologyApi.searchResources({
          publishVersion: version,
          query,
          entityType: criteria.entityType || undefined,
          limit: SEARCH_PAGE_SIZE,
          offset,
          ...(Object.keys(filters).length > 0 ? { filters } : {})
        });
        if (seq !== searchSeq.current || selectedVersionRef.current !== version) {
          return;
        }
        const data = unwrap(response, '资源搜索失败');
        setSearchResult(data);
      } catch (error) {
        if (seq !== searchSeq.current || selectedVersionRef.current !== version) {
          return;
        }
        setSearchResult(null);
        setSearchError(toExplorerError(error));
      } finally {
        if (seq === searchSeq.current && selectedVersionRef.current === version) {
          setSearchLoading(false);
        }
      }
    },
    [selectedVersion]
  );

  const handleSearchSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const criteria = { ...searchForm, query: searchForm.query.trim() };
    setLastSearch({ criteria, offset: 0 });
    void runSearch(criteria, 0);
  };

  const changeSearchOffset = (offset: number) => {
    if (!lastSearch || offset < 0) {
      return;
    }
    const next = { criteria: lastSearch.criteria, offset };
    setLastSearch(next);
    void runSearch(next.criteria, offset);
  };

  const toggleHit = (key: string) => {
    setExpandedHits(previous => {
      const next = new Set(previous);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const runSparql = useCallback(
    async (queryText: string) => {
      const version = selectedVersion;
      if (version === null) {
        return;
      }
      // 新的提交（即使未通过校验）也要使在途旧查询失效，防止旧结果晚于错误返回。
      sparqlSeq.current += 1;
      setSparqlLoading(false);
      setSparqlResult(null);
      const validationError = validateReadOnlySparql(queryText);
      if (validationError) {
        setSparqlError({ code: null, message: validationError });
        return;
      }

      const seq = ++sparqlSeq.current;
      setLastSparqlQuery(queryText);
      setSparqlLoading(true);
      setSparqlError(null);
      setSparqlResult(null);

      try {
        const response = await ontologyApi.querySparql({
          publishVersion: version,
          query: queryText,
          limit: 100,
          timeoutMs: 5000
        });
        if (seq !== sparqlSeq.current || selectedVersionRef.current !== version) {
          return;
        }
        setSparqlResult(unwrap(response, 'SPARQL 查询失败'));
      } catch (error) {
        if (seq !== sparqlSeq.current || selectedVersionRef.current !== version) {
          return;
        }
        setSparqlError(toExplorerError(error));
      } finally {
        if (seq === sparqlSeq.current && selectedVersionRef.current === version) {
          setSparqlLoading(false);
        }
      }
    },
    [selectedVersion]
  );

  const runReasoning = useCallback(async () => {
    const version = selectedVersion;
    if (version === null) {
      return;
    }
    const seeds = splitSeeds(seedsText);
    // 与 SPARQL 相同：校验失败的新提交也必须作废旧的在途推理。
    reasoningSeq.current += 1;
    setReasoningLoading(false);
    setReasoningResult(null);
    if (!intent.trim()) {
      setReasoningError({ code: null, message: '请选择推理 intent。' });
      return;
    }
    if (seeds.length === 0) {
      setReasoningError({ code: null, message: '请至少输入一个种子 assetId（逗号或换行分隔）。' });
      return;
    }
    if (!Number.isInteger(depth) || depth < 1 || depth > 3) {
      setReasoningError({ code: null, message: '推理深度必须为 1 到 3。' });
      return;
    }
    if (!Number.isInteger(limit) || limit < 1) {
      setReasoningError({ code: null, message: '结果上限必须是大于等于 1 的整数。' });
      return;
    }

    const seq = ++reasoningSeq.current;
    setReasoningLoading(true);
    setReasoningError(null);
    setReasoningResult(null);

    try {
      const response = await ontologyApi.infer({
        publishVersion: version,
        intent,
        seeds,
        depth,
        limit
      });
      if (seq !== reasoningSeq.current || selectedVersionRef.current !== version) {
        return;
      }
      const data = unwrap(response, '推理失败');
      setReasoningResult({ ...data, inferences: Array.isArray(data.inferences) ? data.inferences : [] });
    } catch (error) {
      if (seq !== reasoningSeq.current || selectedVersionRef.current !== version) {
        return;
      }
      setReasoningError(toExplorerError(error));
    } finally {
      if (seq === reasoningSeq.current && selectedVersionRef.current === version) {
        setReasoningLoading(false);
      }
    }
  }, [selectedVersion, intent, seedsText, depth, limit]);

  const loadSchema = useCallback(async () => {
    const version = selectedVersion;
    if (version === null) {
      return;
    }
    const seq = ++schemaSeq.current;
    schemaLoadedVersion.current = version;
    setSchemaLoading(true);
    setSchemaError(null);

    try {
      const response = await ontologyApi.getBusinessSchema(version);
      if (seq !== schemaSeq.current || selectedVersionRef.current !== version) {
        return;
      }
      setSchema(unwrap(response, '业务 Schema 读取失败'));
    } catch (error) {
      if (seq !== schemaSeq.current || selectedVersionRef.current !== version) {
        return;
      }
      setSchema(null);
      setSchemaError(toExplorerError(error));
    } finally {
      if (seq === schemaSeq.current && selectedVersionRef.current === version) {
        setSchemaLoading(false);
      }
    }
  }, [selectedVersion]);

  useEffect(() => {
    if (selectedVersion !== null && schemaLoadedVersion.current !== selectedVersion) {
      void loadSchema();
    }
  }, [selectedVersion, loadSchema]);

  const retryProjection = useCallback(async () => {
    const version = selectedVersion;
    if (version === null) {
      return;
    }
    setProjectionRetrying(true);
    setProjectionNotice(null);
    try {
      const response = await ontologyApi.retryProjection(version);
      const data = unwrap(response, '投影重试失败');
      if (selectedVersionRef.current !== version) {
        return;
      }
      const failed = data.projected === false || data.projectionState === 'FAILED';
      const state = data.projectionState;
      setProjectionNotice(failed ? {
        kind: 'error',
        text: `v${version} 投影失败：${data.error || state || '未知错误'}；数据库发布仍保留，可稍后重试。`
      } : {
        kind: 'ok',
        text: `v${version} 投影完成${state ? `（${state}）` : ''}，请重新执行图查询。`
      });
    } catch (error) {
      if (selectedVersionRef.current !== version) {
        return;
      }
      const parsed = toExplorerError(error);
      setProjectionNotice({ kind: 'error', text: `投影重试失败：${parsed.message}` });
    } finally {
      setProjectionRetrying(false);
    }
  }, [selectedVersion]);

  const schemaJson = useMemo(
    () => (schema?.schema ? formatJson(schema.schema) : ''),
    [schema]
  );

  const sparqlColumns = useMemo(() => {
    if (!sparqlResult) {
      return [];
    }
    const rows = sparqlResult.rows ?? [];
    return Array.from(
      new Set([...(sparqlResult.columns ?? []), ...rows.flatMap(row => Object.keys(row))])
    );
  }, [sparqlResult]);

  const searchHits = searchResult?.hits ?? [];
  const searchOffset = lastSearch?.offset ?? 0;
  const searchTotal = typeof searchResult?.total === 'number' ? searchResult.total : null;
  const canNextSearch =
    searchHits.length >= SEARCH_PAGE_SIZE &&
    (searchTotal === null || searchOffset + searchHits.length < searchTotal);

  const renderSearch = () => (
    <div className="ke__panel">
      <form className="ke__card ke__form" onSubmit={handleSearchSubmit}>
        <div className="ke__search-grid">
          <label className="ke__field ke__field--query">
            <span>关键词</span>
            <input
              className="ke__input"
              value={searchForm.query}
              onChange={event => setSearchForm(previous => ({ ...previous, query: event.target.value }))}
              placeholder="搜索名称、描述或业务短语"
            />
          </label>
          <label className="ke__field">
            <span>entityType</span>
            <select
              className="ke__select"
              value={searchForm.entityType}
              onChange={event =>
                setSearchForm(previous => ({ ...previous, entityType: event.target.value }))
              }
            >
              <option value="">全部类型</option>
              {ENTITY_TYPES.map(type => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
          </label>
          <label className="ke__field">
            <span>domains（可选）</span>
            <input
              className="ke__input"
              value={searchForm.domains}
              onChange={event => setSearchForm(previous => ({ ...previous, domains: event.target.value }))}
              placeholder="逗号分隔"
            />
          </label>
          <label className="ke__field">
            <span>layers（可选）</span>
            <input
              className="ke__input"
              value={searchForm.layers}
              onChange={event => setSearchForm(previous => ({ ...previous, layers: event.target.value }))}
              placeholder="逗号分隔"
            />
          </label>
        </div>
        <div className="ke__form-actions">
          <button
            type="submit"
            className="biz-model__btn ke__btn ke__btn--primary"
            disabled={searchLoading}
          >
            {searchLoading ? <LoaderCircle size={13} className="ke__spin" /> : <Search size={13} />}
            搜索
          </button>
          <span className="ke__hint">每页 {SEARCH_PAGE_SIZE} 条；filters 使用 domains / layers。</span>
        </div>
      </form>

      {searchLoading && !searchResult && <LoadingState label="正在搜索当前发布版..." />}
      {searchError && (
        <ErrorNotice
          error={searchError}
          selectedVersion={selectedVersion}
          projectionRetrying={projectionRetrying}
          onRetryProjection={() => void retryProjection()}
          onRetry={
            lastSearch
              ? () => void runSearch(lastSearch.criteria, lastSearch.offset)
              : undefined
          }
        />
      )}
      {!searchLoading && !searchError && !searchResult && (
        <EmptyState
          title="输入条件后搜索已发布资源"
          detail="结果只包含当前选中的发布版；点击任意命中行可展开原始 JSON。"
        />
      )}

      {searchResult && (
        <section className="ke__card ke__result" aria-label="资源搜索结果">
          <div className="ke__result-head">
            <strong>搜索结果</strong>
            <span>
              {searchTotal !== null ? `共 ${searchTotal} 条` : `本页 ${searchHits.length} 条`}
              {searchHits.length > 0 && ` · ${searchOffset + 1}-${searchOffset + searchHits.length}`}
            </span>
            {searchResult.relaxed && (
              <span className="ke__badge ke__badge--warn">已使用放宽检索（relaxed）</span>
            )}
            {searchLoading && <LoaderCircle size={13} className="ke__spin ke__ml-auto" />}
          </div>

          {searchHits.length === 0 ? (
            <div className="ke__empty-inline">没有匹配的资源，可尝试减少筛选或更换关键词。</div>
          ) : (
            <div className="ke__table-wrap">
              <table className="ke__table">
                <thead>
                  <tr>
                    <th>名称</th>
                    <th>类型</th>
                    <th>assetId</th>
                    <th className="ke__col-score">score</th>
                  </tr>
                </thead>
                <tbody>
                  {searchHits.map((hit, index) => {
                    const rowKey = `${hit.assetId}:${index}`;
                    const expanded = expandedHits.has(rowKey);
                    return (
                      <React.Fragment key={rowKey}>
                        <tr
                          className={`ke__hit-row ${expanded ? 'ke__hit-row--open' : ''}`}
                          tabIndex={0}
                          aria-expanded={expanded}
                          title="点击展开或收起原始 JSON"
                          onClick={() => toggleHit(rowKey)}
                          onKeyDown={event => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              toggleHit(rowKey);
                            }
                          }}
                        >
                          <td className="ke__hit-name">
                            <ChevronRight size={12} className={expanded ? 'ke__chevron--open' : undefined} />
                            <span>{hit.name || hit.assetId}</span>
                          </td>
                          <td className="ke__type-cell">{hit.entityType || '-'}</td>
                          <td className="ke__mono ke__asset-cell" title={hit.assetId}>
                            {hit.assetId}
                          </td>
                          <td className="ke__score-cell">{formatScore(hit.score)}</td>
                        </tr>
                        {expanded && (
                          <tr className="ke__raw-row">
                            <td colSpan={4}>
                              <pre className="ke__json ke__json--hit">{formatJson(hit as SearchHit)}</pre>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div className="ke__pager">
            <button
              type="button"
              className="biz-model__btn ke__btn ke__btn--small"
              disabled={searchLoading || searchOffset === 0}
              onClick={() => changeSearchOffset(Math.max(0, searchOffset - SEARCH_PAGE_SIZE))}
            >
              上一页
            </button>
            <span>offset {searchOffset}</span>
            <button
              type="button"
              className="biz-model__btn ke__btn ke__btn--small"
              disabled={searchLoading || !canNextSearch}
              onClick={() => changeSearchOffset(searchOffset + SEARCH_PAGE_SIZE)}
            >
              下一页
            </button>
          </div>
        </section>
      )}
    </div>
  );

  const renderSparql = () => {
    const isAsk = sparqlResult?.kind === 'ask' || typeof sparqlResult?.booleanValue === 'boolean';
    const rows = sparqlResult?.rows ?? [];

    return (
      <div className="ke__panel">
        <form
          className="ke__card ke__form"
          onSubmit={event => {
            event.preventDefault();
            void runSparql(sparqlQuery);
          }}
        >
          <label className="ke__field">
            <span>SPARQL 查询（仅只读 SELECT / ASK）</span>
            <textarea
              className="ke__textarea ke__code-input"
              rows={7}
              spellCheck={false}
              value={sparqlQuery}
              onChange={event => setSparqlQuery(event.target.value)}
            />
          </label>
          <div className="ke__form-actions">
            <button
              type="submit"
              className="biz-model__btn ke__btn ke__btn--primary"
              disabled={sparqlLoading}
            >
              {sparqlLoading ? (
                <LoaderCircle size={13} className="ke__spin" />
              ) : (
                <Play size={13} />
              )}
              执行查询
            </button>
            <span className="ke__hint">固定 limit=100，timeoutMs=5000；写操作会在客户端被拦截。</span>
          </div>
        </form>

        {sparqlLoading && <LoadingState label="正在执行 SPARQL..." />}
        {sparqlError && (
          <ErrorNotice
            error={sparqlError}
            selectedVersion={selectedVersion}
            projectionRetrying={projectionRetrying}
            onRetryProjection={() => void retryProjection()}
            onRetry={
              lastSparqlQuery ? () => void runSparql(lastSparqlQuery) : undefined
            }
          />
        )}
        {!sparqlLoading && !sparqlError && !sparqlResult && (
          <EmptyState title="执行只读图查询" detail="SELECT 结果按返回列动态生成表格；ASK 显示布尔值。" />
        )}

        {sparqlResult && !sparqlLoading && (
          <section className="ke__card ke__result" aria-label="SPARQL 查询结果">
            <div className="ke__result-head">
              <strong>{isAsk ? 'ASK 结果' : 'SELECT 结果'}</strong>
              {!isAsk && <span>{rows.length} 行</span>}
            </div>
            {sparqlResult.truncated && (
              <div className="ke__notice ke__notice--warn">结果已被截断，请缩小查询范围或增加筛选条件。</div>
            )}

            {isAsk ? (
              <div className={`ke__ask-result ${sparqlResult.booleanValue ? 'ke__ask-result--true' : ''}`}>
                {typeof sparqlResult.booleanValue === 'boolean'
                  ? String(sparqlResult.booleanValue).toUpperCase()
                  : '未返回布尔值'}
              </div>
            ) : rows.length === 0 ? (
              <div className="ke__empty-inline">查询成功，无结果。</div>
            ) : (
              <div className="ke__table-wrap">
                <table className="ke__table ke__sparql-table">
                  <thead>
                    <tr>
                      {sparqlColumns.map(column => (
                        <th key={column}>{column}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row, rowIndex) => (
                      <tr key={rowIndex}>
                        {sparqlColumns.map(column => (
                          <td key={column}>{sparqlCellText(row[column])}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}
      </div>
    );
  };

  const renderReasoning = () => {
    const inferences = reasoningResult?.inferences ?? [];
    return (
      <div className="ke__panel">
        <div className="ke__card ke__form">
          <div className="ke__reasoning-grid">
            <label className="ke__field">
              <span>intent</span>
              <select
                className="ke__select"
                value={intent}
                disabled={capabilities.loading || capabilities.intents.length === 0}
                onChange={event => setIntent(event.target.value)}
              >
                {capabilities.loading && <option value="">正在读取能力清单...</option>}
                {!capabilities.loading && capabilities.intents.length === 0 && (
                  <option value="">后端未返回可用 intent</option>
                )}
                {capabilities.intents.map(item => (
                  <option key={item} value={item}>
                    {item}
                    {capabilities.usingFallback ? '（降级）' : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className="ke__field ke__field--depth">
              <span>depth（1-3）</span>
              <select
                className="ke__select"
                value={depth}
                onChange={event => setDepth(Number(event.target.value))}
              >
                {[1, 2, 3].map(value => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label className="ke__field ke__field--limit">
              <span>limit</span>
              <input
                className="ke__input"
                type="number"
                min={1}
                step={1}
                value={limit}
                onChange={event => setLimit(Number(event.target.value))}
              />
            </label>
          </div>

          <label className="ke__field">
            <span>seeds（发布版 assetId，逗号或换行分隔）</span>
            <textarea
              className="ke__textarea ke__code-input"
              rows={3}
              value={seedsText}
              onChange={event => setSeedsText(event.target.value)}
              placeholder="bentity:example, metric:example&#10;table:example"
            />
          </label>

          {capabilities.error && (
            <div className="ke__notice ke__notice--warn">
              <span>
                推理能力清单加载失败：{capabilities.error}。已暂用常见 intent{' '}
                <code>{FALLBACK_INTENT}</code>，该选项来自前端降级，并非后端声明。
              </span>
              <button
                type="button"
                className="biz-model__btn ke__btn ke__btn--tiny"
                onClick={() => setCapabilityReload(value => value + 1)}
              >
                重试清单
              </button>
            </div>
          )}

          <div className="ke__form-actions">
            <button
              type="button"
              className="biz-model__btn ke__btn ke__btn--primary"
              disabled={reasoningLoading || capabilities.loading || !intent}
              onClick={() => void runReasoning()}
            >
              {reasoningLoading ? (
                <LoaderCircle size={13} className="ke__spin" />
              ) : (
                <BrainCircuit size={13} />
              )}
              执行推理
            </button>
            <span className="ke__hint">推理结论是候选依据，不会回写本体。</span>
          </div>
        </div>

        {reasoningLoading && <LoadingState label="正在执行推理..." />}
        {reasoningError && (
          <ErrorNotice
            error={reasoningError}
            selectedVersion={selectedVersion}
            projectionRetrying={projectionRetrying}
            onRetryProjection={() => void retryProjection()}
            onRetry={() => void runReasoning()}
          />
        )}
        {!reasoningLoading && !reasoningError && !reasoningResult && (
          <EmptyState title="输入种子 assetId 后执行推理" detail="结果将以 JSON 列表展示，并标出 unsupported 与 unknownSeeds。" />
        )}

        {reasoningResult && !reasoningLoading && (
          <section className="ke__card ke__result" aria-label="推理结果">
            <div className="ke__result-head">
              <strong>推理结论</strong>
              <span>{inferences.length} 条</span>
              {typeof reasoningResult.scannedTriples === 'number' && (
                <span>scannedTriples: {reasoningResult.scannedTriples}</span>
              )}
              {reasoningResult.truncated && <span className="ke__badge ke__badge--warn">结果已截断</span>}
            </div>

            {(reasoningResult.unsupported?.length ?? 0) > 0 && (
              <div className="ke__notice ke__notice--warn">
                <span>unsupported：{reasoningResult.unsupported?.join('、')}</span>
              </div>
            )}
            {(reasoningResult.unknownSeeds?.length ?? 0) > 0 && (
              <div className="ke__notice ke__notice--warn">
                <span>unknownSeeds：{reasoningResult.unknownSeeds?.join('、')}</span>
              </div>
            )}

            {inferences.length === 0 ? (
              <div className="ke__empty-inline">推理完成，没有返回结论。</div>
            ) : (
              <pre className="ke__json ke__json--inferences">{formatJson(inferences)}</pre>
            )}
          </section>
        )}
      </div>
    );
  };

  const renderSchema = () => (
    <div className="ke__panel">
      <div className="ke__card ke__schema-toolbar">
        <div>
          <strong>业务 Schema</strong>
          <span className="ke__hint">面向业务查询的动态结构，不是 OWL 词表或 SHACL 约束。</span>
        </div>
        <button
          type="button"
          className="biz-model__btn ke__btn ke__btn--small"
          disabled={schemaLoading}
          onClick={() => void loadSchema()}
        >
          <RotateCw size={12} className={schemaLoading ? 'ke__spin' : undefined} />
          刷新 Schema
        </button>
      </div>

      {schemaLoading && !schema && <LoadingState label="正在读取业务 Schema..." />}
      {schemaError && (
        <ErrorNotice
          error={schemaError}
          selectedVersion={selectedVersion}
          projectionRetrying={projectionRetrying}
          onRetryProjection={() => void retryProjection()}
          onRetry={() => void loadSchema()}
        />
      )}

      {schema && (
        <section className="ke__card ke__result" aria-label="业务 Schema 元信息与 JSON">
          <div className="ke__meta-grid">
            <div>
              <span>schemaVersion</span>
              <strong>{schema.schemaVersion || '-'}</strong>
            </div>
            <div>
              <span>sourcePublishVersion</span>
              <strong>{schema.sourcePublishVersion ?? '-'}</strong>
            </div>
            <div>
              <span>status</span>
              <strong>{schema.status || '-'}</strong>
            </div>
            <div>
              <span>generatedAt</span>
              <strong>{formatTime(schema.generatedAt)}</strong>
            </div>
          </div>

          {schema.errorMessage && (
            <div className="ke__error">
              <div className="ke__error-body">
                <strong>Schema 生成或投影错误</strong>
                <span>{schema.errorMessage}</span>
              </div>
            </div>
          )}

          {schemaJson ? (
            <pre className="ke__json ke__json--schema">{schemaJson}</pre>
          ) : (
            <div className="ke__empty-inline">响应中没有 schema 内容。</div>
          )}
        </section>
      )}

      {!schemaLoading && !schemaError && !schema && (
        <EmptyState title="暂无业务 Schema" detail="可点击刷新，或确认该发布版的业务 Schema 投影已经生成。" />
      )}
    </div>
  );

  const noVersion = selectedVersion === null;

  return (
    <div className="ke-explorer">
      <div className="ke__version-bar">
        <span className="ke__version-title">
          <Database size={14} />
          发布版本
        </span>
        <select
          className="ke__select ke__version-select"
          aria-label="选择全局发布版本"
          value={selectedVersion ?? ''}
          disabled={versionLoading || versionNumbers.length === 0}
          onChange={event => {
            const next = Number(event.target.value);
            if (Number.isFinite(next)) {
              setSelectedVersion(next);
            }
          }}
        >
          {selectedVersion === null && <option value="">暂无可用版本</option>}
          {versionNumbers.map(version => {
            const item = versionByNumber.get(version);
            return (
              <option key={version} value={version}>
                v{version}
                {version === currentVersion ? '（当前）' : ''}
                {item?.status ? ` · ${item.status}` : ''}
              </option>
            );
          })}
        </select>
        <button
          type="button"
          className="biz-model__btn ke__btn ke__btn--small"
          onClick={() => setVersionReload(value => value + 1)}
          disabled={versionLoading}
          title="刷新当前发布版与版本列表"
        >
          <RotateCw size={12} className={versionLoading ? 'ke__spin' : undefined} />
          刷新版本
        </button>
        {selectedVersion !== null && (
          <span className="ke__version-meta">
            {versionByNumber.get(selectedVersion)?.assetCount !== undefined
              ? `${versionByNumber.get(selectedVersion)?.assetCount} 个资产`
              : `固定 v${selectedVersion}`}
            {versionByNumber.get(selectedVersion)?.projectionState
              ? ` · ${versionByNumber.get(selectedVersion)?.projectionState}`
              : ''}
          </span>
        )}
        <span className="ke__version-spacer" />
        <span className="ke__version-note">搜索、SPARQL、推理与 Schema 均使用这一版本</span>
      </div>

      <div className="ke__tabs" role="tablist" aria-label="知识探索功能">
        {TABS.map(tab => (
          <button
            key={tab.key}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.key}
            className={`ke__tab ${activeTab === tab.key ? 'ke__tab--active' : ''}`}
            onClick={() => setActiveTab(tab.key)}
            disabled={noVersion}
          >
            {tab.icon}
            {tab.label}
          </button>
        ))}
      </div>

      <div className="ke__content">
        {projectionNotice && (
          <div className={`ke__notice ke__notice--${projectionNotice.kind}`}>
            <span>{projectionNotice.text}</span>
          </div>
        )}

        {versionError && selectedVersion !== null && (
          <ErrorNotice
            error={versionError}
            selectedVersion={selectedVersion}
            projectionRetrying={projectionRetrying}
            onRetryProjection={() => void retryProjection()}
            onRetry={() => setVersionReload(value => value + 1)}
            retryLabel="重新读取版本"
          />
        )}

        {versionLoading && noVersion ? (
          <LoadingState label="正在读取当前发布版..." />
        ) : noVersion ? (
          versionError ? (
            <ErrorNotice
              error={versionError}
              selectedVersion={null}
              projectionRetrying={projectionRetrying}
              onRetryProjection={() => void retryProjection()}
              onRetry={() => setVersionReload(value => value + 1)}
              retryLabel="重新读取版本"
            />
          ) : (
            <EmptyState
              title="尚无可用发布版本"
              detail="请先在「发布历史」中完成发布；有了不可变发布版后才能进行资源搜索、图查询、推理和 Schema 探索。"
            />
          )
        ) : (
          <>
            {activeTab === 'search' && renderSearch()}
            {activeTab === 'sparql' && renderSparql()}
            {activeTab === 'reasoning' && renderReasoning()}
            {activeTab === 'schema' && renderSchema()}
          </>
        )}
      </div>
    </div>
  );
};

export default KnowledgeExplorerTab;
