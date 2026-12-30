import router from '/@/router'
import { useToastStore } from '/@/store/ui/toast'

import { setupUpdateToast } from './updateToast'

type ServiceWorkerMessage = ServiceWorkerNavigateMessage
export type ServiceWorkerNavigateMessage = {
  type: 'navigate'
  to: string
}

export const canUseServiceWorker =
  !import.meta.env.DEV && !!navigator.serviceWorker

let registrationPromise: Promise<ServiceWorkerRegistration> | undefined

export const getServiceWorkerRegistration = () => {
  registrationPromise ??= navigator.serviceWorker
    .register('/sw.js', { scope: '/' })
    .then(registration => {
      const { addToast } = useToastStore()

      setupUpdateToast(registration, onClick => {
        addToast({
          type: 'success',
          text: 'クリックでアップデートできます',
          timeout: 10000,
          onClick
        })
      })

      return registration
    })
    .catch(error => {
      registrationPromise = undefined

      throw error
    })

  return registrationPromise
}

export const setupServiceWorker = () => {
  if (!canUseServiceWorker) return

  navigator.serviceWorker.addEventListener(
    'message',
    ({ data }: MessageEvent<ServiceWorkerMessage>) => {
      if (data.type === 'navigate') {
        // 同じ場所に移動しようとした際のエラーを消す
        // eslint-disable-next-line @typescript-eslint/no-empty-function
        router.push(data.to).catch(() => {})
      }
    }
  )

  void getServiceWorkerRegistration().catch(error => {
    // eslint-disable-next-line no-console
    console.warn('[Notification] Service worker registration failed', error)
  })
}
