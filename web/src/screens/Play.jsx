import { useParams } from 'react-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api.js'
import USMap from '../USMap.jsx'
import StateDistrictMap from '../StateDistrictMap.jsx'
import { sideLabel, POSITION_CHOICES, SIDE_COLORS } from '../issues.js'

const WEEKLY_TIME = 80
const SEAT_COLORS = ['#ff5b5b', '#4f8cff', '#3ecf8e', '#b07bff', '#ffb23e', '#38d6d6',
  '#ff8fce', '#a0d24a', '#d98b4a', '#8a94ff']

// Base org cost for a state — scales with the state's size. The server sends
// it per state (state.org_base_cost); fall back to the medium tier for match
// docs serialized before that field existed.
function orgBaseCost(stateObj) {
  return stateObj?.org_base_cost ?? 10000
}
// Cost to build `count` org tiers from `fromTier` — mirrors game_service.org_build_cost.
function orgBuildCost(stateObj, fromTier, count) {
  const base = orgBaseCost(stateObj)
  let total = 0, tier = fromTier
  for (let i = 0; i < count; i++) { total += tier <= 1 ? base : base * tier; tier++ }
  return total
}
function contestWeekOf(state, name) {
  const e = state.config.calendar.find((c) => c[0] === name)
  return e ? e[1] : null
}
function leaderSeat(stateObj) {
  const p = stateObj.polling_average
  if (!p || !p.length || p.every((x) => x === 0)) return null
  return p.indexOf(Math.max(...p)) + 1
}

