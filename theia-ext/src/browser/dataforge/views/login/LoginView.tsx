import * as React from '@theia/core/shared/react';
import { loginWithCredentials } from '../../contexts/AuthContext';
import { getApiHost, setApiHost } from '../../session';
import './LoginPage.css';

/**
 * 登录页（Theia 版）。
 *
 * 结构与交互对齐 dataforge 原 views/login/LoginPage.tsx：
 * 账号密码、记住密码、后端服务地址切换/编辑、已登录主机与账号记忆。
 * 差异：原实现把凭据存进 Electron 主进程的 SyncedStore，Theia 渲染进程没有该桥，
 * 这里落到 localStorage（与 session.ts 的 token / host 存储一致）。
 */

const REMEMBERED_CREDENTIALS_KEY = 'dataforge-remembered-credentials';
const REMEMBERED_HOSTS_KEY = 'dataforge-remembered-hosts';

interface SavedCredential {
    host: string;
    username: string;
    password: string;
}

function loadRememberedHosts(): string[] {
    try {
        const arr = JSON.parse(localStorage.getItem(REMEMBERED_HOSTS_KEY) || '[]');
        if (!Array.isArray(arr)) return [];
        return arr.filter((h): h is string => typeof h === 'string' && !!h.trim());
    } catch {
        return [];
    }
}

function persistRememberedHosts(list: string[]): void {
    try {
        if (list.length === 0) {
            localStorage.removeItem(REMEMBERED_HOSTS_KEY);
        } else {
            localStorage.setItem(REMEMBERED_HOSTS_KEY, JSON.stringify(list));
        }
    } catch {
        // 存储不可用时忽略（只影响下次启动的候选列表）
    }
}

function loadSavedCredentials(fallbackHost: string): SavedCredential[] {
    try {
        const parsed = JSON.parse(localStorage.getItem(REMEMBERED_CREDENTIALS_KEY) || '[]');
        if (parsed == null) return [];
        // 兼容旧版本的单账号对象格式
        if (typeof parsed === 'object' && !Array.isArray(parsed)) {
            const legacy = parsed as Partial<SavedCredential>;
            if (typeof legacy.username === 'string' && typeof legacy.password === 'string') {
                return [{ host: fallbackHost, username: legacy.username, password: legacy.password }];
            }
            return [];
        }
        if (!Array.isArray(parsed)) return [];
        return (parsed as Partial<SavedCredential>[])
            .filter((c): c is SavedCredential => !!c && typeof c.username === 'string' && typeof c.password === 'string')
            .map(c => ({
                host: typeof c.host === 'string' && c.host ? c.host : fallbackHost,
                username: c.username,
                password: c.password,
            }));
    } catch {
        return [];
    }
}

function persistSavedCredentials(list: SavedCredential[]): void {
    try {
        if (list.length === 0) {
            localStorage.removeItem(REMEMBERED_CREDENTIALS_KEY);
        } else {
            localStorage.setItem(REMEMBERED_CREDENTIALS_KEY, JSON.stringify(list));
        }
    } catch {
        // 存储不可用时忽略
    }
}

function recordHost(list: string[], host: string): string[] {
    const h = (host || '').trim();
    if (!h) return list;
    const next = [h, ...list.filter(x => x !== h)];
    persistRememberedHosts(next);
    return next;
}

const iconProps = { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };

const IconUser: React.FC<{ size?: number }> = ({ size = 16 }) => (
    <svg {...iconProps} width={size} height={size}><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>
);
const IconLock: React.FC<{ size?: number }> = ({ size = 16 }) => (
    <svg {...iconProps} width={size} height={size}><rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></svg>
);
const IconServer: React.FC<{ size?: number }> = ({ size = 12 }) => (
    <svg {...iconProps} width={size} height={size}><rect x="2" y="2" width="20" height="8" rx="2" /><rect x="2" y="14" width="20" height="8" rx="2" /><path d="M6 6h.01M6 18h.01" /></svg>
);
const IconChevronDown: React.FC<{ size?: number }> = ({ size = 12 }) => (
    <svg {...iconProps} width={size} height={size}><path d="m6 9 6 6 6-6" /></svg>
);
const IconPencil: React.FC<{ size?: number }> = ({ size = 13 }) => (
    <svg {...iconProps} width={size} height={size}><path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /></svg>
);
const IconClose: React.FC<{ size?: number }> = ({ size = 12 }) => (
    <svg {...iconProps} width={size} height={size}><path d="M18 6 6 18M6 6l12 12" /></svg>
);
const IconCheck: React.FC<{ size?: number }> = ({ size = 12 }) => (
    <svg {...iconProps} width={size} height={size}><path d="M20 6 9 17l-5-5" /></svg>
);
const IconAlert: React.FC<{ size?: number }> = ({ size = 16 }) => (
    <svg {...iconProps} width={size} height={size}><circle cx="12" cy="12" r="10" /><path d="M12 8v4M12 16h.01" /></svg>
);
const IconLogin: React.FC<{ size?: number }> = ({ size = 16 }) => (
    <svg {...iconProps} width={size} height={size}><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3" /></svg>
);

