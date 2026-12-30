import { flushPromises, mount } from '@vue/test-utils'

import {
  deviceRegistration,
  logoutNotifications,
  notificationPermission,
  prepareNotificationLogout,
  startNotificationSession,
  stopNotificationSession
} from '/@/lib/notification/notification'
import useLoginCheck from '/@/views/composables/useLoginCheck'

const mocks = vi.hoisted(() => ({
  webkit: vi.fn(() => false),
  addToast: vi.fn(() => 7),
  deleteToast: vi.fn(),
  worker: vi.fn<() => Promise<object>>(),
  getSubscription: vi.fn<
    () => Promise<{
      endpoint: string
      unsubscribe: () => Promise<boolean>
    } | null>
  >(),
  token: vi.fn(async () => 'token'),
  register:
    vi.fn<
      (
        body: { token: string },
        options: { signal: AbortSignal }
      ) => Promise<void>
    >(),
  remove: vi.fn(async () => true),
  unsubscribe: vi.fn(),
  listen: vi.fn(),
  fetchMe: vi.fn(async () => ({ id: 'user' }))
}))

vi.mock('/@/lib/notification/serviceWorker', () => ({
  canUseServiceWorker: true,
  getServiceWorkerRegistration: mocks.worker
}))
vi.mock('firebase/app', () => ({ initializeApp: () => ({}) }))
vi.mock('/@/lib/dom/browser', () => ({
  isIOSApp: () => 'iOSToken' in window,
  isPWA: () => true,
  isWebKit: mocks.webkit
}))
vi.mock('/@/store/ui/toast', () => ({
  useToastStore: () => ({
    addToast: mocks.addToast,
    deleteToast: mocks.deleteToast
  })
}))
vi.mock('firebase/messaging', () => ({
  getMessaging: () => ({}),
  getToken: mocks.token,
  onMessage: mocks.listen
}))
vi.mock('/@/lib/apis', () => ({
  default: { registerFCMDevice: mocks.register }
}))
vi.mock('/@/router', () => ({ default: {}, RouteName: {} }))
vi.mock('/@/lib/websocket', () => ({ setupWebSocket: vi.fn() }))
vi.mock('/@/store/domain/me', () => ({
  useMeStore: () => ({
    detail: { value: { id: 'user' } },
    fetchMe: mocks.fetchMe
  })
}))

