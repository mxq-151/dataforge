/**
 * 轻量内联图标集（stroke 风格，配色跟随 currentColor）。
 * 不引入额外图标库，避免与 Theia 内置 React 版本产生 peer 冲突。
 */
import * as React from '@theia/core/shared/react';

export interface IconProps {
  size?: number;
  className?: string;
  strokeWidth?: number;
}

const Svg: React.FC<IconProps & { children: React.ReactNode }> = ({ size = 18, className, strokeWidth = 1.8, children }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    {children}
  </svg>
);


export const IconChart: React.FC<IconProps> = p => (
  <Svg {...p}>
    <path d="M3 3v18h18" />
    <rect x="7" y="12" width="3" height="6" rx="1" />
    <rect x="12" y="8" width="3" height="10" rx="1" />
    <rect x="17" y="5" width="3" height="13" rx="1" />
  </Svg>
);


export const IconFolderOpen: React.FC<IconProps> = p => (
  <Svg {...p}>
    <path d="M3 8V6a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v1" />
    <path d="M3 8h17.5a1.5 1.5 0 0 1 1.45 1.9l-2.1 8A2 2 0 0 1 17.9 19H5.2A2 2 0 0 1 3.2 17.6L2 8.9A.9.9 0 0 1 3 8z" />
  </Svg>
);


export const IconSearch: React.FC<IconProps> = p => (
  <Svg {...p}>
    <circle cx="11" cy="11" r="7" />
    <line x1="16.5" y1="16.5" x2="21" y2="21" />
  </Svg>
);

export const IconRefresh: React.FC<IconProps> = p => (
  <Svg {...p}>
    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
    <path d="M21 3v6h-6" />
  </Svg>
);

export const IconPlus: React.FC<IconProps> = p => (
  <Svg {...p}>
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  </Svg>
);

export const IconArrowRight: React.FC<IconProps> = p => (
  <Svg {...p}>
    <line x1="4" y1="12" x2="19" y2="12" />
    <path d="M13 6l6 6-6 6" />
  </Svg>
);


export const IconTrash: React.FC<IconProps> = p => (
  <Svg {...p}>
    <path d="M4 7h16M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2" />
    <path d="M6 7l1 13a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-13" />
  </Svg>
);

export const IconChevron: React.FC<IconProps> = p => (
  <Svg {...p}>
    <path d="M9 6l6 6-6 6" />
  </Svg>
);

export const IconFile: React.FC<IconProps> = p => (
  <Svg {...p}>
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
    <path d="M14 3v5h5" />
  </Svg>
);

export const IconFolder: React.FC<IconProps> = p => (
  <Svg {...p}>
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
  </Svg>
);


export const IconTerminal: React.FC<IconProps> = p => (
  <Svg {...p}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M7 9l3 3-3 3M13 15h4" />
  </Svg>
);


export const IconCheck: React.FC<IconProps> = p => (
  <Svg {...p}>
    <path d="M4 12.5l5 5L20 6.5" />
  </Svg>
);

export const IconClose: React.FC<IconProps> = p => (
  <Svg {...p}>
    <line x1="6" y1="6" x2="18" y2="18" />
    <line x1="18" y1="6" x2="6" y2="18" />
  </Svg>
);

export const IconUser: React.FC<IconProps> = p => (
  <Svg {...p}>
    <circle cx="12" cy="8" r="4" />
    <path d="M4.5 21a7.5 7.5 0 0 1 15 0" />
  </Svg>
);

export const IconBranch: React.FC<IconProps> = p => (
  <Svg {...p}>
    <circle cx="6" cy="5" r="2.2" />
    <circle cx="6" cy="19" r="2.2" />
    <circle cx="18" cy="8" r="2.2" />
    <path d="M6 7.2v9.6" />
    <path d="M18 10.2c0 3.6-2.6 5.2-6 5.8" />
  </Svg>
);

export const IconClock: React.FC<IconProps> = p => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3.5 2" />
  </Svg>
);

export const IconLayers: React.FC<IconProps> = p => (
  <Svg {...p}>
    <path d="M12 3l9 5-9 5-9-5z" />
    <path d="M3 13l9 5 9-5" />
  </Svg>
);

export const IconDot: React.FC<IconProps> = ({ size = 8, className }) => (
  <svg width={size} height={size} viewBox="0 0 8 8" className={className} aria-hidden="true">
    <circle cx="4" cy="4" r="3.2" fill="currentColor" />
  </svg>
);
