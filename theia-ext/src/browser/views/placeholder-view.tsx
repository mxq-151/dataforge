import * as React from '@theia/core/shared/react';
import { IconLayers } from '../icons';

export interface PlaceholderViewProps {
    title: string;
    description: string;
}

/** 活动栏其余一级入口的占位视图（仅用于还原图标栏与切换效果） */
export const PlaceholderView: React.FC<PlaceholderViewProps> = ({ title, description }) => (
    <div className='df-placeholder'>
        <div className='df-placeholder__icon'><IconLayers size={26} /></div>
        <div className='df-placeholder__title'>{title}</div>
        <div className='df-placeholder__desc'>{description}</div>
        <span className='df-chip df-chip--muted'>演示占位 · 未接真实模块</span>
    </div>
);