describe('notification session', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    const registration = {
      pushManager: { getSubscription: mocks.getSubscription }
    }
    mocks.worker.mockResolvedValue(registration)
    mocks.getSubscription.mockResolvedValue({
      endpoint: 'first',
      unsubscribe: mocks.remove
    })
    vi.stubGlobal('navigator', {
      serviceWorker: { getRegistration: async () => registration }
    })
    mocks.webkit.mockReturnValue(false)
    mocks.listen.mockReturnValue(mocks.unsubscribe)
    vi.stubGlobal('Notification', { permission: 'granted' })
  })

  afterEach(async () => {
    stopNotificationSession()
    await flushPromises()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('初回データ取得を伴わないログイン確認でも設定から通知を許可できる', async () => {
    const notification = {
      permission: 'default',
      requestPermission: vi.fn(async () => notification.permission)
    }
    vi.stubGlobal('Notification', notification)

    const wrapper = mount({
      setup() {
        useLoginCheck()
        return () => null
      }
    })
    await flushPromises()
    expect(mocks.register).not.toHaveBeenCalled()

    notification.requestPermission.mockImplementationOnce(async () => {
      notification.permission = 'granted'
      return notification.permission
    })
    await notificationPermission.requestPermission()
    window.dispatchEvent(new Event('focus'))
    await flushPromises()

    expect(mocks.register).toHaveBeenCalledExactlyOnceWith(
      { token: 'token' },
      { signal: expect.any(AbortSignal) }
    )
    wrapper.unmount()
  })

  it('登録中に再試行やログアウトをすると直前のリクエストを中断する', async () => {
    const request = Promise.withResolvers<void>()
    mocks.register
      .mockReturnValueOnce(request.promise)
      .mockReturnValueOnce(request.promise)
    startNotificationSession('user')
    await flushPromises()

    const first = mocks.register.mock.lastCall?.[1].signal
    expect(first?.aborted).toBe(false)
    deviceRegistration.retry()
    await flushPromises()
    expect(first?.aborted).toBe(true)

    const second = mocks.register.mock.lastCall?.[1].signal
    expect(second?.aborted).toBe(false)
    stopNotificationSession()
    expect(second?.aborted).toBe(true)

    request.resolve()
    await flushPromises()
    expect(deviceRegistration.state.value).toBe('idle')
  })

  it('iOS アプリでは通信復帰時に端末トークンを読み直して再試行する', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.stubGlobal('Notification', undefined)
    vi.stubGlobal('iOSToken', 'native')
    mocks.register.mockRejectedValueOnce(new Error())
    startNotificationSession('user')
    await flushPromises()
    expect(deviceRegistration.state.value).toBe('failed')

    vi.stubGlobal('iOSToken', 'updated')
    window.dispatchEvent(new Event('online'))
    await flushPromises()
    expect(mocks.register).toHaveBeenLastCalledWith(
      { token: 'updated' },
      { signal: expect.any(AbortSignal) }
    )
    expect(deviceRegistration.state.value).toBe('registered')
    expect(mocks.worker).not.toHaveBeenCalled()
  })

  it('iOS アプリのトークンが未取得なら登録を保留する', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.stubGlobal('iOSToken', 'No Token')
    startNotificationSession('user')
    await flushPromises()
    expect(mocks.register).not.toHaveBeenCalled()

    vi.stubGlobal('iOSToken', 'native')
    deviceRegistration.retry()
    await flushPromises()
    expect(deviceRegistration.state.value).toBe('registered')
  })

  it('Worker 待機中にログアウトした場合は購読もトークン取得も開始しない', async () => {
    const worker = Promise.withResolvers<object>()
    mocks.worker.mockReturnValueOnce(worker.promise)
    startNotificationSession('user')
    logoutNotifications()
    worker.resolve({})
    await flushPromises()

    expect(mocks.remove).toHaveBeenCalledOnce()
    expect(mocks.listen).not.toHaveBeenCalled()
    expect(mocks.token).not.toHaveBeenCalled()
  })

  it('別タブの再ログインを検出しても共有の購読を解除しない', async () => {
    startNotificationSession('first')
    await flushPromises()

    startNotificationSession('second')
    await flushPromises()

    expect(mocks.unsubscribe).toHaveBeenCalledOnce()
    expect(mocks.remove).not.toHaveBeenCalled()
    expect(mocks.register).toHaveBeenCalledTimes(2)
  })

  it('古いタブのログアウト処理は更新後の購読を解除しない', async () => {
    startNotificationSession('first')
    await flushPromises()

    const current = vi.fn(async () => true)
    mocks.getSubscription.mockResolvedValue({
      endpoint: 'second',
      unsubscribe: current
    })
    logoutNotifications()
    await flushPromises()

    expect(mocks.remove).not.toHaveBeenCalled()
    expect(current).not.toHaveBeenCalled()
  })

  it('同一セッションの重複登録を避け、再ログイン時は削除完了後に再登録する', async () => {
    const deletion = Promise.withResolvers<boolean>()
    mocks.remove.mockReturnValueOnce(deletion.promise)
    startNotificationSession('user')
    startNotificationSession('user')
    await flushPromises()
    expect(mocks.register).toHaveBeenCalledTimes(1)

    logoutNotifications()
    startNotificationSession('user')
    await flushPromises()
    expect(mocks.unsubscribe).toHaveBeenCalledTimes(1)
    expect(mocks.token).toHaveBeenCalledTimes(1)

    deletion.resolve(true)
    await flushPromises()
    expect(mocks.listen).toHaveBeenCalledTimes(2)
    expect(mocks.register).toHaveBeenCalledTimes(2)
  })

  it('Firebase 未設定でも復帰時に通知権限を更新する', async () => {
    vi.stubGlobal('traQConfig', { ...window.traQConfig, firebase: undefined })
    const notification = { permission: 'denied' }
    vi.stubGlobal('Notification', notification)
    startNotificationSession('user')
    expect(notificationPermission.permission.value).toBe('denied')

    notification.permission = 'granted'
    window.dispatchEvent(new Event('focus'))
    await flushPromises()

    expect(notificationPermission.permission.value).toBe('granted')
    expect(mocks.worker).not.toHaveBeenCalled()
  })

  it('端末設定で許可を取り消して再度許可すると再登録する', async () => {
    const notification = { permission: 'granted' }
    vi.stubGlobal('Notification', notification)
    startNotificationSession('user')
    await flushPromises()

    notification.permission = 'denied'
    document.dispatchEvent(new Event('visibilitychange'))
    expect(deviceRegistration.state.value).toBe('idle')

    notification.permission = 'granted'
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(mocks.register).toHaveBeenCalledTimes(2)
    expect(mocks.listen).toHaveBeenCalledTimes(1)
  })

  it('再試行待ちに権限が取り消された場合は登録を中止する', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      const notification = { permission: 'granted' }
      vi.stubGlobal('Notification', notification)
      mocks.token.mockRejectedValueOnce(new Error())
      startNotificationSession('user')
      await vi.advanceTimersByTimeAsync(0)
      expect(deviceRegistration.state.value).toBe('failed')

      notification.permission = 'denied'
      await vi.runAllTimersAsync()

      expect(mocks.token).toHaveBeenCalledTimes(1)
      expect(notificationPermission.permission.value).toBe('denied')
      expect(deviceRegistration.state.value).toBe('idle')
    } finally {
      vi.useRealTimers()
    }
  })

  it('WebKit の PWA で設定から許可すると案内を閉じる', async () => {
    mocks.webkit.mockReturnValue(true)
    const notification = {
      permission: 'default',
      requestPermission: async () => {
        notification.permission = 'granted'
        return notification.permission
      }
    }
    vi.stubGlobal('Notification', notification)
    startNotificationSession('user')
    expect(mocks.addToast).toHaveBeenCalledOnce()

    await notificationPermission.requestPermission()
    await flushPromises()
    expect(mocks.deleteToast).toHaveBeenCalledExactlyOnceWith(7)
    expect(mocks.register).toHaveBeenCalledOnce()
  })

  it('400 で直ちに購読解除と削除を開始し、削除完了後に再登録する', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const deletion = Promise.withResolvers<boolean>()
    mocks.remove.mockReturnValueOnce(deletion.promise)
    mocks.register.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 400 }
    })
    startNotificationSession('user')
    await flushPromises()
    expect(deviceRegistration.state.value).toBe('pending')
    expect(mocks.unsubscribe).toHaveBeenCalledOnce()
    expect(mocks.remove).toHaveBeenCalledOnce()

    mocks.token.mockResolvedValueOnce('new')
    expect(mocks.token).toHaveBeenCalledOnce()

    deletion.resolve(true)
    await flushPromises()
    expect(mocks.listen).toHaveBeenCalledTimes(2)
    expect(mocks.remove).toHaveBeenCalledOnce()
    expect(mocks.register).toHaveBeenLastCalledWith(
      { token: 'new' },
      { signal: expect.any(AbortSignal) }
    )
    expect(deviceRegistration.state.value).toBe('registered')
  })

  it('再取得したトークンも 400 の場合は自動再登録を打ち切る', async () => {
    const conflict = { isAxiosError: true, response: { status: 400 } }
    mocks.register
      .mockRejectedValueOnce(conflict)
      .mockRejectedValueOnce(conflict)

    startNotificationSession('user')
    await flushPromises()
    window.dispatchEvent(new Event('online'))
    await flushPromises()

    expect(mocks.register).toHaveBeenCalledTimes(2)
    expect(deviceRegistration.state.value).toBe('failed')
  })

  it('前ユーザーの購読を解除できるまで次のトークンを取得しない', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    mocks.remove
      .mockRejectedValueOnce(new Error())
      .mockRejectedValueOnce(new Error())
    startNotificationSession('first')
    await flushPromises()
    logoutNotifications()
    await flushPromises()

    startNotificationSession('second')
    await flushPromises()
    expect(mocks.remove).toHaveBeenCalledTimes(2)
    expect(mocks.token).toHaveBeenCalledTimes(1)
    expect(deviceRegistration.state.value).toBe('failed')

    mocks.token.mockResolvedValueOnce('new')
    deviceRegistration.retry()
    await flushPromises()
    expect(mocks.remove).toHaveBeenCalledTimes(3)
    expect(mocks.register).toHaveBeenLastCalledWith(
      { token: 'new' },
      { signal: expect.any(AbortSignal) }
    )
    expect(deviceRegistration.state.value).toBe('registered')
  })

  it('取得中に別タブが購読を更新したら古いトークンを送らず、新しい購読も解除しない', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const token = Promise.withResolvers<string>()
    mocks.token.mockReturnValueOnce(token.promise)
    startNotificationSession('first')
    await flushPromises()
    expect(mocks.token).toHaveBeenCalledOnce()

    const unsubscribe = vi.fn(async () => true)
    mocks.getSubscription.mockResolvedValue({ endpoint: 'second', unsubscribe })
    token.resolve('stale')
    await flushPromises()
    expect(mocks.register).not.toHaveBeenCalled()
    expect(deviceRegistration.state.value).toBe('failed')

    logoutNotifications()
    await flushPromises()
    expect(unsubscribe).not.toHaveBeenCalled()
    expect(mocks.remove).not.toHaveBeenCalled()
  })

  it('初回購読の作成後に確認したトークンを登録する', async () => {
    mocks.getSubscription
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
    mocks.token
      .mockResolvedValueOnce('initial')
      .mockResolvedValueOnce('confirmed')
    startNotificationSession('user')
    await flushPromises()

    expect(mocks.register).toHaveBeenCalledExactlyOnceWith(
      { token: 'confirmed' },
      { signal: expect.any(AbortSignal) }
    )
  })

  it('初回ログイン確認の 401 で前回起動時の購読を解除する', async () => {
    const onUnauthorized = prepareNotificationLogout()
    onUnauthorized()
    await flushPromises()
    expect(mocks.remove).toHaveBeenCalledOnce()
  })

  it('ログイン確認中に別タブが更新した購読を 401 で解除しない', async () => {
    const onUnauthorized = prepareNotificationLogout()
    await flushPromises()

    const unsubscribe = vi.fn(async () => true)
    mocks.getSubscription.mockResolvedValue({ endpoint: 'second', unsubscribe })
    onUnauthorized()
    await flushPromises()

    expect(mocks.remove).not.toHaveBeenCalled()
    expect(unsubscribe).not.toHaveBeenCalled()
  })

  it('古いログイン確認の 401 で新しいセッションを停止しない', async () => {
    const onUnauthorized = prepareNotificationLogout()
    startNotificationSession('user')
    await flushPromises()
    onUnauthorized()
    await flushPromises()

    expect(mocks.remove).not.toHaveBeenCalled()
    expect(deviceRegistration.state.value).toBe('registered')
  })

  it('許可待ちでログアウトすると歓迎通知を表示しない', async () => {
    const permission = Promise.withResolvers<string>()
    const notification = {
      permission: 'default',
      requestPermission: () => permission.promise
    }
    vi.stubGlobal('Notification', notification)
    const showNotification = vi.fn()
    Object.assign(navigator.serviceWorker, {
      ready: Promise.resolve({ showNotification })
    })

    startNotificationSession('user')
    logoutNotifications()
    notification.permission = 'granted'
    permission.resolve('granted')
    await flushPromises()

    expect(showNotification).not.toHaveBeenCalled()
    expect(mocks.register).not.toHaveBeenCalled()
  })
})
