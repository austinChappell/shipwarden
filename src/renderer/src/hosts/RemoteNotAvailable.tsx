import type { ReactNode } from 'react';
import { Server } from 'lucide-react';
import { REMOTE_NOT_AVAILABLE } from '@shared/workspace-path';
import { EmptyState } from '../components/EmptyState';

/**
 * The view of a tab that remote worktrees do not have in phase 1: Changes, Files, and Chat. `feature` completes the
 * sentence "ShipWarden shows … of worktrees on SSH hosts", for example "the changes".
 */
export function RemoteNotAvailable({ feature, size = 'compact', actions }: { feature: string; size?: 'view' | 'compact'; actions?: ReactNode }) {
    return (
        <EmptyState icon={Server} title={REMOTE_NOT_AVAILABLE} size={size} actions={actions}>
            ShipWarden shows {feature} of worktrees on SSH hosts in a later version.
        </EmptyState>
    );
}