export default function Play() {
  const { token } = useParams()
  const [info, setInfo] = useState(null)
  const [state, setState] = useState(null)
  const [status, setStatus] = useState(null)
  const [move, setMove] = useState({ campaigning: {}, ads: {}, orgs: {} })
  const [selected, setSelected] = useState(null)
  const [districtSel, setDistrictSel] = useState(null)
  const [showHistory, setShowHistory] = useState(false)
  const [showOpponents, setShowOpponents] = useState(false)
  const [mapIssue, setMapIssue] = useState(null)   // issue overlay; null colors by leader
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const pollRef = useRef(null)

  async function load(who) {
    who = who || info
    const s = await api.getState(who.match_id, token)
    setState(s.state)
    setStatus(s.status)
    setMove({ campaigning: {}, ads: {}, orgs: {} })
    setError('')
  }

  useEffect(() => {
    (async () => {
      try {
        const who = await api.resolveToken(token)
        setInfo(who)
        await load(who)
      } catch (e) { setError(e.message) }
    })()
    return () => pollRef.current && clearInterval(pollRef.current)
  }, [token])

  const isSpectator = info?.controller === 'spectator'
  const seat = info?.seat
  const idx = seat - 1
  const me = state && seat != null && !isSpectator ? state.players[String(seat)] : null

  // Spectators just watch — poll for the latest state.
  useEffect(() => {
    if (!isSpectator) return
    const iv = setInterval(() => { load().catch(() => {}) }, 5000)
    return () => clearInterval(iv)
  }, [isSpectator])

  // Clear the highlighted district whenever the selected state changes.
  useEffect(() => { setDistrictSel(null) }, [selected])

  // An open issue overlay moves to the new issue of the week each week.
  useEffect(() => {
    if (state) setMapIssue((m) => (m == null ? m : state.event_of_week))
  }, [state?.current_date])

  const totals = useMemo(() => {
    if (!state) return { time: 0, money: 0 }
    let time = 0, money = 0
    for (const dists of Object.values(move.campaigning)) for (const h of Object.values(dists)) time += h
    for (const dists of Object.values(move.ads)) for (const d of Object.values(dists)) money += d
    for (const [sname, count] of Object.entries(move.orgs)) {
      if (!count) continue
      money += orgBuildCost(state.states[sname], state.states[sname].organizations[idx], count)
    }
    return { time, money }
  }, [move, state, idx])

  const timeLeft = WEEKLY_TIME - totals.time
  const moneyLeft = me ? me.resources[1] - totals.money : 0
  // A week can start in debt (income goes negative with negative support and
  // momentum); spending nothing is still a valid turn then.
  const overBudget = timeLeft < 0 || (totals.money > 0 && moneyLeft < 0)

  function setCampaign(sname, dname, hours) {
    setMove((m) => {
      const c = { ...m.campaigning, [sname]: { ...(m.campaigning[sname] || {}) } }
      if (hours > 0) c[sname][dname] = hours; else delete c[sname][dname]
      if (Object.keys(c[sname]).length === 0) delete c[sname]
      return { ...m, campaigning: c }
    })
  }
  function setAd(sname, dname, dollars) {
    setMove((m) => {
      const a = { ...m.ads, [sname]: { ...(m.ads[sname] || {}) } }
      if (dollars > 0) a[sname][dname] = dollars; else delete a[sname][dname]
      if (Object.keys(a[sname]).length === 0) delete a[sname]
      return { ...m, ads: a }
    })
  }
  function setOrg(sname, count) {
    setMove((m) => {
      const o = { ...m.orgs }
      if (count > 0) o[sname] = count; else delete o[sname]
      return { ...m, orgs: o }
    })
  }

  async function submit() {
    if (!info || overBudget) return
    const wk = status?.current_week
    const offBallot = [...new Set([...Object.keys(move.campaigning), ...Object.keys(move.ads)])]
      .filter((s) => !(state.states[s].organizations[idx] > 0) && !move.orgs[s])
    const msg = `End your turn${wk ? ` for week ${wk}` : ''}? Your moves will be locked in and submitted to the other players.` +
      (offBallot.length
        ? `\n\nYou're not on the ballot in ${offBallot.join(', ')}, so support you build there won't count in the vote.`
        : '')
    if (!window.confirm(msg)) return
    setBusy(true); setError('')
    try {
      const res = await api.submitMove(info.match_id, token, move)
      setStatus(res.status)
      if (res.result === 'resolved') await load()
      else startPolling()
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  async function unsubmit() {
    setBusy(true); setError('')
    try {
      const res = await api.unsubmitMove(info.match_id, token)
      if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null }
      await load()  // reload: iSubmitted flips back to false so the plan is editable again
      // load() clears the plan; restore the retracted move so the player can
      // tweak it rather than redo everything.
      const m = res.move || {}
      setMove({ campaigning: m.campaigning || {}, ads: m.ads || {}, orgs: m.orgs || {} })
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  function startPolling() {
    if (pollRef.current) clearInterval(pollRef.current)
    const startWeek = status?.current_week
    pollRef.current = setInterval(async () => {
      try {
        const st = await api.status(info.match_id, token)
        setStatus(st)
        if (st.current_week !== startWeek || st.game_over) {
          clearInterval(pollRef.current); pollRef.current = null
          await load()
        }
      } catch { /* keep polling */ }
    }, 3000)
  }

  if (error && !state) return <div className="wrap"><p className="error">{error}</p></div>
  if (!state || (!me && !isSpectator)) return <div className="wrap"><p className="muted">Loading…</p></div>

  if (isSpectator) {
    return <Spectator state={state} status={status}
      onAdvance={async () => { await api.advance(info.match_id, token); await load() }} />
  }

  // Issues mode: a human picks their platform the first time they open the seat.
  if (state.config.issues_mode && me && !(me.positions && me.positions.length)) {
    return <PlatformPicker state={state} matchId={info.match_id} token={token}
      name={me.public_name} onDone={() => load()} />
  }

  const iSubmitted = status?.seats?.find((s) => s.seat === seat)?.submitted
  const gameOver = status?.game_over

  if (showHistory) {
    return (
      <div className="wrap wrap-wide">
        <div className="spread">
          <h1>{me.public_name || `Seat ${seat}`} <span className="muted small">· history</span></h1>
          <button className="secondary small" onClick={() => setShowHistory(false)}>← Back to game</button>
        </div>
        <History matchId={info.match_id} token={token} seats={state.config.seats}
          states={state.states} mySeat={seat} gameOver={gameOver} />
      </div>
    )
  }

  return (
    <div className="wrap wrap-wide">
      <div className="spread">
        <h1>{me.public_name || `Seat ${seat}`}</h1>
        <div className="row">
          <button className="secondary small" onClick={() => setShowOpponents(true)}>👥 Opponents</button>
          <button className="secondary small" onClick={() => setShowHistory(true)}>📜 History</button>
          <span className="pill">Week {state.current_date} / {state.config.num_turns}</span>
        </div>
      </div>

      {showOpponents && <Opponents state={state} mySeat={seat} onClose={() => setShowOpponents(false)} />}

      {state.config.issues_mode && state.config.issues?.[state.event_of_week] && (
        <IssueBanner issue={state.config.issues[state.event_of_week]} me={me} eventIdx={state.event_of_week} />
      )}
      {Object.keys(state.week_results?._state_results || {}).length > 0 && (
        <LastWeek results={state.week_results} seats={state.config.seats} states={state.states} />
      )}

      {gameOver ? (
        <FinalResults state={state} />
      ) : (
        <div className="play-grid">
          {/* LEFT — vote calendar + search (mirrors the desktop sidebar) */}
          <aside className="col-left">
            <CalendarPanel state={state} idx={idx} move={move} selected={selected}
              onSelect={setSelected} setOrg={setOrg} disabled={iSubmitted} />
          </aside>

          {/* CENTER — national map; drills into a state's district map */}
          <main className="col-center">
            <div className="panel">
              {selected ? (
                <>
                  <div className="spread" style={{ marginBottom: 8 }}>
                    <strong>{selected} <span className="muted small">· districts</span></strong>
                    <button className="secondary small" onClick={() => setSelected(null)}>← National map</button>
                  </div>
                  <StateDistrictMap stateName={selected} state={state} idx={idx}
                    seatColors={SEAT_COLORS} selectedDistrict={districtSel} onSelectDistrict={setDistrictSel} />
                  <p className="muted small" style={{ textAlign: 'center', marginTop: 6 }}>
                    Districts colored by current leader · click one to highlight it in the panel →
                  </p>
                </>
              ) : (
                <>
                  {state.config.issues_mode && state.config.issues?.length > 0 && (
                    <div className="row" style={{ gap: 8, marginBottom: 8 }}>
                      <button className={mapIssue == null ? 'small' : 'secondary small'}
                        onClick={() => setMapIssue(null)}>Poll leader</button>
                      <button className={mapIssue != null ? 'small' : 'secondary small'}
                        onClick={() => setMapIssue((m) => m ?? state.event_of_week)}>Issue stances</button>
                      {mapIssue != null && (
                        <select value={mapIssue} onChange={(e) => setMapIssue(Number(e.target.value))}>
                          {state.config.issues.map((iss, i) => (
                            <option key={iss.name} value={i}>
                              {iss.name}{i === state.event_of_week ? ' (this week)' : ''}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  )}
                  <USMap state={state} selected={selected} onSelect={setSelected} seatColors={SEAT_COLORS}
                    issueIdx={mapIssue} />
                  {mapIssue != null ? (
                    <IssueLegend issue={state.config.issues[mapIssue]} myPos={me.positions?.[mapIssue]}
                      thisWeek={mapIssue === state.event_of_week} />
                  ) : (
                    <p className="muted small" style={{ textAlign: 'center', marginTop: 6 }}>
                      Colored by current leader · <span style={{ color: '#ffb23e' }}>orange</span> = votes this/next week · click a state to open its districts
                    </p>
                  )}
                </>
              )}
            </div>
          </main>

          {/* RIGHT — dashboard + the selected state's districts */}
          <aside className="col-right">
            <Dashboard me={me} timeLeft={timeLeft} moneyLeft={moneyLeft} over={overBudget} />
            {!iSubmitted && (
              <div className="panel">
                <div className="muted small" style={{ marginBottom: 8 }}>Unused time auto-fundraises. Leftover money carries over.</div>
                <button onClick={submit} disabled={busy || overBudget} style={{ width: '100%' }}>
                  {busy ? 'Submitting…' : overBudget ? 'Over budget' : 'End Turn'}
                </button>
              </div>
            )}
            <SeatBar status={status} seat={seat} />
            {iSubmitted ? (
              <div className="panel">
                <p className="muted">✓ Turn submitted. Waiting for the other players… (auto-refreshing)</p>
                <button className="secondary" onClick={unsubmit} disabled={busy} style={{ width: '100%' }}>
                  {busy ? 'Working…' : 'Unsubmit & edit turn'}
                </button>
                <p className="muted small" style={{ marginTop: 6 }}>
                  You can pull your turn back and change it until everyone has submitted and the week resolves.
                </p>
              </div>
            ) : selected ? (
              <StateDetail name={selected} state={state} idx={idx} move={move}
                onClose={() => setSelected(null)}
                selectedDistrict={districtSel} onSelectDistrict={setDistrictSel}
                setCampaign={setCampaign} setAd={setAd} setOrg={setOrg} />
            ) : (
              <div className="panel"><p className="muted">Pick a state — from the calendar or the map — to zoom in and campaign, buy ads, and build organization district by district.</p></div>
            )}
          </aside>
        </div>
      )}

      {error && <p className="error">{error}</p>}
    </div>
  )
}

function CalendarPanel({ state, idx, move, selected, onSelect, setOrg, disabled }) {
  const [q, setQ] = useState('')
  const [filter, setFilter] = useState('all')  // all | this | upcoming
  const cur = state.current_date

  const rows = state.config.calendar
    .filter(([name]) => state.states[name])
    .filter(([name]) => name.toLowerCase().includes(q.toLowerCase()))
    .filter(([, week]) => filter === 'all' || (filter === 'this' ? week === cur : week >= cur))

  return (
    <div className="panel col-scroll">
      <h3 style={{ marginBottom: 6 }}>Calendar</h3>
      <input placeholder="Search state…" value={q} onChange={(e) => setQ(e.target.value)}
        style={{ width: '100%', marginBottom: 8 }} />
      <div className="row small" style={{ marginBottom: 8, gap: 10 }}>
        {[['all', 'All'], ['this', 'This week'], ['upcoming', 'Still to vote']].map(([v, l]) => (
          <label key={v} style={{ display: 'flex', gap: 4, alignItems: 'center', cursor: 'pointer', margin: 0 }}>
            <input type="radio" name="calfilter" checked={filter === v} onChange={() => setFilter(v)} />{l}
          </label>
        ))}
      </div>
      <div className="cal-list">
        {rows.map(([name, week]) => {
          const st = state.states[name]
          const org = st.organizations[idx]
          const pending = move.orgs[name] || 0
          const delegates = st.districts.reduce((a, d) => a + d.population, 0)
          const past = week < cur, now = week === cur
          const onBallot = org > 0
          const tier = org + pending
          const cost = orgBuildCost(st, tier, 1)
          const costK = Math.round(cost / 1000)
          const canBuild = org > 0 || cur <= week
          const leader = leaderSeat(st)
          return (
            <div key={name}
              className={'cal-row' + (selected === name ? ' sel' : '') + (past ? ' past' : '') + (onBallot ? ' ballot' : '')}
              onClick={() => onSelect(name)}>
              <div className="cal-main">
                <div className="cal-name">
                  {leader && <span className="leader-dot" style={{ background: SEAT_COLORS[leader - 1] }} />}
                  {now && <span className="pill warn small" style={{ marginRight: 4 }}>now</span>}
                  {onBallot && '★ '}{name}
                </div>
                <div className="muted small">wk {week} · {delegates} del{pending ? ` · +${pending} org` : ''}</div>
              </div>
              {!disabled && !past && canBuild && (
                <button className="secondary small" style={{ whiteSpace: 'nowrap' }}
                  onClick={(e) => { e.stopPropagation(); setOrg(name, pending + 1) }}>
                  {tier === 0 ? `Ballot $${costK}k` : tier === 1 ? `Office $${costK}k` : `+$${costK}k`}
                </button>
              )}
            </div>
          )
        })}
        {rows.length === 0 && <p className="muted small">No states match.</p>}
      </div>
    </div>
  )
}

function Dashboard({ me, timeLeft, moneyLeft, over }) {
  return (
    <div className="panel">
      <div className="budget">
        <div><label>Time left</label><div className={'val' + (timeLeft < 0 ? ' over' : '')}>{timeLeft}h</div></div>
        <div><label>Money left</label><div className={'val' + (moneyLeft < 0 ? ' over' : '')}>${moneyLeft.toLocaleString()}</div></div>
        <div><label>Delegates</label><div className="val">{Math.round(me.delegate_count)}</div></div>
        <div><label>Momentum</label><div className="val">{Math.round(me.momentum)}</div></div>
      </div>
      {over && <p className="error small" style={{ marginTop: 10 }}>You've allocated more than you have — reduce something to end your turn.</p>}
    </div>
  )
}

function SeatBar({ status, seat }) {
  if (!status?.seats) return null
  return (
    <div className="panel">
      <div className="row">
        {status.seats.map((s) => (
          <span key={s.seat} className="pill" style={{ borderColor: SEAT_COLORS[s.seat - 1] }}>
            <span className="leader-dot" style={{ background: SEAT_COLORS[s.seat - 1] }} />
            {s.name}{s.seat === seat ? ' (you)' : ''} · {s.controller === 'human' ? (s.submitted ? 'submitted' : 'thinking') : 'AI'}
          </span>
        ))}
      </div>
    </div>
  )
}

function Spectator({ state, status, onAdvance }) {
  const [busy, setBusy] = useState(false)
  const players = Object.entries(state.players)
    .map(([seat, p]) => ({ seat: Number(seat), name: p.public_name, delegates: Math.round(p.delegate_count), momentum: Math.round(p.momentum) }))
    .sort((a, b) => b.delegates - a.delegates)
  const gameOver = status?.game_over
  // No human submits in an all-AI match, so the viewer steps it a week at a time.
  const aiOnly = !!status?.seats?.length && status.seats.every((s) => s.controller !== 'human')
  async function advance() {
    setBusy(true)
    try { await onAdvance() } finally { setBusy(false) }
  }
  return (
    <div className="wrap">
      <div className="spread">
        <h1>Spectating</h1>
        <div className="row">
          {aiOnly && !gameOver && (
            <button onClick={advance} disabled={busy}>{busy ? 'Playing…' : 'Play next week'}</button>
          )}
          <span className="pill">Week {state.current_date} / {state.config.num_turns}{gameOver ? ' · finished' : ''}</span>
        </div>
      </div>
      <div className="panel">
        <h3>Standings</h3>
        <div style={{ overflowX: 'auto' }}>
          <table>
            <thead><tr><th>#</th><th>Candidate</th><th>Delegates</th><th>Momentum</th><th>This turn</th></tr></thead>
            <tbody>
              {players.map((p, i) => {
                const ss = status?.seats?.find((s) => s.seat === p.seat)
                return (
                  <tr key={p.seat}>
                    <td>{i + 1}</td>
                    <td><span className="leader-dot" style={{ background: SEAT_COLORS[p.seat - 1] }} />{p.name}</td>
                    <td>{p.delegates.toLocaleString()}</td>
                    <td>{p.momentum}</td>
                    <td className="muted small">{ss ? (ss.controller === 'human' ? (ss.submitted ? 'submitted' : 'thinking') : 'AI') : ''}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
      <div className="panel">
        <USMap state={state} selected={null} onSelect={() => {}} seatColors={SEAT_COLORS} />
        <p className="muted small" style={{ textAlign: 'center', marginTop: 6 }}>Colored by current leader · auto-refreshing</p>
      </div>
      {Object.keys(state.week_results?._state_results || {}).length > 0 && (
        <LastWeek results={state.week_results} seats={state.config.seats} states={state.states} />
      )}
      {gameOver && <FinalResults state={state} />}
    </div>
  )
}

function PlatformPicker({ state, matchId, token, name, onDone }) {
  const issues = state.config.issues || []
  const [pos, setPos] = useState(() => issues.map(() => 0))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const randomize = () => setPos(issues.map(() => [-1, 0, 1][Math.floor(Math.random() * 3)]))
  async function confirm() {
    setBusy(true); setErr('')
    try {
      await api.setPositions(matchId, token, pos)
      await onDone()
    } catch (e) { setErr(e.message) } finally { setBusy(false) }
  }
  return (
    <div className="wrap">
      <h1>{name}: choose your platform</h1>
      <p className="muted">Set your stance on each issue. When it's the issue of the week, states that share your stance are easier to win support in; states that clash are harder. This is locked in once you confirm.</p>
      <div className="panel">
        <div style={{ overflowX: 'auto' }}>
          <table>
            <tbody>
              {issues.map((iss, i) => (
                <tr key={iss.name}>
                  <td style={{ fontWeight: 600 }}>{iss.name}</td>
                  <td>
                    <select value={pos[i]} onChange={(e) => setPos(pos.map((v, j) => (j === i ? Number(e.target.value) : v)))}>
                      {POSITION_CHOICES.map((c) => <option key={c.value} value={c.value}>{iss[c.key]}</option>)}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="row" style={{ marginTop: 14 }}>
          <button className="secondary" onClick={randomize}>🎲 Randomize</button>
          <button onClick={confirm} disabled={busy}>{busy ? 'Saving…' : 'Confirm platform'}</button>
        </div>
        {err && <p className="error" style={{ marginTop: 10 }}>{err}</p>}
      </div>
    </div>
  )
}

function Opponents({ state, mySeat, onClose }) {
  const issues = state.config.issues || []
  const showStances = state.config.issues_mode && issues.length > 0
  const players = Object.entries(state.players).map(([seat, p]) => ({ seat: Number(seat), p }))
  const opps = players.filter((o) => o.seat !== mySeat).sort((a, b) => a.seat - b.seat)
  // Your own card comes first, to compare against.
  const mine = players.filter((o) => o.seat === mySeat)
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="spread">
          <h3 style={{ margin: 0 }}>Opponents{showStances ? "' stances" : ''}</h3>
          <button className="secondary small" onClick={onClose}>Close</button>
        </div>
        <div className="opp-grid">
          {[...mine, ...opps].map(({ seat, p }) => (
            <div key={seat} className="panel" style={{ background: 'var(--panel-2)', marginBottom: 0,
              ...(seat === mySeat ? { borderColor: 'var(--accent)' } : {}) }}>
              <div className="row" style={{ marginBottom: 2 }}>
                <span className="leader-dot" style={{ background: SEAT_COLORS[seat - 1] }} />
                <strong>{p.public_name || `Player ${seat}`}</strong>
                {seat === mySeat && <span className="muted small">(you)</span>}
              </div>
              <div className="muted small" style={{ marginBottom: showStances ? 8 : 0 }}>
                Momentum {Math.round(p.momentum)} · Delegates {Math.round(p.delegate_count)}
              </div>
              {showStances && (
                <table><tbody>
                  {issues.map((iss, i) => (
                    <tr key={iss.name}>
                      <td className="muted small">{iss.name}</td>
                      <td className="small">{sideLabel(iss, p.positions?.[i] ?? 0)}</td>
                    </tr>
                  ))}
                </tbody></table>
              )}
            </div>
          ))}
          {opps.length === 0 && <p className="muted">No opponents in this game.</p>}
        </div>
      </div>
    </div>
  )
}

// Key for the map's issue overlay: what each color means, and your own side.
function IssueLegend({ issue, myPos, thisWeek }) {
  const mine = Math.round(myPos ?? 0)
  return (
    <div className="muted small" style={{ textAlign: 'center', marginTop: 6 }}>
      <div className="row" style={{ justifyContent: 'center', gap: 14 }}>
        {POSITION_CHOICES.map(({ value, key }) => (
          <span key={key}>
            <span className="leader-dot" style={{ background: SIDE_COLORS[value] }} />
            {issue[key]}{value === mine && <b style={{ color: 'var(--text)' }}> (you)</b>}
          </span>
        ))}
      </div>
      <div style={{ marginTop: 4 }}>
        {thisWeek
          ? "This week, a state that takes a side makes support easier if it's your side and harder if it isn't; middle states are unaffected."
          : "Not this week's issue, so it doesn't change support right now."}
        {' '}Dimmed = already voted · <span style={{ color: '#ffb23e' }}>orange</span> = votes this/next week
      </div>
    </div>
  )
}

function IssueBanner({ issue, me, eventIdx }) {
  const myPos = me.positions?.[eventIdx] ?? 0
  return (
    <div className="panel" style={{ borderColor: 'var(--accent)' }}>
      <strong>📣 Issue this week: {issue.name}</strong>
      <span className="muted"> · your stance: <b style={{ color: 'var(--text)' }}>{sideLabel(issue, myPos)}</b>. States that share your stance are easier to win support in this week; states that clash are harder.</span>
    </div>
  )
}

function StateDetail({ name, state, idx, move, onClose, setCampaign, setAd, setOrg, selectedDistrict, onSelectDistrict }) {
  const st = state.states[name]
  const myOrg = st.organizations[idx]
  const week = contestWeekOf(state, name)
  const past = week < state.current_date
  const pendingOrg = move.orgs[name] || 0
  const canBuildBallot = myOrg > 0 || week == null || state.current_date <= week

  // Issue alignment for the current week (only in issues mode).
  let align = null
  if (state.config.issues_mode) {
    const issue = state.config.issues?.[state.event_of_week]
    const statePos = Math.round(st.positions?.[state.event_of_week] ?? 0)
    const myPos = Math.round(state.players[String(idx + 1)]?.positions?.[state.event_of_week] ?? 0)
    if (issue) {
      if (statePos === 0) align = { cls: 'muted', text: `${name} is neutral on ${issue.name} this week.` }
      else if (myPos === statePos) align = { cls: 'notice', text: `✓ You align with ${name} on ${issue.name} (${sideLabel(issue, statePos)}) — support is easier here this week.` }
      else align = { cls: 'error', text: `✗ You clash with ${name} on ${issue.name} (they lean ${sideLabel(issue, statePos)}) — support is harder here this week.` }
    }
  }

  // Redistribute the state's currently-allocated time/ads across its districts
  // — evenly, or weighted by each district's delegates — preserving the total
  // (mirrors the desktop Even/Weighted split presets). res honors the input
  // step (1h for time, $1000 for ads).
  function redistribute(kind, weighted) {
    const isTime = kind === 'time'
    const res = isTime ? 1 : 1000
    const alloc = (isTime ? move.campaigning : move.ads)[name] || {}
    const total = Object.values(alloc).reduce((a, b) => a + b, 0)
    const dists = st.districts
    if (total < res || !dists.length) return
    const weights = weighted ? dists.map((d) => d.population) : dists.map(() => 1)
    const wtot = weights.reduce((a, b) => a + b, 0)
    const units = Math.floor(total / res)
    const raw = weights.map((w) => (units * w) / wtot)
    const snapped = raw.map((r) => Math.floor(r))
    const leftover = units - snapped.reduce((a, b) => a + b, 0)
    const order = raw.map((r, i) => [r - snapped[i], i]).sort((a, b) => b[0] - a[0]).map((x) => x[1])
    for (let k = 0; k < leftover; k++) snapped[order[k % order.length]]++
    dists.forEach((d, i) => (isTime ? setCampaign : setAd)(name, d.name, snapped[i] * res))
  }
  function clearState() {
    for (const d of st.districts) { setCampaign(name, d.name, 0); setAd(name, d.name, 0) }
  }

  return (
    <div className="panel">
      <div className="spread">
        <h3 style={{ margin: 0 }}>{name} <span className="muted small">· votes week {week}</span></h3>
        <button className="secondary small" onClick={onClose}>Close</button>
      </div>
      {align && <p className={align.cls + ' small'} style={{ marginTop: 6 }}>{align.text}</p>}
      {past && <p className="muted small">This state has already voted.</p>}
      {myOrg + pendingOrg === 0 && (
        <p className="error small" style={{ marginTop: 6 }}>
          {past
            ? `You weren't on the ballot in ${name}, so you got no votes here.`
            : `You're not on the ballot in ${name}. Support you build here won't count in the vote unless you get on the ballot before it votes in week ${week}.`}
        </p>
      )}
      {!past && (
        <div className="row" style={{ margin: '10px 0' }}>
          <span className="muted small">Organization tier {myOrg}{pendingOrg ? ` → ${myOrg + pendingOrg}` : ''}</span>
          <button className="secondary small" disabled={!canBuildBallot}
            onClick={() => setOrg(name, pendingOrg + 1)}>
            {myOrg + pendingOrg === 0 ? 'Get on ballot' : 'Upgrade org'} (${orgBuildCost(st, myOrg + pendingOrg, 1).toLocaleString()})
          </button>
          {pendingOrg > 0 && <button className="secondary small" onClick={() => setOrg(name, pendingOrg - 1)}>Undo</button>}
          {!canBuildBallot && <span className="muted small">contest already voted</span>}
        </div>
      )}
      {!past && (
        <div className="row small" style={{ marginBottom: 8, gap: 6 }}>
          <span className="muted">Split what's allocated:</span>
          <button className="secondary small" onClick={() => redistribute('time', false)}>Even time</button>
          <button className="secondary small" onClick={() => redistribute('ads', false)}>Even $</button>
          <button className="secondary small" onClick={() => redistribute('time', true)}>Weighted time</button>
          <button className="secondary small" onClick={() => redistribute('ads', true)}>Weighted $</button>
          <button className="secondary small" onClick={clearState}>Clear</button>
        </div>
      )}
      <table className="dtable">
        <thead><tr><th>District</th><th>Del.</th><th>Support</th>{!past && <><th>Hrs</th><th>Ad $</th></>}</tr></thead>
        <tbody>
          {st.districts.map((d) => (
            <tr key={d.name}
              ref={(el) => { if (el && selectedDistrict === d.name.trim()) el.scrollIntoView({ block: 'nearest' }) }}
              onClick={() => onSelectDistrict?.(d.name.trim())}
              style={{ cursor: 'pointer', background: selectedDistrict === d.name.trim() ? 'rgba(79,140,255,.15)' : undefined }}>
              <td>{d.name}</td>
              <td>{d.population}</td>
              <td>
                {d.support.map((s, i) => (
                  <span key={i} title={state.config.seats.find((x) => x.seat === i + 1)?.name}
                    style={{ color: SEAT_COLORS[i], fontWeight: i === idx ? 700 : 400, marginRight: 8 }}>
                    {Math.round(s)}
                  </span>
                ))}
              </td>
              {!past && (
                <>
                  <td><input type="number" min="0" placeholder="0"
                    value={move.campaigning[name]?.[d.name] || ''}
                    onChange={(e) => setCampaign(name, d.name, Math.max(0, parseInt(e.target.value) || 0))} /></td>
                  <td><input type="number" min="0" step="1000" placeholder="0"
                    value={move.ads[name]?.[d.name] || ''}
                    onChange={(e) => setAd(name, d.name, Math.max(0, parseInt(e.target.value) || 0))} /></td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// Seats with support in a state but no organization there: they weren't on
// its ballot, so they got no votes.
function offBallotSeats(stateObj) {
  const support = stateObj?.support || []
  return support.map((_, i) => i + 1)
    .filter((seat) => support[seat - 1] > 0 && !(stateObj.organizations?.[seat - 1] > 0))
}

function VoteShare({ result, stateObj, nameOf }) {
  const off = offBallotSeats(stateObj)
  return (
    <td className="muted small">
      {Object.entries(result.percentages).filter(([, p]) => p > 0)
        .map(([s, p]) => `${nameOf(Number(s))} ${p}%`).join(' · ')}
      {off.length > 0 && ` · not on ballot: ${off.map(nameOf).join(', ')}`}
    </td>
  )
}

function LastWeek({ results, seats, states }) {
  const nameOf = (s) => seats.find((x) => x.seat === s)?.name || `Seat ${s}`
  const stateResults = results._state_results || {}
  return (
    <div className="panel">
      <h3>Last week's results</h3>
      <table>
        <thead><tr><th>State</th><th>Winner</th><th>Vote share</th></tr></thead>
        <tbody>
          {Object.entries(stateResults).map(([sname, r]) => (
            <tr key={sname}>
              <td>{sname}</td>
              <td><span className="leader-dot" style={{ background: SEAT_COLORS[r.winner - 1] }} />{nameOf(r.winner)}</td>
              <VoteShare result={r} stateObj={states[sname]} nameOf={nameOf} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// A move's allocations per state (its districts summed), alphabetical.
function moveByState(mv) {
  const rows = {}
  const row = (st) => {
    if (!rows[st]) rows[st] = { state: st, camp: 0, ads: 0, orgs: 0 }
    return rows[st]
  }
  for (const [st, dists] of Object.entries(mv.campaigning || {})) {
    for (const h of Object.values(dists)) row(st).camp += h
  }
  for (const [st, dists] of Object.entries(mv.ads || {})) {
    for (const d of Object.values(dists)) row(st).ads += d
  }
  for (const [st, n] of Object.entries(mv.orgs || {})) row(st).orgs += n
  return Object.values(rows).filter((r) => r.camp || r.ads || r.orgs)
    .sort((a, b) => a.state.localeCompare(b.state))
}

function summarizeMove(mv) {
  const rows = moveByState(mv)
  const sum = (k) => rows.reduce((t, r) => t + r[k], 0)
  return { camp: sum('camp'), ads: sum('ads'), orgs: sum('orgs'), states: rows.length }
}

function MoveByState({ title, mv, open }) {
  const rows = moveByState(mv)
  return (
    <details open={open} style={{ marginTop: 10 }}>
      <summary className="small" style={{ cursor: 'pointer' }}>{title}</summary>
      {rows.length === 0 ? (
        <p className="muted small">No campaigning, ads or organizations: all {WEEKLY_TIME} hours went to fundraising.</p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table>
            <thead><tr><th>State</th><th>Campaign hrs</th><th>Ad $</th><th>Orgs built</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.state}>
                  <td>{r.state}</td>
                  <td>{r.camp || ''}</td>
                  <td>{r.ads ? `$${r.ads.toLocaleString()}` : ''}</td>
                  <td>{r.orgs ? `+${r.orgs}` : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </details>
  )
}

function History({ matchId, token, seats, states, mySeat, gameOver }) {
  const [log, setLog] = useState(null)
  const [err, setErr] = useState('')
  useEffect(() => {
    api.getLog(matchId, token).then((r) => setLog(r.log)).catch((e) => setErr(e.message))
  }, [matchId, token])
  const nameOf = (s) => seats.find((x) => x.seat === Number(s))?.name || `Seat ${s}`

  if (err) return <p className="error">{err}</p>
  if (!log) return <p className="muted">Loading history…</p>
  if (log.length === 0) return <div className="panel"><p className="muted">No weeks have resolved yet — come back after the first week.</p></div>

  return (
    <>
      {!gameOver && (
        <p className="muted small">Opponents' moves stay hidden until the game ends.</p>
      )}
      {log.slice().reverse().map((entry) => {
        const stateResults = entry.results?._state_results || {}
        const decided = Object.keys(stateResults).length > 0
        const moves = Object.entries(entry.moves).sort((a, b) => Number(a[0]) - Number(b[0]))
        return (
          <div key={entry.week} className="panel">
            <h3 style={{ marginBottom: 8 }}>Week {entry.week}</h3>
            {decided && (
              <div style={{ overflowX: 'auto' }}>
                <table>
                  <thead><tr><th>Decided state</th><th>Winner</th><th>Vote share</th></tr></thead>
                  <tbody>
                    {Object.entries(stateResults).map(([sname, r]) => (
                      <tr key={sname}>
                        <td>{sname}</td>
                        <td><span className="leader-dot" style={{ background: SEAT_COLORS[r.winner - 1] }} />{nameOf(r.winner)}</td>
                        <VoteShare result={r} stateObj={states[sname]} nameOf={nameOf} />
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div style={{ overflowX: 'auto', marginTop: decided ? 10 : 0 }}>
              <table>
                <thead><tr><th>Candidate</th>{decided && <th>Delegates won</th>}<th>Campaign hrs</th><th>Ad $</th><th>Orgs</th><th>States active</th></tr></thead>
                <tbody>
                  {moves.map(([seat, mv]) => {
                    const s = summarizeMove(mv)
                    return (
                      <tr key={seat}>
                        <td><span className="leader-dot" style={{ background: SEAT_COLORS[Number(seat) - 1] }} />{nameOf(seat)}</td>
                        {decided && <td>{Math.round(entry.results?.[seat]?.delegates || 0)}</td>}
                        <td>{s.camp}</td>
                        <td>${s.ads.toLocaleString()}</td>
                        <td>{s.orgs}</td>
                        <td>{s.states}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            {moves.map(([seat, mv]) => (
              <MoveByState key={seat} mv={mv} open={Number(seat) === mySeat}
                title={Number(seat) === mySeat ? 'Your moves by state' : `${nameOf(seat)}'s moves by state`} />
            ))}
          </div>
        )
      })}
    </>
  )
}

function FinalResults({ state }) {
  const players = Object.entries(state.players)
    .map(([seat, p]) => {
      const st = p.stats || {}
      const sup = (st.support_from_org || 0) + (st.support_from_campaign || 0) + (st.support_from_ads || 0)
      return {
        seat: Number(seat), name: p.public_name,
        delegates: Math.round(p.delegate_count),
        statesWon: (st.states_won || []).length,
        districtsWon: st.districts_won || 0,
        org: st.support_from_org || 0, camp: st.support_from_campaign || 0, ads: st.support_from_ads || 0, sup,
      }
    })
    .sort((a, b) => b.delegates - a.delegates)
  const winner = players[0]
  const pct = (v, total) => (total > 0 ? Math.round((v / total) * 100) : 0)
  return (
    <>
      <div className="panel" style={{ textAlign: 'center', borderColor: SEAT_COLORS[winner.seat - 1] }}>
        <h2 style={{ margin: 0 }}>🏆 {winner.name} wins the nomination</h2>
        <p className="muted">{winner.delegates.toLocaleString()} delegates · {winner.statesWon} states carried</p>
      </div>
      <div className="panel">
        <h3>Final standings</h3>
        <div style={{ overflowX: 'auto' }}>
          <table>
            <thead><tr><th>#</th><th>Candidate</th><th>Delegates</th><th>States</th><th>Districts</th><th>Support mix (org / campaign / ads)</th></tr></thead>
            <tbody>
              {players.map((p, i) => (
                <tr key={p.seat}>
                  <td>{i + 1}</td>
                  <td><span className="leader-dot" style={{ background: SEAT_COLORS[p.seat - 1] }} />{p.name}{i === 0 ? ' 🏆' : ''}</td>
                  <td>{p.delegates.toLocaleString()}</td>
                  <td>{p.statesWon}</td>
                  <td>{p.districtsWon}</td>
                  <td className="muted small">{pct(p.org, p.sup)}% / {pct(p.camp, p.sup)}% / {pct(p.ads, p.sup)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  )
}