export interface LoginViewProps {
    onSuccess: () => void;
}

export const LoginView: React.FC<LoginViewProps> = ({ onSuccess }) => {
    const initialHost = React.useMemo(() => getApiHost(), []);
    const [username, setUsername] = React.useState('');
    const [password, setPassword] = React.useState('');
    const [remember, setRemember] = React.useState(false);
    const [loading, setLoading] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [isEditingHost, setIsEditingHost] = React.useState(false);
    const [editHostValue, setEditHostValue] = React.useState('');
    const [selectedHost, setSelectedHost] = React.useState(initialHost);
    const usernameRef = React.useRef<HTMLInputElement>(null);

    const [savedCredentials, setSavedCredentials] = React.useState<SavedCredential[]>([]);
    const [accountDropdownOpen, setAccountDropdownOpen] = React.useState(false);
    const [rememberedHosts, setRememberedHosts] = React.useState<string[]>(() => loadRememberedHosts());
    const [hostDropdownOpen, setHostDropdownOpen] = React.useState(false);

    React.useEffect(() => {
        const hosts = loadRememberedHosts();
        const list = loadSavedCredentials(selectedHost);
        setSavedCredentials(list);
        setRememberedHosts(prev => {
            if (selectedHost && !prev.includes(selectedHost)) {
                return [selectedHost, ...prev];
            }
            return prev.length > 0 ? prev : hosts;
        });
        if (list.length > 0) {
            setRemember(true);
            setAccountDropdownOpen(true);
        }
        // 只在挂载时读取一次
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    React.useEffect(() => {
        usernameRef.current?.setAttribute('autocomplete', 'new-password');
    }, []);

    const accountsForSelectedHost = React.useMemo(
        () => savedCredentials.filter(c => (c.host || '') === selectedHost),
        [savedCredentials, selectedHost]
    );

    const filteredAccounts = React.useMemo(() => {
        const q = username.trim().toLowerCase();
        if (!q) return accountsForSelectedHost;
        return accountsForSelectedHost.filter(c => c.username.toLowerCase().includes(q));
    }, [username, accountsForSelectedHost]);

    const handleSubmit = React.useCallback(async (e: React.FormEvent) => {
        e.preventDefault();
        if (!username.trim() || !password.trim()) {
            setError('请输入用户名和密码');
            return;
        }
        setLoading(true);
        setError(null);

        const enteredHost = (editHostValue || '').trim();
        const hostToUse = enteredHost || selectedHost;

        setRememberedHosts(prev => recordHost(prev, hostToUse));

        if (remember) {
            const u = username.trim();
            const h = hostToUse;
            setSavedCredentials(prev => {
                const others = prev.filter(c => !(c.host === h && c.username === u));
                const next = [{ host: h, username: u, password }, ...others];
                persistSavedCredentials(next);
                return next;
            });
        } else if (savedCredentials.length > 0) {
            persistSavedCredentials([]);
            setSavedCredentials([]);
        }

        if (hostToUse) {
            setApiHost(hostToUse);
            setSelectedHost(hostToUse);
        }
        setHostDropdownOpen(false);
        setAccountDropdownOpen(false);
        try {
            await loginWithCredentials(username.trim(), password, hostToUse || undefined);
            onSuccess();
        } catch (err) {
            setError(err instanceof Error ? err.message : '登录失败，请检查用户名和密码');
        } finally {
            setLoading(false);
        }
    }, [username, password, remember, savedCredentials.length, selectedHost, editHostValue, onSuccess]);

    const handleRememberChange = (checked: boolean): void => {
        setRemember(checked);
        if (!checked) {
            persistSavedCredentials([]);
            setSavedCredentials([]);
        }
    };

    const handleSelectAccount = (cred: SavedCredential): void => {
        setUsername(cred.username);
        setPassword(cred.password);
        setAccountDropdownOpen(false);
    };

    const handleRemoveAccount = (e: React.MouseEvent, uname: string): void => {
        e.stopPropagation();
        e.preventDefault();
        const host = selectedHost;
        setSavedCredentials(prev => {
            const next = prev.filter(c => !(c.host === host && c.username === uname));
            persistSavedCredentials(next);
            return next;
        });
        if (username === uname) {
            setUsername('');
            setPassword('');
        }
    };

    const toggleHostDropdown = (): void => {
        setHostDropdownOpen(open => {
            if (!open) setIsEditingHost(false);
            return !open;
        });
    };

    const handleSelectHost = (host: string): void => {
        if (!host) return;
        setSelectedHost(host);
        setApiHost(host);
        setEditHostValue(host);
        setHostDropdownOpen(false);
        setAccountDropdownOpen(true);
    };

    const handleRemoveHost = (e: React.MouseEvent, host: string): void => {
        e.stopPropagation();
        e.preventDefault();
        setRememberedHosts(prev => {
            const next = prev.filter(h => h !== host);
            persistRememberedHosts(next);
            return next;
        });
        setSavedCredentials(prev => {
            const next = prev.filter(c => c.host !== host);
            persistSavedCredentials(next);
            return next;
        });
        if (host === selectedHost) {
            const remaining = rememberedHosts.filter(h => h !== host);
            const nextHost = remaining[0] || '';
            setSelectedHost(nextHost);
            setEditHostValue(nextHost);
            if (nextHost) setApiHost(nextHost);
        }
    };

    const handleStartEditHost = (): void => {
        setEditHostValue(selectedHost);
        setIsEditingHost(true);
        setHostDropdownOpen(false);
    };

    const handleSaveHost = (): void => {
        const h = editHostValue.trim();
        if (h) {
            setApiHost(h);
            setSelectedHost(h);
            setRememberedHosts(prev => recordHost(prev, h));
            setAccountDropdownOpen(true);
        }
        setIsEditingHost(false);
        setHostDropdownOpen(false);
    };

    return (
        <div className='login-page'>
            <div className='login-card'>
                <div className='login-card__header'>
                    <div className='login-card__logo'>DF</div>
                    <h1 className='login-card__title'>DataForge</h1>
                    <p className='login-card__subtitle'>数据开发平台</p>
                </div>
                <form className='login-card__form' onSubmit={handleSubmit} autoComplete='off'>
                    {error && (
                        <div className='login-card__error'>
                            <IconAlert size={16} />
                            <span>{error}</span>
                        </div>
                    )}
                    <div className='login-card__field'>
                        <div className='login-card__input-wrapper'>
                            <IconUser size={16} />
                            <input
                                ref={usernameRef}
                                type='text'
                                placeholder='用户名'
                                maxLength={50}
                                value={username}
                                onChange={e => setUsername(e.target.value)}
                                onFocus={() => setAccountDropdownOpen(true)}
                                onBlur={() => window.setTimeout(() => setAccountDropdownOpen(false), 150)}
                                autoComplete='new-password'
                                autoCapitalize='off'
                                autoCorrect='off'
                                spellCheck={false}
                                autoFocus
                            />
                        </div>
                        {accountDropdownOpen && filteredAccounts.length > 0 && (
                            <div className='login-card__account-dropdown'>
                                {filteredAccounts.map(cred => (
                                    <div
                                        key={cred.username}
                                        className='login-card__account-item'
                                        onMouseDown={e => { e.preventDefault(); handleSelectAccount(cred); }}
                                        title={`选择账号 ${cred.username}`}
                                    >
                                        <span className='login-card__account-item-icon'><IconUser size={13} /></span>
                                        <span className='login-card__account-item-name'>{cred.username}</span>
                                        <button
                                            type='button'
                                            className='login-card__account-item-remove'
                                            onMouseDown={e => { e.preventDefault(); e.stopPropagation(); handleRemoveAccount(e, cred.username); }}
                                            onClick={e => { e.preventDefault(); e.stopPropagation(); }}
                                            title='删除此账号'
                                        >
                                            <IconClose size={12} />
                                        </button>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                    <div className='login-card__field'>
                        <div className='login-card__input-wrapper'>
                            <IconLock size={16} />
                            <input
                                type='password'
                                placeholder='密码'
                                maxLength={128}
                                value={password}
                                onChange={e => setPassword(e.target.value)}
                                autoComplete='new-password'
                                autoCapitalize='off'
                                autoCorrect='off'
                                spellCheck={false}
                                onKeyDown={e => { if (e.key === 'Enter') void handleSubmit(e); }}
                            />
                        </div>
                    </div>
                    <label className='login-card__remember'>
                        <input
                            type='checkbox'
                            checked={remember}
                            onChange={e => handleRememberChange(e.target.checked)}
                        />
                        <span>记住用户名和密码</span>
                    </label>
                    <button type='submit' className='login-card__submit' disabled={loading}>
                        {loading ? '登录中...' : (<><IconLogin size={16} />登录</>)}
                    </button>
                </form>

                <div className='login-card__backend-host'>
                    <div className='login-card__backend-host-label'>
                        <IconServer size={12} />
                        <span>后端服务地址</span>
                    </div>
                    {isEditingHost ? (
                        <div className='login-card__backend-host-edit'>
                            <input
                                type='text'
                                className='login-card__backend-host-input'
                                value={editHostValue}
                                onChange={e => setEditHostValue(e.target.value)}
                                placeholder='http://localhost:8082'
                                maxLength={255}
                                autoFocus
                                onKeyDown={e => {
                                    if (e.key === 'Enter') { e.preventDefault(); handleSaveHost(); }
                                    if (e.key === 'Escape') setIsEditingHost(false);
                                }}
                            />
                            <button type='button' className='login-card__backend-host-btn login-card__backend-host-btn--save' onClick={handleSaveHost} title='保存'>
                                <IconCheck size={12} />
                            </button>
                            <button type='button' className='login-card__backend-host-btn login-card__backend-host-btn--cancel' onClick={() => setIsEditingHost(false)} title='取消'>
                                <IconClose size={12} />
                            </button>
                        </div>
                    ) : (
                        <div className='login-card__backend-host-display' onClick={toggleHostDropdown} title='选择或编辑后端服务地址'>
                            <span className={selectedHost ? 'login-card__backend-host-value' : 'login-card__backend-host-value login-card__backend-host-value--empty'}>
                                {selectedHost || '请配置后端服务地址'}
                            </span>
                            <IconChevronDown size={12} />
                        </div>
                    )}
                    {hostDropdownOpen && !isEditingHost && (
                        <div className='login-card__host-dropdown'>
                            {rememberedHosts.length === 0 && (
                                <div className='login-card__host-item-empty'>暂无已登录过的主机</div>
                            )}
                            {rememberedHosts.map(host => (
                                <div
                                    key={host}
                                    className={'login-card__host-item' + (host === selectedHost ? ' login-card__host-item--active' : '')}
                                    onClick={() => handleSelectHost(host)}
                                    title={`切换到 ${host}`}
                                >
                                    <span className='login-card__host-item-icon'><IconServer size={13} /></span>
                                    <span className='login-card__host-item-name'>{host}</span>
                                    <button
                                        type='button'
                                        className='login-card__host-item-remove'
                                        onMouseDown={e => handleRemoveHost(e, host)}
                                        onClick={e => { e.preventDefault(); e.stopPropagation(); }}
                                        title='忘记此主机'
                                    >
                                        <IconClose size={12} />
                                    </button>
                                </div>
                            ))}
                            <div className='login-card__host-item login-card__host-item--add' onClick={handleStartEditHost} title='添加/编辑后端服务地址'>
                                <span className='login-card__host-item-icon'><IconPencil size={13} /></span>
                                <span className='login-card__host-item-name'>{selectedHost ? '编辑地址' : '添加后端地址'}</span>
                            </div>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
};

export default LoginView;
