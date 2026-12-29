import { computed, ref, watch } from 'vue';
import { defineStore } from 'pinia';

import { createCallback } from '@unraid/shared-callbacks/client';

import type { ExternalActions, QueryPayloads } from '@unraid/shared-callbacks';
import type { CallbackStatus } from '~/store/callbackActions.helpers';

import { addPreventClose, removePreventClose } from '~/composables/preventClose';
import { useAccountStore } from '~/store/account';
import {
  getCallbackPayloadError,
  getRefreshServerStateOptions,
  hasKeyAction,
  isAccountSignInAction,
  isAccountSignOutAction,
  isExternalCallbackPayload,
  isKeyAction,
  isSingleUpdateOsActionCallback,
  isUpdateOsAction,
  resolveCallbackCallsCompleted,
  resolveCallbackStatus,
} from '~/store/callbackActions.helpers';
import { useInstallKeyStore } from '~/store/installKey';
import { useServerStore } from '~/store/server';
import { useUpdateOsActionsStore } from '~/store/updateOsActions';

const callbackEncryptionKey = import.meta.env.VITE_CALLBACK_KEY ?? '';
const callbackNonceStoragePrefix = 'unraid-callback-nonce:';
const callbackNonceTtlMs = 30 * 60 * 1000;

export const useCallbackActionsStore = defineStore('callbackActions', () => {
  const {
    send: sendCallback,
    watcher: providedWatcher,
    generateUrl: generateCallbackUrl,
  } = createCallback({
    encryptionKey: callbackEncryptionKey,
  });

  const createCallbackNonce = (): string => {
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  };

  const createAndRememberCallbackNonce = (): string | undefined => {
    if (typeof window === 'undefined') {
      return undefined;
    }

    const nonce = createCallbackNonce();
    localStorage.setItem(
      `${callbackNonceStoragePrefix}${nonce}`,
      String(Date.now() + callbackNonceTtlMs)
    );
    return nonce;
  };

  const getCallbackSender = (sender?: string): string | undefined => {
    if (typeof window === 'undefined') {
      return sender;
    }

    const senderUrl = new URL(sender ?? window.location.href, window.location.origin);
    if (sender === undefined && senderUrl.pathname === '/Tools/Update') {
      senderUrl.pathname = '/Tools';
    }
    senderUrl.hash = '';
    senderUrl.searchParams.delete('data');
    return senderUrl.toString();
  };

  const getCallbackDataInCurrentUrl = (): string | undefined => {
    if (typeof window === 'undefined') {
      return undefined;
    }

    try {
      const currentUrl = new URL(window.location.href);
      const queryData = currentUrl.searchParams.get('data');
      if (queryData) {
        return queryData;
      }
      return currentUrl.hash.startsWith('#data=') ? currentUrl.hash.slice('#data='.length) : undefined;
    } catch {
      return undefined;
    }
  };

  const send = (...args: Parameters<typeof sendCallback>) => {
    const [url, payload, redirectType, sendType, sender] = args;
    return sendCallback(
      url,
      payload,
      redirectType,
      sendType,
      getCallbackSender(sender),
      createAndRememberCallbackNonce()
    );
  };

  const generateUrl = (...args: Parameters<typeof generateCallbackUrl>) => {
    const [url, payload, sendType, sender] = args;
    return generateCallbackUrl(
      url,
      payload,
      sendType,
      getCallbackSender(sender),
      createAndRememberCallbackNonce()
    );
  };

  const validateAndConsumeCallbackNonce = (payload: QueryPayloads, requireNonce = false): boolean => {
    if (!isExternalCallbackPayload(payload)) {
      return true;
    }

    let senderUrl: URL;
    try {
      if (typeof payload.sender !== 'string') {
        return false;
      }
      senderUrl = new URL(payload.sender, window.location.origin);
    } catch {
      return false;
    }

    const nonce = payload.nonce;
    if (nonce === undefined) {
      if (requireNonce) {
        return false;
      }

      // Keep relative payloads compatible with direct in-process callers.
      const isAbsoluteSender =
        payload.sender.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(payload.sender);
      return !isAbsoluteSender && senderUrl.origin === window.location.origin;
    }

    if (typeof nonce !== 'string' || !/^[0-9a-f]{32}$/.test(nonce)) {
      return false;
    }

    const storageKey = `${callbackNonceStoragePrefix}${nonce}`;
    const expiresAt = Number(localStorage.getItem(storageKey));
    localStorage.removeItem(storageKey);
    return Number.isSafeInteger(expiresAt) && expiresAt >= Date.now();
  };

  // Lazy store initialization - call stores inside functions to avoid circular dependencies
  const getAccountStore = () => useAccountStore();
  const getInstallKeyStore = () => useInstallKeyStore();
  const getServerStore = () => useServerStore();
  const getUpdateOsActionsStore = () => useUpdateOsActionsStore();

  const callbackStatus = ref<CallbackStatus>('ready');
  const callbackData = ref<QueryPayloads>();
  const callbackError = ref<string>();
  const callbackActionsExecuting = ref(false);
  const callbackReconciliationPending = ref(false);
  const sendType = 'fromUpc';
  let lastWatchedCallbackData: string | undefined;

  const getCallbackActionErrorMessage = (error: unknown): string => {
    if (error instanceof Error) {
      return error.message;
    }
    if (typeof error === 'string') {
      return error;
    }
    return 'Unknown callback action error';
  };

  const clearCallbackDataFromUrl = () => {
    const current = new URL(window.location.href);
    current.searchParams.delete('data');
    if (current.hash.startsWith('#data=')) current.hash = '';
    window.history.replaceState(null, '', current.pathname + current.search + current.hash);
  };

  const watcher = () => {
    const callbackDataInCurrentUrl = getCallbackDataInCurrentUrl();
    if (!callbackDataInCurrentUrl || callbackDataInCurrentUrl === lastWatchedCallbackData) {
      return;
    }

    let result: QueryPayloads | undefined;
    try {
      result = providedWatcher();
    } catch {
      callbackData.value = undefined;
      callbackError.value =
        'The callback could not be read. Open the action from your server and try again.';
      callbackStatus.value = 'error';
      clearCallbackDataFromUrl();
      return;
    }
    if (result) {
      lastWatchedCallbackData = callbackDataInCurrentUrl;
      void saveCallbackData(result, { requireNonce: true });
    }
  };

  const saveCallbackData = async (
    decryptedData?: QueryPayloads,
    options: { requireNonce?: boolean } = {}
  ) => {
    if (decryptedData && !validateAndConsumeCallbackNonce(decryptedData, options.requireNonce)) {
      callbackData.value = undefined;
      callbackError.value = 'Callback request is not active or has expired';
      callbackStatus.value = 'error';
      if (options.requireNonce) clearCallbackDataFromUrl();
      return;
    }

    if (decryptedData) {
      callbackData.value = decryptedData;
    }

    if (!callbackData.value) {
      return console.error('Saved callback data not found');
    }

    return redirectToCallbackType();
  };

  const executeCallbackAction = async (action: ExternalActions) => {
    if (isKeyAction(action)) {
      await getInstallKeyStore().install(action);
      return;
    }

    if (isAccountSignInAction(action)) {
      const accountStore = getAccountStore();
      accountStore.setAccountAction(action);
      await accountStore.setConnectSignInPayload({
        apiKey: action.apiKey ?? '',
        email: action.user.email ?? '',
        preferred_username: action.user.preferred_username ?? '',
      });
      return;
    }

    if (isAccountSignOutAction(action)) {
      const accountStore = getAccountStore();
      accountStore.setAccountAction(action);
      await accountStore.setQueueConnectSignOut(true);
      return;
    }

    if (isUpdateOsAction(action)) {
      const updateOsActionsStore = getUpdateOsActionsStore();
      updateOsActionsStore.setUpdateOsAction(action);
      await updateOsActionsStore.actOnUpdateOsAction(action.type === 'downgradeOs');
    }
  };

  const updateResolvedCallbackStatus = () => {
    if (callbackError.value || !isExternalCallbackPayload(callbackData.value)) {
      return;
    }

    if (hasKeyAction(callbackData.value.actions) && callbackCallsCompleted.value === false) return;

    const nextStatus = resolveCallbackStatus({
      actions: callbackData.value.actions,
      accountActionStatus: getAccountStore().accountActionStatus,
      keyInstallStatus: getInstallKeyStore().keyInstallStatus,
    });

    if (nextStatus) {
      callbackStatus.value = nextStatus;
    }
  };

  const runCallbackActions = async (actions: ExternalActions[]) => {
    for (const action of actions) {
      console.debug('[redirectToCallbackType] actionType', action.type);
      await executeCallbackAction(action);
      if (isKeyAction(action) && getInstallKeyStore().keyInstallStatus === 'failed') break;
    }

    const refreshServerStateOptions = getRefreshServerStateOptions(actions);
    if (refreshServerStateOptions?.requireUsableKey) {
      if (
        getInstallKeyStore().keyInstallStatus !== 'failed' &&
        !(await getServerStore().refreshServerState(refreshServerStateOptions))
      ) {
        throw new Error(
          'The WebGUI could not confirm license registration. Check Tools → Registration.'
        );
      }
    } else if (refreshServerStateOptions) {
      callbackReconciliationPending.value = true;
      void Promise.resolve(getServerStore().refreshServerState(refreshServerStateOptions))
        .catch(() => false)
        .finally(() => {
          callbackReconciliationPending.value = false;
        });
    }

    if (isSingleUpdateOsActionCallback(actions)) {
      console.debug('[redirectToCallbackType] updateOs done');
      window.history.replaceState(null, '', window.location.pathname);
    }

    updateResolvedCallbackStatus();
  };

  const redirectToCallbackType = async () => {
    console.debug('[redirectToCallbackType]');
    const isIncomingCallback = callbackData.value?.type === 'forUpc';
    callbackError.value = getCallbackPayloadError(callbackData.value);
    if (!isExternalCallbackPayload(callbackData.value)) {
      callbackStatus.value = isIncomingCallback ? 'error' : 'ready';
      if (callbackStatus.value === 'error') clearCallbackDataFromUrl();
      return console.error('[redirectToCallbackType]', callbackError.value);
    }
    callbackStatus.value = 'loading';
    callbackActionsExecuting.value = true;
    try {
      await runCallbackActions(callbackData.value.actions);
    } catch (error) {
      callbackError.value = getCallbackActionErrorMessage(error);
      callbackStatus.value = 'error';
    } finally {
      callbackActionsExecuting.value = false;
      updateResolvedCallbackStatus();
    }
  };

  const accountActionStatus = computed(() => getAccountStore().accountActionStatus);
  const keyInstallStatus = computed(() => getInstallKeyStore().keyInstallStatus);
  const callbackCallsCompleted = computed(() =>
    resolveCallbackCallsCompleted({
      callbackActionsExecuting: callbackActionsExecuting.value,
      callbackReconciliationPending: callbackReconciliationPending.value,
    })
  );
  watch([callbackData, accountActionStatus, keyInstallStatus], updateResolvedCallbackStatus);

  const setCallbackStatus = (status: CallbackStatus) => {
    callbackStatus.value = status;
  };

  watch(callbackStatus, (newVal, oldVal) => {
    if (newVal === 'loading') {
      addPreventClose();
    }
    if (oldVal === 'loading') {
      removePreventClose();
      clearCallbackDataFromUrl();
    }
  });

  return {
    // state
    callbackData,
    callbackStatus,
    callbackCallsCompleted,
    // actions
    redirectToCallbackType,
    saveCallbackData,
    setCallbackStatus,
    send,
    watcher,
    generateUrl,
    // helpers
    sendType,
    encryptionKey: callbackEncryptionKey,
    callbackError,
  };
});
