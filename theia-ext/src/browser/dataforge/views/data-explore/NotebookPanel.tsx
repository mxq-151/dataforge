/**
 * 数据探索左侧 Notebook 面板。
 *
 * 每个 Notebook 对应右侧 SQL 编辑器的一个标签页（底层为 individual/{timestamp}/user_{user}.sql）；
 * 点击 Notebook 切换右侧标签页，右上角 + 新建 Notebook（同时新建右侧标签页）。
 */
import React from 'react';
import { NotebookPen, NotebookText, Plus, X } from 'lucide-react';
import './NotebookPanel.css';

export interface NotebookSummary {
  id: string;
  title: string;
  /** 是否已保存到磁盘（false 为未命名草稿） */
  saved?: boolean;
}

interface NotebookPanelProps {
  notebooks: NotebookSummary[];
  activeId: string | null;
  /** 点击 Notebook：切换右侧对应标签页 */
  onSelect: (id: string) => void;
  /** 新建 Notebook（对应右侧新增一个标签页） */
  onCreate: () => void;
  /** 关闭 Notebook（对应关闭右侧标签页） */
  onClose: (id: string) => void;
}

const NotebookPanel: React.FC<NotebookPanelProps> = ({
  notebooks,
  activeId,
  onSelect,
  onCreate,
  onClose
}) => (
  <aside className="notebook-panel" aria-label="Notebook">
    <header className="notebook-panel__header">
      <div className="notebook-panel__title">
        <NotebookPen size={15} className="notebook-panel__title-icon" />
        <span>Notebook</span>
        {notebooks.length > 0 && <span className="notebook-panel__count">{notebooks.length}</span>}
      </div>
      <button
        type="button"
        className="notebook-panel__new-btn"
        onClick={onCreate}
        title="新建空白 Notebook（未保存）"
        aria-label="新建空白 Notebook"
      >
        <Plus size={14} />
      </button>
    </header>

    {notebooks.length === 0 ? (
      <div className="notebook-panel__empty">
        <NotebookText size={28} className="notebook-panel__empty-icon" />
        <div className="notebook-panel__empty-title">暂无 Notebook</div>
        <div className="notebook-panel__empty-desc">在编辑器中右击，选择「保存 Notebook」并命名保存</div>
      </div>
    ) : (
      <>
        <div className="notebook-panel__hint">右击编辑器可命名保存 Notebook</div>
        <div className="notebook-panel__list">
          {notebooks.map(item => {
            const active = item.id === activeId;
            return (
              <div
                key={item.id}
                className={`notebook-panel__item${active ? ' notebook-panel__item--active' : ''}`}
              >
                <button
                  type="button"
                  className="notebook-panel__item-main"
                  onClick={() => onSelect(item.id)}
                  title={item.title}
                >
                  <NotebookText size={14} className="notebook-panel__item-icon" />
                  <span className="notebook-panel__item-title">{item.title}</span>
                  {item.saved === false && <span className="notebook-panel__item-badge">未保存</span>}
                </button>
                <button
                  type="button"
                  className="notebook-panel__item-close"
                  onClick={() => onClose(item.id)}
                  title="关闭 Notebook"
                  aria-label={`关闭 ${item.title}`}
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}
        </div>
      </>
    )}
  </aside>
);

export default NotebookPanel;
