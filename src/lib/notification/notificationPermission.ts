import { readonly, ref } from 'vue'

export const createNotificationPermission = () => {
  const permission = ref(window.Notification?.permission)
  let onChange: (() => void) | undefined

  const refresh = () => {
    const current = window.Notification?.permission

    if (permission.value !== current) {
      permission.value = current
      onChange?.()
    }

    return current
  }

  const requestPermission = async () => {
    try {
      await window.Notification.requestPermission()
    } catch (error) {
      // eslint-disable-next-line no-console
      console.warn('[Notification] Permission request failed', error)
    }

    refresh()
  }

  const start = (listener: () => void) => {
    permission.value = window.Notification?.permission
    onChange = listener
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    listener()
  }

  const stop = () => {
    window.removeEventListener('focus', refresh)
    document.removeEventListener('visibilitychange', refresh)
    onChange = undefined
  }

  return {
    permission: readonly(permission),
    requestPermission,
    refresh,
    start,
    stop
  }
}
