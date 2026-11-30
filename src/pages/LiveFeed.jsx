import { useMemo, useState } from 'react'
import { FEED_CATEGORIES, MAX_EVENTS, useLiveFeed } from '../liveFeed'
import { formatDate } from '../format'
import './LiveFeed.css'

// RF01 de la E3: lo que pasa en el nodo en tiempo real, por SSE y sin polling. Mensajes del
// mercado (ofertas vistas, bids enviados y recibidos con su resultado), eventos de la wallet,
// transiciones de las sagas y alertas disparadas. La conexión y la reconexión están en
// src/liveFeed.js; esta página solo filtra y muestra.
//
// Para diagnosticar un incidente, un clic en un swapId, idpk o cycleId filtra el feed por ese
// valor: aparece el recorrido completo de ese swap, desde el bid hasta la saga y la wallet.

const CATEGORY_INFO = {
  market: { label: 'Mercado', tone: 'info' },
  wallet: { label: 'Wallet', tone: 'success' },
  saga: { label: 'Saga', tone: 'warning' },
  alert: { label: 'Alerta', tone: 'danger' },
  cycle: { label: 'Ciclo', tone: 'neutral' },
}

const STATUS_INFO = {
  connecting: { label: 'Conectando…', tone: 'neutral' },
  open: { label: 'En vivo', tone: 'success' },
  reconnecting: { label: 'Reconectando…', tone: 'warning' },
}

const SOURCE_LABELS = {
  'market-in': 'mercado',
  outbox: 'outbox',
  'message-log': 'registro',
  wallet: 'wallet',
  saga: 'saga',
  alert: 'New Relic',
}

const PHASES = {
  start: { label: 'Inicio', tone: 'info' },
  compensation: { label: 'Compensación', tone: 'warning' },
  terminal: { label: 'Terminal', tone: 'success' },
}

const ALERT_STATES = {
  ACTIVATED: 'danger',
  CREATED: 'danger',
  ACKNOWLEDGED: 'warning',
  CLOSED: 'success',
}

function Badge({ tone = 'neutral', children }) {
  return <span className={`status-badge status-${tone}`}>{children}</span>
}

function shortId(value) {
  return value.length > 10 ? `${value.slice(0, 8)}…` : value
}

function formatTime(value) {
  return value ? new Date(value).toLocaleTimeString('es-CL') : '—'
}

// Un clic filtra el feed por ese valor.
function CorrelationChip({ label, value, onPick }) {
  if (!value) return null
  return (
    <button type="button" className="feed-chip-link" title={`Filtrar por ${label} ${value}`} onClick={() => onPick(value)}>
      {label} {shortId(value)}
    </button>
  )
}

function EventBadges({ event }) {
  const category = CATEGORY_INFO[event.category] ?? { label: event.category, tone: 'neutral' }
  const phase = event.category === 'saga' ? PHASES[event.detail?.phase] : null
  const alertTone = event.category === 'alert' ? ALERT_STATES[event.type] : null
  return (
    <div className="feed-badges">
      <Badge tone={category.tone}>{category.label}</Badge>
      {phase && <Badge tone={phase.tone}>{phase.label}</Badge>}
      {alertTone && <Badge tone={alertTone}>{event.type}</Badge>}
    </div>
  )
}

function EventRow({ event, expanded, onToggle, onPick }) {
  const direction = event.direction === 'in' ? '←' : event.direction === 'out' ? '→' : ''
  return (
    <>
      <tr className={`feed-row ${expanded ? 'feed-row-open' : ''}`} onClick={onToggle}>
        <td className="feed-time" title={formatDate(event.at)}>
          {formatTime(event.at)}
        </td>
        <td>
          <EventBadges event={event} />
        </td>
        <td className="feed-source">
          <span title={direction === '←' ? 'Entrante' : direction === '→' ? 'Saliente' : undefined}>
            {direction}
          </span>{' '}
          {SOURCE_LABELS[event.source] ?? event.source}
        </td>
        <td>
          <strong>{event.type}</strong>
        </td>
        <td>{event.summary}</td>
        <td onClick={(e) => e.stopPropagation()}>
          <div className="feed-correlation">
            <CorrelationChip label="swap" value={event.swapId} onPick={onPick} />
            <CorrelationChip label="idpk" value={event.idpk} onPick={onPick} />
            <CorrelationChip label="ciclo" value={event.cycleId} onPick={onPick} />
          </div>
        </td>
      </tr>
      {expanded && (
        <tr className="feed-detail">
          <td colSpan={6}>
            <pre>
              {JSON.stringify(
                {
                  source: event.source,
                  sourceId: event.sourceId,
                  at: event.at,
                  cycleId: event.cycleId,
                  swapId: event.swapId,
                  idpk: event.idpk,
                  detail: event.detail,
                  cursor: event.eventId,
                },
                null,
                2,
              )}
            </pre>
          </td>
        </tr>
      )}
    </>
  )
}

// Alertas cuyo último estado conocido no es CLOSED. `events` viene de lo más nuevo a lo más viejo.
function activeAlerts(events) {
  const seen = new Map()
  for (const event of events) {
    const issue = event.detail?.issueId
    if (event.category === 'alert' && issue && !seen.has(issue)) seen.set(issue, event.type)
  }
  return [...seen.values()].filter((state) => state !== 'CLOSED').length
}

function matches(event, needle) {
  if (!needle) return true
  return [event.summary, event.type, event.cycleId, event.swapId, event.idpk, event.source]
    .filter(Boolean)
    .some((value) => String(value).toLowerCase().includes(needle))
}

