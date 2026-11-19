import React, { useCallback, useState } from 'react';

/** 权限管理各子页共用的分页条（与既有系统管理页视觉一致）。 */
export function renderPagination(
  page: number,
  total: number,
  pageSize: number,
  onPageChange: (page: number) => void
): React.ReactNode {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const pages: (number | '...')[] = [];
  if (totalPages <= 7) {
    for (let i = 1; i <= totalPages; i++) pages.push(i);
  } else {
    pages.push(1);
    if (page > 3) pages.push('...');
    const start = Math.max(2, page - 1);
    const end = Math.min(totalPages - 1, page + 1);
    for (let i = start; i <= end; i++) pages.push(i);
    if (page < totalPages - 2) pages.push('...');
    pages.push(totalPages);
  }

  return (
    <div className="sys-mgmt__pagination">
      <button className="sys-mgmt__page-btn" disabled={page <= 1} onClick={() => onPageChange(page - 1)}>
        上一页
      </button>
      {pages.map((p, idx) =>
        p === '...' ? (
          <span key={`ellipsis-${idx}`} className="sys-mgmt__page-ellipsis">
            ...
          </span>
        ) : (
          <button
            key={p}
            className={`sys-mgmt__page-num ${page === p ? 'sys-mgmt__page-num--active' : ''}`}
            onClick={() => onPageChange(p)}
          >
            {p}
          </button>
        )
      )}
      <button className="sys-mgmt__page-btn" disabled={page >= totalPages} onClick={() => onPageChange(page + 1)}>
        下一页
      </button>
      <span className="sys-mgmt__page-info">(共{total}条)</span>
    </div>
  );
}

interface ConfirmOptions {
  title: string;
  message: string;
  onConfirm: () => void | Promise<void>;
}

export function useConfirmDialog(): { confirm: (options: ConfirmOptions) => void; confirmModal: React.ReactNode } {
  const [state, setState] = useState<{ visible: boolean } & ConfirmOptions>({
    visible: false,
    title: '',
    message: '',
    onConfirm: () => {}
  });
  const [loading, setLoading] = useState(false);

  const confirm = useCallback((options: ConfirmOptions) => {
    setState({ visible: true, ...options });
  }, []);

  const handleConfirm = async () => {
    setLoading(true);
    try {
      await state.onConfirm();
    } finally {
      setLoading(false);
      setState(prev => ({ ...prev, visible: false }));
    }
  };

  const confirmModal = state.visible ? (
    <div className="sys-mgmt__modal-overlay">
      <div className="sys-mgmt__confirm-dialog">
        <h3>{state.title}</h3>
        <p>{state.message}</p>
        <div className="sys-mgmt__confirm-actions">
          <button className="sys-mgmt__btn" disabled={loading} onClick={() => setState(prev => ({ ...prev, visible: false }))}>
            取消
          </button>
          <button className="sys-mgmt__btn sys-mgmt__btn--danger" disabled={loading} onClick={handleConfirm}>
            {loading ? '处理中...' : '确定'}
          </button>
        </div>
      </div>
    </div>
  ) : null;

  return { confirm, confirmModal };
}
