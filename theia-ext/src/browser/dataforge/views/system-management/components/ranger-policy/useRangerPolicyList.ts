import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RangerFailure, RangerHealth, RangerPolicyView, RangerServiceView } from '../../../../api/ranger';
import { describeRangerError, describeRangerFailure } from '../../../../api/ranger';
import { rangerService } from '../../../../services/ranger-service';
import { buildRangerBanner } from './messages';
import { DEFAULT_SERVICE, PAGE_SIZE, type ToastApi } from './types';

/** 策略列表页：Ranger 健康状态、服务列表、搜索与分页。 */
export function useRangerPolicyList(toast: ToastApi) {
  const [health, setHealth] = useState<RangerHealth | null>(null);
  /** health 接口本身失败时的分类结果（后端连不上 / 缺接口 / 未登录…） */
  const [healthFailure, setHealthFailure] = useState<RangerFailure | null>(null);
  const [services, setServices] = useState<RangerServiceView[]>([]);
  const [serviceName, setServiceName] = useState(DEFAULT_SERVICE);
  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState(1);
  const [policies, setPolicies] = useState<RangerPolicyView[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);

  const banner = buildRangerBanner(health, healthFailure);
  const unavailable = banner !== null;
  const unavailableTitle = banner?.title || '权限服务不可用';

  const loadHealth = useCallback(async () => {
    try {
      const res = await rangerService.health();
      setHealth(res.data);
      setHealthFailure(null);
    } catch (e) {
      setHealth(null);
      setHealthFailure(describeRangerFailure(e, { probe: true, path: 'GET /api/ranger/health' }));
    }
  }, []);

  const loadServices = useCallback(async () => {
    try {
      const res = await rangerService.listServices();
      const list = res.data || [];
      setServices(list);
      setServiceName(prev => {
        if (prev && list.some(s => s.name === prev)) return prev;
        return list.some(s => s.name === DEFAULT_SERVICE) ? DEFAULT_SERVICE : list[0]?.name || DEFAULT_SERVICE;
      });
    } catch (e) {
      console.error(e);
      setServices([]);
    }
  }, []);

  const loadPolicies = useCallback(async () => {
    setLoading(true);
    try {
      const res = await rangerService.listPolicies({ serviceName, keyword, current: page, size: PAGE_SIZE });
      setPolicies(res.data?.records || []);
      setTotal(res.data?.total || 0);
    } catch (e) {
      console.error(e);
      setPolicies([]);
      setTotal(0);
      toast.error(describeRangerError(e, { probe: true, path: 'GET /api/ranger/policies' }));
    } finally {
      setLoading(false);
    }
  }, [serviceName, keyword, page, toast]);

  useEffect(() => {
    void loadHealth();
    void loadServices();
  }, [loadHealth, loadServices]);

  useEffect(() => {
    void loadPolicies();
  }, [loadPolicies]);

  const policyCountByService = useMemo(() => {
    const map: Record<string, number> = {};
    services.forEach(s => {
      map[s.name] = s.policyCount || 0;
    });
    return map;
  }, [services]);

  return {
    health,
    healthFailure,
    services,
    serviceName,
    setServiceName,
    keyword,
    setKeyword,
    page,
    setPage,
    policies,
    total,
    loading,
    loadHealth,
    loadServices,
    loadPolicies,
    banner,
    unavailable,
    unavailableTitle,
    policyCountByService
  };
}

export type RangerPolicyListState = ReturnType<typeof useRangerPolicyList>;