function LiveFeed() {
  const { events, status, lastEventId, received, reconnect, clear } = useLiveFeed()
  const [enabled, setEnabled] = useState(() => new Set(FEED_CATEGORIES))
  const [search, setSearch] = useState('')
  const [frozen, setFrozen] = useState(null)
  const [expanded, setExpanded] = useState(null)

  // En pausa se sigue recibiendo, pero la tabla queda quieta para poder leerla.
  const shown = frozen ? frozen.events : events
  const pending = frozen ? received - frozen.received : 0

  const counts = useMemo(() => {
    const result = Object.fromEntries(FEED_CATEGORIES.map((category) => [category, 0]))
    for (const event of shown) result[event.category] = (result[event.category] ?? 0) + 1
    return result
  }, [shown])

  const visible = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return shown.filter((event) => enabled.has(event.category) && matches(event, needle))
  }, [shown, enabled, search])

  const alertsOpen = useMemo(() => activeAlerts(events), [events])

  const toggleCategory = (category) => {
    setEnabled((current) => {
      const next = new Set(current)
      if (next.has(category)) next.delete(category)
      else next.add(category)
      return next
    })
  }

  const togglePause = () => {
    setFrozen((current) => (current ? null : { events, received }))
  }

  const statusInfo = STATUS_INFO[status.state] ?? STATUS_INFO.connecting

  return (
    <div className="page live-feed">
      <div className="page-header">
        <div>
          <span className="eyebrow">RF01 · Operación</span>
          <h2>Feed en vivo</h2>
          <p className="page-description">
            Mensajes del mercado, eventos de la wallet, transiciones de las sagas y alertas, a medida que
            pasan. Un clic en una fila muestra su detalle; un clic en un swap, idpk o ciclo filtra por ese
            valor.
          </p>
        </div>
        <div className="page-meta">
          <Badge tone={statusInfo.tone}>{statusInfo.label}</Badge>
          {status.state === 'reconnecting' && status.error && (
            <span>
              {status.error} · reintento en {Math.ceil(status.retryInMs / 1000)} s
            </span>
          )}
          <span className="mono" title="Cursor del último evento recibido (Last-Event-ID)">
            {lastEventId ? `último id ${lastEventId}` : 'sin eventos todavía'}
          </span>
          <div className="feed-actions">
            <button type="button" className="secondary-button" onClick={togglePause}>
              {frozen ? 'Reanudar' : 'Pausar'}
            </button>
            <button type="button" className="secondary-button" onClick={reconnect}>
              Reconectar
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                clear()
                setFrozen(null)
                setExpanded(null)
              }}
            >
              Limpiar
            </button>
          </div>
        </div>
      </div>

      <div className="card detail-grid feed-metrics">
        <div className="metric-card">
          <span>Mercado</span>
          <strong>{counts.market}</strong>
          <span className="muted">Ofertas, bids y respuestas</span>
        </div>
        <div className="metric-card">
          <span>Wallet</span>
          <strong>{counts.wallet}</strong>
          <span className="muted">Eventos aplicados al ledger</span>
        </div>
        <div className="metric-card">
          <span>Sagas</span>
          <strong>{counts.saga}</strong>
          <span className="muted">Transiciones e inicios</span>
        </div>
        <div className="metric-card">
          <span>Alertas activas</span>
          <strong style={{ color: alertsOpen > 0 ? 'var(--danger-text)' : undefined }}>{alertsOpen}</strong>
          <span className="muted">Sin CLOSED de New Relic</span>
        </div>
      </div>

      <div className="card filter-row">
        <div className="feed-toggles" role="group" aria-label="Tipos de evento">
          {FEED_CATEGORIES.map((category) => (
            <button
              key={category}
              type="button"
              aria-pressed={enabled.has(category)}
              className={`feed-toggle ${enabled.has(category) ? 'feed-toggle-on' : ''}`}
              onClick={() => toggleCategory(category)}
            >
              {CATEGORY_INFO[category].label} <span className="count-badge">{counts[category] ?? 0}</span>
            </button>
          ))}
        </div>
        <label className="feed-search">
          Buscar
          <input
            type="search"
            placeholder="swapId, idpk, ciclo o texto"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        {search && (
          <button type="button" className="secondary-button" onClick={() => setSearch('')}>
            Quitar búsqueda
          </button>
        )}
      </div>

      {frozen && (
        <button type="button" className="card feed-paused" onClick={togglePause}>
          En pausa · {pending} evento{pending === 1 ? '' : 's'} nuevo{pending === 1 ? '' : 's'} sin mostrar. Clic
          para reanudar.
        </button>
      )}

      {shown.length === 0 ? (
        <div className="card empty-state">
          <strong>Esperando eventos</strong>
          <span>
            Al conectarse llegan los últimos eventos de cada fuente y después todo lo nuevo. Si el mercado está
            cerrado puede no haber movimiento.
          </span>
        </div>
      ) : visible.length === 0 ? (
        <div className="card empty-state">
          <strong>Ningún evento calza con los filtros</strong>
          <span>Activa más tipos o cambia la búsqueda.</span>
        </div>
      ) : (
        <div className="card table-wrap">
          <table className="data-table feed-table">
            <thead>
              <tr>
                <th>Hora</th>
                <th>Tipo</th>
                <th>Fuente</th>
                <th>Evento</th>
                <th>Resumen</th>
                <th>Correlación</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((event) => (
                <EventRow
                  key={event.key}
                  event={event}
                  expanded={expanded === event.key}
                  onToggle={() => setExpanded((current) => (current === event.key ? null : event.key))}
                  onPick={setSearch}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="muted feed-footnote">
        Se guardan los últimos {MAX_EVENTS} eventos de esta sesión. Al reconectarse, el feed sigue desde el último
        id recibido, sin perder ni repetir eventos.
      </p>
    </div>
  )
}

LiveFeed.meta = { id: 'live-feed', label: 'En vivo', order: 15 }

export default LiveFeed
