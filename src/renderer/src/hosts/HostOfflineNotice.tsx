import { CloudOff } from 'lucide-react';
import type { RemoteHostInfo } from './host-queries';

/**
 * The bar above a view of an SSH host that is not connected, for example a terminal or a file. `children` tells what
 * the view does until the host connects. With `inline`, the bar takes its own row. Without it, the bar covers the top.
 */
export function HostOfflineNotice({ host, children, inline }: { host: RemoteHostInfo; children: string; inline?: boolean }) {
    const state = host.state === 'offline' ? 'is offline' : host.state === 'connecting' ? 'is connecting' : 'is reconnecting';
    return (
        <div className={`host-notice${inline ? ' inline' : ''}`} role="status">
            <CloudOff size={14} strokeWidth={1.8} className="host-notice-icon" />
            <span className="host-notice-text" title={`${host.title}. ${children}`}>
                {`The host "${host.name}" ${state}. ${children}`}
            </span>
        </div>
    );
}
