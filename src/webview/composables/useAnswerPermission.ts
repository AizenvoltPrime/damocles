import type { PermissionUpdate } from '@shared/types/permissions';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { usePermissionStore } from '@/stores/usePermissionStore';
import { useSettingsStore } from '@/stores/useSettingsStore';

/** Answers a permission prompt for the user, from its dock card or from the editor that shows its proposal. */
export function useAnswerPermission() {
  const { postMessage } = usePlatformBridge();
  const permissionStore = usePermissionStore();
  const settingsStore = useSettingsStore();

  return (
    toolUseId: string,
    approved: boolean,
    options?: { acceptAll?: boolean; customMessage?: string; updatedPermissions?: PermissionUpdate[] },
  ): void => {
    // Any agent's edit prompt switches the whole chat, so every agent's later edits auto-approve.
    if (options?.acceptAll) {
      postMessage({ type: 'setPermissionMode', mode: 'acceptEdits' });
      settingsStore.setPermissionMode('acceptEdits');
    }

    // JSON round-trip to strip Vue reactive proxies before postMessage. JSON.parse is `any` by
    // definition, so the round-trip result is re-asserted as the type that went in.
    const updatedPermissions: PermissionUpdate[] | undefined = options?.updatedPermissions
      ? (JSON.parse(JSON.stringify(options.updatedPermissions)) as PermissionUpdate[])
      : undefined;

    postMessage({
      type: 'approveEdit',
      toolUseId,
      approved,
      ...(options?.customMessage !== undefined && { customMessage: options.customMessage }),
      ...(updatedPermissions ? { updatedPermissions } : {}),
    });
    permissionStore.settleAnswer(toolUseId, approved, updatedPermissions !== undefined);
  };
}
