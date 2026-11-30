// Feed en tiempo real del panel (RF01 de la E3). Conecta con el stream SSE del backend y lo
// mantiene vivo; la página que lo muestra es src/pages/LiveFeed.jsx.
//
// Cómo se conecta (detalle en backend/docs/feed-tiempo-real.md):
//
// 1. Pide un ticket a POST /feed/ticket con el token de Auth0, como cualquier llamada de la API.
// 2. Abre un EventSource en `streamUrl?ticket=...`. EventSource no puede mandar el header
//    Authorization, por eso existe el ticket. Sirve una sola vez y vence en 30 s.
// 3. Guarda el `id` del último evento. Es el cursor del backend: al reconectarse lo manda en
//    `lastEventId` y el stream sigue justo después, sin perder ni repetir eventos.
//
// Cualquier corte se maneja acá y no con la reconexión automática del navegador, porque esa
// reusa la misma URL con un ticket ya gastado y siempre recibe 401. Ante un error se cierra el
// EventSource, se espera (1 s, 2 s, 4 s... hasta 30 s) y se pide un ticket nuevo. El aviso
// `session-expired`, que el backend manda a los 15 minutos, reconecta sin esperar.

import { useCallback, useEffect, useRef, useState } from 'react'
import { useApi } from './api'

// Categorías que manda el backend en el campo `event:` de cada mensaje SSE.
export const FEED_CATEGORIES = ['market', 'wallet', 'saga', 'alert', 'cycle']

// Eventos que se guardan en memoria; los más viejos se descartan.
export const MAX_EVENTS = 500

const MAX_DELAY_MS = 30_000
// Una conexión que duró al menos esto se considera sana: el siguiente corte espera poco.
const STABLE_MS = 10_000

// Espera antes del reintento número `attempt` (0, 1, 2...), con ±25 % de azar para que varios
// paneles no se reconecten todos en el mismo segundo después de un deploy.
export function reconnectDelay(attempt, random = Math.random) {
  const base = Math.min(MAX_DELAY_MS, 1000 * 2 ** attempt)
  return Math.round(base * (0.75 + random() * 0.5))
}

// URL del stream. `streamUrl` viene del backend: absoluta en producción
// (https://melchort.me/feed/stream, sin API Gateway) o relativa en local, donde el proxy de
// Vite la lleva al backend.
export function buildStreamUrl(streamUrl, ticket, lastEventId, origin = window.location.origin) {
  const url = new URL(streamUrl, origin)
  url.searchParams.set('ticket', ticket)
  if (lastEventId) url.searchParams.set('lastEventId', lastEventId)
  return url.toString()
}

// Agrega un evento al comienzo de la lista (lo más nuevo arriba) sin repetirlo y sin pasar de
// `max`. `key` es la fila de origen en el backend, que nunca se emite dos veces.
export function addEvent(list, event, max = MAX_EVENTS) {
  if (list.some((item) => item.key === event.key)) return list
  return [event, ...list].slice(0, max)
}

// Estado de la conexión: `state` es connecting, open o reconnecting; `error` explica el último
// corte y `retryInMs` cuánto se espera antes de volver a intentar.
const INITIAL_STATUS = { state: 'connecting', attempt: 0, error: null, retryInMs: 0 }

export function useLiveFeed() {
  const api = useApi()
  const [events, setEvents] = useState([])
  const [status, setStatus] = useState(INITIAL_STATUS)
  const [lastEventId, setLastEventId] = useState(null)
  const [received, setReceived] = useState(0)
  // Subirlo fuerza una reconexión (botón "Reconectar").
  const [generation, setGeneration] = useState(0)
  // El cursor sobrevive a las reconexiones; vive en un ref para no reiniciar el efecto.
  const lastIdRef = useRef(null)
  // `api` también va en un ref: si su identidad cambiara entre renders (por ejemplo, si cambia
  // la función de Auth0), el efecto no debe cerrar y reabrir el stream por eso.
  const apiRef = useRef(api)
  useEffect(() => {
    apiRef.current = api
  })

  useEffect(() => {
    let source = null
    let timer = null
    let stopped = false
    let attempt = 0
    let openedAt = 0

    const close = () => {
      if (source) source.close()
      source = null
    }

    const retry = (reason, { immediate = false } = {}) => {
      close()
      if (stopped) return
      if (openedAt && Date.now() - openedAt >= STABLE_MS) attempt = 0
      openedAt = 0
      const delay = immediate ? 0 : reconnectDelay(attempt)
      if (!immediate) attempt += 1
      setStatus({ state: 'reconnecting', attempt, error: reason, retryInMs: delay })
      timer = setTimeout(connect, delay)
    }

    const onFeedEvent = (message) => {
      let data
      try {
        data = JSON.parse(message.data)
      } catch {
        return
      }
      if (message.lastEventId) lastIdRef.current = message.lastEventId
      attempt = 0
      setLastEventId(lastIdRef.current)
      setReceived((count) => count + 1)
      const event = { ...data, eventId: message.lastEventId, key: `${data.source}:${data.sourceId}` }
      setEvents((list) => addEvent(list, event))
    }

    async function connect() {
      timer = null
      if (stopped) return
      if (attempt === 0) setStatus(INITIAL_STATUS)

      let ticket
      try {
        ticket = await apiRef.current.post('/feed/ticket')
      } catch (err) {
        retry(err.message || 'No se pudo pedir el ticket del feed')
        return
      }
      if (stopped) return

      const current = new EventSource(buildStreamUrl(ticket.streamUrl, ticket.ticket, lastIdRef.current))
      source = current
      // Los listeners de un EventSource ya reemplazado no hacen nada.
      const live = (handler) => (message) => {
        if (source === current) handler(message)
      }
      current.onopen = live(() => {
        openedAt = Date.now()
        setStatus({ state: 'open', attempt, error: null, retryInMs: 0 })
      })
      current.onerror = live(() => retry('Se cortó la conexión con el feed'))
      for (const category of FEED_CATEGORIES) {
        current.addEventListener(category, live(onFeedEvent))
      }
      current.addEventListener('session-expired', live(() => retry(null, { immediate: true })))
      current.addEventListener(
        'feed-error',
        live(() => retry('El backend no pudo leer los eventos')),
      )
    }

    connect()
    return () => {
      stopped = true
      clearTimeout(timer)
      close()
    }
  }, [generation])

  const reconnect = useCallback(() => setGeneration((value) => value + 1), [])
  const clear = useCallback(() => setEvents([]), [])

  return { events, status, lastEventId, received, reconnect, clear }
}
