import { computed, shallowRef } from 'vue'

import { isAxiosError } from 'axios'

import apis from '/@/lib/apis'
import { isIOSApp, isPWA, isWebKit } from '/@/lib/dom/browser'
import router from '/@/router'
import { useToastStore } from '/@/store/ui/toast'
import type { NotificationClickEvent } from '/@/types/InlineNotificationReplies'
import type { ChannelId, DMChannelId } from '/@/types/entity-ids'

import { createDeviceRegistration } from './deviceRegistration'
import type { FirebasePayloadData } from './firebase'
import { createFirebaseMessaging } from './firebase'
import { createNotificationArgumentsCreator } from './notificationArguments'
import { createNotificationPermission } from './notificationPermission'
import {
  canUseServiceWorker,
  getServiceWorkerRegistration
} from './serviceWorker'

const appName = window.traQConfig.name || 'traQ'
const ignoredChannels = window.traQConfig.inlineReplyDisableChannels ?? []

const createNotificationArguments = createNotificationArgumentsCreator(
  appName,
  ignoredChannels
)

const notify = async (
  options: Partial<FirebasePayloadData>,
  signal: AbortSignal,
  withoutInput = false
) => {
  const [notificationTitle, notificationOptions] = createNotificationArguments(
    options,
    withoutInput
  )

  if (navigator.serviceWorker) {
    const regist = await navigator.serviceWorker.ready
    if (signal.aborted) return null

    // mac SafariだとshowNotificationが存在しない
    if (regist.showNotification) {
      return regist.showNotification(notificationTitle, notificationOptions)
    }
  }
  if (Notification?.permission === 'granted') {
    return new Notification(notificationTitle, notificationOptions)
  }
  return null
}

const firebase = createFirebaseMessaging(async payload => {
  const data = payload.data as FirebasePayloadData | undefined
  if (!data) return

  const session = activeSession.value
  if (!session) return

  const notification = await notify(data, session.signal)
  if (!notification) return

  notification.onclick = (_event: Event) => {
    const event = _event as NotificationClickEvent
    if (event.reply) {
      const channelID = data.tag?.slice('c:'.length)
      if (channelID) {
        apis.postMessage(channelID, {
          content: event.reply,
          embed: true
        })
      } else {
        // eslint-disable-next-line no-console
        console.error('[Notification] reply channel id was missing')
      }

      return
    }

    window.focus()

    if (data.path) {
      // 同じ場所に移動しようとした際のエラーを消す
      // eslint-disable-next-line @typescript-eslint/no-empty-function
      router.push(data.path).catch(() => {})
    }
  }
})

export const notificationPermission = createNotificationPermission()

const captureSubscription = () => {
  if (!isIOSApp(window) && canUseServiceWorker && window.traQConfig.firebase) {
    return firebase.captureSubscription()
  }
}

const createNotificationSession = (userId: string) => {
  const controller = new AbortController()
  const { signal } = controller
  const messaging = firebase.createSession(captureSubscription())
  let permissionToastId: number | undefined

  const deviceRegistration = createDeviceRegistration(
    () => isIOSApp(window) || window.Notification?.permission === 'granted',
    async signal => {
      if (isIOSApp(window)) {
        return window.iOSToken === 'No Token' ? '' : window.iOSToken
      }

      const registration = await getServiceWorkerRegistration()
      signal.throwIfAborted()

      return messaging.acquireToken(registration, signal)
    },
    async (token, signal) => {
      try {
        await apis.registerFCMDevice({ token }, { signal })
      } catch (error) {
        // 前ユーザーに紐づいたトークンで通知を受け続けるのを防ぐ
        if (
          !signal.aborted &&
          !isIOSApp(window) &&
          isAxiosError(error) &&
          error.response?.status === 400
        ) {
          await messaging.stop({ revoke: true })

          return 'renew' as const
        }

        throw error
      }
    },
    notificationPermission.refresh
  )

  const dismissPermissionToast = () => {
    if (permissionToastId === undefined) return

    useToastStore().deleteToast(permissionToastId)
    permissionToastId = undefined
  }

  const onPermissionChange = () => {
    const permission = notificationPermission.permission.value
    if (permission !== 'default') dismissPermissionToast()

    if (
      permission === 'granted' &&
      canUseServiceWorker &&
      window.traQConfig.firebase
    ) {
      deviceRegistration.start()
    } else {
      deviceRegistration.stop()
    }
  }

  const requestInitialPermission = async () => {
    await notificationPermission.requestPermission()

    if (
      !signal.aborted &&
      notificationPermission.permission.value === 'granted'
    ) {
      await notify({ title: `ようこそ${appName}へ！！` }, signal, true)
    }
  }

  const start = () => {
    if (isIOSApp(window)) {
      deviceRegistration.start()
      return
    }

    notificationPermission.start(onPermissionChange)

    if (notificationPermission.permission.value === 'default') {
      // WebKit ではユーザージェスチャーから許可を求める必要がある
      if (isWebKit() && isPWA()) {
        const { addToast } = useToastStore()

        permissionToastId = addToast({
          type: 'info',
          text: '【通知を有効にしてください】\nメッセージ受信時に通知が届くようになります。（クリックで許可）',
          timeout: Infinity,
          onClick: () => {
            dismissPermissionToast()
            void requestInitialPermission()
          }
        })
      } else {
        void requestInitialPermission()
      }
    }
  }

  const stop = (revoke: boolean) => {
    controller.abort()
    notificationPermission.stop()
    dismissPermissionToast()
    deviceRegistration.stop()

    return messaging.stop({ revoke })
  }

  return { userId, signal, deviceRegistration, start, stop }
}

const activeSession = shallowRef<ReturnType<typeof createNotificationSession>>()

export const deviceRegistration = {
  state: computed(
    () => activeSession.value?.deviceRegistration.state.value ?? 'idle'
  ),
  retry: () => activeSession.value?.deviceRegistration.retry()
}

const reportRemovalFailure = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.warn('[Notification] Subscription removal failed', error)
}

const endSession = (revoke: boolean) => {
  const session = activeSession.value
  activeSession.value = undefined
  void session?.stop(revoke).catch(reportRemovalFailure)
}

export const startNotificationSession = (userId: string) => {
  if (activeSession.value?.userId === userId) return

  stopNotificationSession()
  const session = createNotificationSession(userId)
  activeSession.value = session
  session.start()
}

export const stopNotificationSession = () => endSession(false)
export const logoutNotifications = () => endSession(true)

// 初回のログイン確認が 401 でも、確認開始時の購読だけを解除する
export const prepareNotificationLogout = () => {
  const session = activeSession.value
  const snapshot = session ? undefined : captureSubscription()

  return () => {
    if (session !== activeSession.value) return

    if (snapshot) {
      void firebase.revokeSubscription(snapshot).catch(reportRemovalFailure)
    } else {
      logoutNotifications()
    }
  }
}

export const removeNotification = async (
  channelId: ChannelId | DMChannelId
) => {
  const registration = await navigator.serviceWorker?.getRegistration()
  if (!registration) return

  // Safari(mac/iOS)ともにgetNotificationsが存在しない
  const notifications = await registration.getNotifications?.({
    tag: `c:${channelId}`
  })
  notifications.forEach(notification => notification.close())
}
