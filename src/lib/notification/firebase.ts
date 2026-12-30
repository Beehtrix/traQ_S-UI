import { initializeApp } from 'firebase/app'
import type { MessagePayload, Messaging } from 'firebase/messaging'
import { getMessaging, getToken, onMessage } from 'firebase/messaging'

export const createFirebaseMessaging = (
  receive: (payload: MessagePayload) => void
) => {
  let messaging: Messaging | undefined

  const getSubscription = async () => {
    const registration = await navigator.serviceWorker.getRegistration('/')
    return registration?.pushManager?.getSubscription() ?? null
  }

  const captureSubscription = () =>
    getSubscription().catch(error => {
      // eslint-disable-next-line no-console
      console.warn('[Notification] Subscription lookup failed', error)

      return null
    })

  // セッションをまたいで解除失敗を再試行し、解除中の購読での再登録を防ぐ
  const pending = new Set<Promise<PushSubscription | null>>()
  let removal: Promise<void> | undefined

  const removeSubscriptions = async () => {
    for (const snapshot of pending) {
      const target = await snapshot

      // SDK の deleteToken は別タブで更新された現在の購読も解除する
      if (target && (await getSubscription())?.endpoint === target.endpoint) {
        await target.unsubscribe()
      }

      pending.delete(snapshot)
    }
  }

  const flushRemovals = (): Promise<void> => {
    if (removal) return removal.then(flushRemovals)
    if (!pending.size) return Promise.resolve()

    removal = removeSubscriptions().finally(() => {
      removal = undefined
    })

    return removal
  }

  const revokeSubscription = (snapshot: Promise<PushSubscription | null>) => {
    pending.add(snapshot)

    return flushRemovals()
  }

  const createSession = (initial?: Promise<PushSubscription | null>) => {
    let subscription = initial
    let removeListener: (() => void) | undefined

    const stop = async ({ revoke }: { revoke: boolean }) => {
      removeListener?.()
      removeListener = undefined

      const target = subscription
      subscription = undefined

      if (revoke && target) await revokeSubscription(target)
    }

    const acquireToken = async (
      registration: ServiceWorkerRegistration,
      signal: AbortSignal
    ) => {
      await flushRemovals()
      signal.throwIfAborted()

      const config = window.traQConfig.firebase
      if (!config || window.Notification?.permission !== 'granted') return ''

      messaging ??= getMessaging(initializeApp(config))
      const client = messaging
      removeListener ??= onMessage(client, receive)

      const readToken = async () => {
        signal.throwIfAborted()

        // traQ は FCM トークンを使うため、register() への移行は別途行う
        // eslint-disable-next-line @typescript-eslint/no-deprecated
        const token = await getToken(client, {
          vapidKey: config.vapidKey,
          serviceWorkerRegistration: registration
        })

        signal.throwIfAborted()
        return token
      }

      const manager = registration.pushManager
      let before = await manager.getSubscription()

      // 初回は SDK が購読を作成するため、作成後に安定した購読で再取得する
      if (!before) {
        await readToken()
        before = await manager.getSubscription()
        if (!before) throw new Error('Missing push subscription')
      }

      const token = await readToken()
      const current = await manager.getSubscription()
      signal.throwIfAborted()

      if (before.endpoint !== current?.endpoint) {
        throw new Error('Push subscription changed during token acquisition')
      }

      subscription = Promise.resolve(before)

      return token
    }

    return { acquireToken, stop }
  }

  return { captureSubscription, revokeSubscription, createSession }
}

// https://github.com/traPtitech/traQ/blob/d9ddb993d379c75baef3526b382a923719bad743/service/fcm/impl.go#L106-L114
export type FirebasePayloadData = {
  type: string
  title: string
  body: string
  path: string
  tag: string
  icon: string
  unread?: string
}
