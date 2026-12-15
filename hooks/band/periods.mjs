// Embedded in the standalone board. Only use arguments and built-ins here.
export function periodRange(period, now, earliest) {
  var DAY = 86400000
  function two(n) { return (n < 10 ? '0' : '') + n }
  function key(d) { return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) }
  function noon(ms) { var d = new Date(ms); d.setHours(12, 0, 0, 0); return d }
  function shift(d, n) { var x = new Date(d.getTime()); x.setDate(x.getDate() + n); return x }
  function month(d, n) { return new Date(d.getFullYear(), d.getMonth() + n, 1, 12) }
  function between(start, end) {
    var out = []
    for (var d = new Date(start.getTime()); d < end; d = shift(d, 1)) out.push(key(d))
    return out
  }
  // The n days ending at end, earliest first.
  function last(end, n) { return between(shift(end, 1 - n), shift(end, 1)) }

  var today = noon(now), p = String(period)
  if (p === '0') {
    var from = earliest ? Date.parse(earliest.slice(0, 10)) : NaN
    var n = Number.isFinite(from) ? Math.max(7, Math.round((Date.parse(key(today)) - from) / DAY) + 1) : 30
    return { keys: last(today, n), prev: [], label: 'all time', prevLabel: '', all: true }
  }
  if (p === 'mtd') {
    var first = month(today, 0), count = Math.round((today - first) / DAY) + 1
    var before = month(today, -1)
    var prev = between(before, month(today, 0)).slice(0, count)
    return { keys: between(first, shift(today, 1)), prev: prev, label: 'month to date', prevLabel: 'vs same days last month', all: false }
  }
  if (p === 'last') {
    var start = month(today, -1)
    return { keys: between(start, month(today, 0)), prev: between(month(today, -2), start), label: 'last month', prevLabel: 'vs previous month', all: false }
  }
  var size = Math.max(1, +p || 7)
  return { keys: last(today, size), prev: last(shift(today, -size), size), label: 'last ' + size + ' days', prevLabel: 'vs previous ' + size + ' days', all: false }
}
