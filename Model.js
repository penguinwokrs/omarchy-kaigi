// Pure selection, formatting and scheduling logic for Kaigi.
//
// Ported from MeetingBar (https://github.com/leits/MeetingBar, Apache-2.0):
//   Calendar/EventSelection.swift            -> nextEvent()
//   UI/StatusBar/StatusBarPresentation.swift -> titleMode(), timeLeftParts(), shortenTitle()
//   Notifications/NotificationPlanner.swift  -> dueActions()
//
// Qt-free so it runs under node (tests/model.test.js). Events are the objects
// bin/kaigi-events prints; times are epoch milliseconds.

var MINUTE = 60 * 1000

// MeetingBar's defaults, with config.json keys named after its Defaults keys.
var DEFAULT_CONFIG = {
  showEventsForPeriod: "today",               // today | today_tomorrow
  ongoingEventVisibility: "showTenMinBeforeNext", // hideImmediateAfter | showTenMinAfter | showTenMinBeforeNext
  personalEventsAppereance: "show_active",    // show_active | show_inactive | hide
  allDayEvents: "show",                       // show | show_with_meeting_link_only | hide
  nonAllDayEvents: "show",                    // show | show_inactive_without_meeting_link | hide_without_meeting_link
  showPendingEvents: "show",                  // show | show_inactive | hide
  showTentativeEvents: "show",                // show | show_inactive | hide
  declinedEventsAppereance: "strikethrough",  // strikethrough | hide
  pastEventsAppereance: "show_inactive",      // show_inactive | hide
  joinEventNotification: true,
  joinEventNotificationTime: 0,               // seconds before start
  endOfEventNotification: true,
  endOfEventNotificationTime: 0,              // seconds before end
  automaticEventJoin: false,
  automaticEventJoinTime: 0,                  // seconds before start
  actionGraceSeconds: 300,                    // still fire this late (suspend, shell restart)
  openMeetingsIn: "browser",                  // browser (MeetingBar's default) | webapp
  providerOpeningModes: {},                   // { zoom: "zoomApp", teams: "teamsApp", ... }
  refreshMinutes: 5,
  dismissedEvents: [],
  eventHooks: false,                          // run omarchy-hook kaigi-event-start / kaigi-event-end
  createMeetingService: "meet",               // meet | zoom | teams | jitsi
  bookmarks: []                               // ["Name https://…", …]
}

function withDefaults(config) {
  var out = {}
  var key
  for (key in DEFAULT_CONFIG) out[key] = DEFAULT_CONFIG[key]
  if (config && typeof config === "object")
    for (key in config) if (config[key] !== undefined && config[key] !== null) out[key] = config[key]
  return out
}

function startOfDay(ms) {
  var d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function addDays(dayStartMs, days) {
  var d = new Date(dayStartMs)
  d.setDate(d.getDate() + days)
  return d.getTime()
}

function hasLink(event) {
  return !!(event && event.link && event.link.url)
}

function isDismissed(event, config) {
  var list = config.dismissedEvents || []
  for (var i = 0; i < list.length; i++) if (list[i] === event.id) return true
  return false
}

// EventSelection.nextEvent. Picks the event the bar title talks about.
function nextEvent(events, config, now, linkRequired) {
  config = withDefaults(config)
  var startPeriod = now + MINUTE
  var today = startOfDay(now)
  var endPeriod = addDays(today, config.showEventsForPeriod === "today_tomorrow" ? 2 : 1)
  var requiresLink = config.nonAllDayEvents === "hide_without_meeting_link"
  var visibility = config.ongoingEventVisibility

  var future = []
  for (var i = 0; i < (events || []).length; i++) {
    var e = events[i]
    if (e.end > startPeriod && e.start < endPeriod) future.push({ e: e, i: i })
  }
  future.sort(function(a, b) { return a.e.start === b.e.start ? a.i - b.i : a.e.start - b.e.start })

  var result = null
  for (var j = 0; j < future.length; j++) {
    var ev = future[j].e
    if (config.personalEventsAppereance === "hide" && !ev.hasAttendees) continue
    if (isDismissed(ev, config)) continue
    if (ev.allDay) continue
    if (!hasLink(ev) && (linkRequired || requiresLink)) continue
    if (ev.participation === "declined") continue
    if (ev.participation === "pending" && config.showPendingEvents === "hide") continue
    if (ev.participation === "tentative" && config.showTentativeEvents === "hide") continue
    if (ev.status === "cancelled") continue
    if (ev.start < now && visibility === "hideImmediateAfter") continue
    if (now >= ev.start + 10 * MINUTE && visibility === "showTenMinAfter") continue

    if (!result) { result = ev; continue }
    // An ongoing meeting hands over to the next one only when that one
    // begins within ten minutes; a future pick is never replaced.
    if (visibility === "showTenMinBeforeNext" && result.start <= now && ev.start < now + 10 * MINUTE) result = ev
    else break
  }
  return result
}

// StatusBarPresentationPolicy.mode
function titleMode(event, display, now) {
  if (!event) return "noUpcoming"
  if (!display || !display.showEventMaxTimeUntilEventEnabled) return "nextEvent"
  var threshold = Number(display.showEventMaxTimeUntilEventThreshold || 60) * MINUTE
  return event.start - now < threshold ? "nextEvent" : "afterThreshold"
}

function isOngoing(event, now) {
  return event.start <= now && event.end > now
}

// DateComponentsFormatter(.abbreviated, [.day, .hour, .minute]) between
// now - 60 s and the target, as StatusBarTitlePolicy.text does.
function timeLeftParts(event, now) {
  var target = isOngoing(event, now) ? event.end : event.start
  var minutes = Math.max(0, Math.floor((target - (now - MINUTE)) / MINUTE))
  return {
    ongoing: isOngoing(event, now),
    days: Math.floor(minutes / 1440),
    hours: Math.floor((minutes % 1440) / 60),
    minutes: minutes % 60
  }
}

// units: { day: "%1d", hour: "%1h", minute: "%1m", separator: " " }
function formatDuration(parts, units) {
  var out = []
  function put(n, fmt) { out.push(String(fmt).replace("%1", String(n))) }
  if (parts.days) put(parts.days, units.day)
  if (parts.hours) put(parts.hours, units.hour)
  if (parts.minutes || out.length === 0) put(parts.minutes, units.minute)
  return out.join(units.separator === undefined ? " " : units.separator)
}

function shortenTitle(rawTitle, limit, noTitle) {
  var title = String(rawTitle || noTitle || "").replace(/\s+/g, " ").trim()
  if (!title) title = String(noTitle || "")
  if (limit <= 0) return "..."
  var chars = Array.from(title)
  if (chars.length > limit) title = chars.slice(0, limit).join("").trim() + "..."
  return title
}

// --- menu ------------------------------------------------------------------

// How MeetingBar's menu shows one event, or null when it is hidden.
function menuAppearance(event, config, now) {
  config = withDefaults(config)
  if (isDismissed(event, config) || event.status === "cancelled") return null
  var past = event.end <= now
  var personal = !event.hasAttendees
  var inactive = false
  if (event.allDay) {
    if (config.allDayEvents === "hide") return null
    if (config.allDayEvents === "show_with_meeting_link_only" && !hasLink(event)) return null
  } else if (!hasLink(event)) {
    if (config.nonAllDayEvents === "hide_without_meeting_link") return null
    if (config.nonAllDayEvents === "show_inactive_without_meeting_link") inactive = true
  }
  if (personal) {
    if (config.personalEventsAppereance === "hide") return null
    if (config.personalEventsAppereance === "show_inactive") inactive = true
  }
  if (event.participation === "declined" && config.declinedEventsAppereance === "hide") return null
  if (event.participation === "pending") {
    if (config.showPendingEvents === "hide") return null
    if (config.showPendingEvents === "show_inactive") inactive = true
  }
  if (event.participation === "tentative") {
    if (config.showTentativeEvents === "hide") return null
    if (config.showTentativeEvents === "show_inactive") inactive = true
  }
  if (past) {
    if (config.pastEventsAppereance === "hide") return null
    inactive = true
  }
  return {
    inactive: inactive,
    past: past,
    ongoing: isOngoing(event, now),
    declined: event.participation === "declined",
    pending: event.participation === "pending",
    joinable: hasLink(event)
  }
}

// [{ key: "today"|"tomorrow", dayStart, rows: [{ event, look }] }]
function menuSections(events, config, now) {
  config = withDefaults(config)
  var today = startOfDay(now)
  var days = config.showEventsForPeriod === "today_tomorrow" ? 2 : 1
  var sections = []
  for (var d = 0; d < days; d++) {
    var from = addDays(today, d)
    var to = addDays(today, d + 1)
    var rows = []
    for (var i = 0; i < (events || []).length; i++) {
      var e = events[i]
      // All-day events belong to the days they cover; timed ones to the day
      // they start (or today, when they started earlier and still run).
      var belongs = e.allDay ? (e.start < to && e.end > from)
        : (e.start >= from && e.start < to) || (d === 0 && e.start < from && e.end > now)
      if (!belongs) continue
      var look = menuAppearance(e, config, now)
      if (look) rows.push({ event: e, look: look })
    }
    rows.sort(function(a, b) {
      if (a.event.allDay !== b.event.allDay) return a.event.allDay ? -1 : 1
      return a.event.start - b.event.start
    })
    sections.push({ key: d === 0 ? "today" : "tomorrow", dayStart: from, rows: rows })
  }
  return sections
}

// --- actions ---------------------------------------------------------------

// EventFiltering.filter: the list MeetingBar keeps after its display filters
// (title regexes are applied by bin/kaigi-events). Notifications and auto-join
// are planned from this list only, so "hide" settings also stop them, while
// show_inactive / show_underlined do not.
function passesEventFilter(event, config) {
  config = withDefaults(config)
  if (event.allDay) {
    if (config.allDayEvents === "hide") return false
    if (config.allDayEvents === "show_with_meeting_link_only" && !hasLink(event)) return false
  } else if (config.nonAllDayEvents === "hide_without_meeting_link" && !hasLink(event)) {
    return false
  }
  if (event.participation === "pending" && config.showPendingEvents === "hide") return false
  if (event.participation === "tentative" && config.showTentativeEvents === "hide") return false
  if (event.participation === "declined" && config.declinedEventsAppereance === "hide") return false
  return true
}

// Rows for the "auto-join unanswered invitations" switches: one per Google
// calendar shown (accounts from kaigi-events) and one per iCal feed.
// calendarId is "" for a feed. Unset means on.
function pendingAutoJoinRows(accounts, feeds) {
  var rows = []
  accounts = accounts || []
  for (var a = 0; a < accounts.length; a++) {
    var acct = accounts[a] || {}
    // calendarIdsChosen: an empty choice made in Settings means none, not
    // Google's default selection.
    var chosen = acct.calendarIdsChosen === true || (acct.calendarIds && acct.calendarIds.length)
      ? (acct.calendarIds || []) : (acct.activeIds || [])
    var map = acct.pendingAutoJoin && typeof acct.pendingAutoJoin === "object" ? acct.pendingAutoJoin : {}
    var cals = acct.calendars || []
    for (var c = 0; c < cals.length; c++) {
      var cal = cals[c] || {}
      var id = String(cal.id || "")
      if (!id || (chosen.indexOf(id) === -1 && !(cal.primary && chosen.indexOf("primary") !== -1))) continue
      rows.push({
        key: String(acct.account || "") + ":" + id,
        index: acct.configIndex,
        calendarId: id,
        name: String(cal.summary || id),
        owner: accounts.length > 1 ? String(acct.email || acct.account || "") : "",
        on: map[id] !== false
      })
    }
  }
  feeds = feeds || []
  for (var f = 0; f < feeds.length; f++) {
    var feed = feeds[f] || {}
    rows.push({ key: "feed:" + feed.configIndex, index: feed.configIndex, calendarId: "",
                name: String(feed.name || ""), owner: "", on: feed.pendingAutoJoin !== false })
  }
  return rows
}

// ---- snooze -----------------------------------------------------------------
//
// "Remind me again" on a start notification stores snooze:<event id> = due
// time in fired.json (pruneFired keeps future times), so it survives a shell
// restart. dueSnoozes returns the ones due now; a snooze whose meeting has
// ended, or that is no longer listed, is dropped.

var SNOOZE_PREFIX = "snooze:"

function snoozeKey(eventId) { return SNOOZE_PREFIX + String(eventId) }

function dueSnoozes(events, fired, now) {
  var due = [], stale = []
  for (var key in fired || {}) {
    if (key.indexOf(SNOOZE_PREFIX) !== 0) continue
    var id = key.slice(SNOOZE_PREFIX.length)
    var event = null
    for (var i = 0; i < (events || []).length; i++) if (events[i].id === id) { event = events[i]; break }
    if (!event || now >= event.end) { stale.push(key); continue }
    if (now >= Number(fired[key])) due.push({ key: key, event: event })
  }
  return { due: due, stale: stale }
}

// ---- dismiss ----------------------------------------------------------------
//
// dismissedEvents holds event ids hidden from the menu, notifications and
// auto-join. Ids of events no longer listed are dropped as new ones are added.
function withDismissed(list, eventId, events) {
  var listed = {}
  for (var i = 0; i < (events || []).length; i++) listed[events[i].id] = true
  var out = (list || []).filter(function(id) { return listed[id] && id !== eventId })
  out.push(String(eventId))
  return out.slice(-200)
}

// ---- event details ------------------------------------------------------------
//
// One line for the popup: "Attendees (12): Ana, Ben, … +4". label carries %1
// for the count, more carries %1 for the names left out. The organizer comes
// first; your own entry is left out.
function attendeeSummary(event, label, more, max) {
  var list = (event && event.attendees) || []
  var count = Math.max(Number(event && event.attendeeCount) || 0, list.length)
  if (count === 0) return ""
  var people = list.filter(function(a) { return a && !a.self })
  people.sort(function(a, b) { return (b.organizer ? 1 : 0) - (a.organizer ? 1 : 0) })
  var shown = people.slice(0, max).map(function(a) { return String(a.name) })
  var rest = count - shown.length - (list.some(function(a) { return a && a.self }) ? 1 : 0)
  var text = String(label).replace("%1", String(count)) + " " + shown.join(", ")
  if (rest > 0) text += (shown.length ? ", " : "") + String(more).replace("%1", String(rest))
  return text
}

// A meeting's names fold behind its count by reply when there are more of
// them than the line shows (folds below; the popup also folds a line that
// wraps past three rows). Counts are over everyone invited: the feed counts
// replies past the 50 names it keeps.
var RESPONSES = ["accepted", "tentative", "pending", "declined"]

function attendeeTotal(event) {
  var list = (event && event.attendees) || []
  return Math.max(Number(event && event.attendeeCount) || 0, list.length)
}

function responseOf(a) {
  return RESPONSES.indexOf(a && a.response) >= 0 ? a.response : "pending"
}

function attendeeResponses(event) {
  var out = { accepted: 0, tentative: 0, pending: 0, declined: 0 }
  var given = event && event.attendeeResponses
  var i
  if (given && typeof given === "object") {
    for (i = 0; i < RESPONSES.length; i++) out[RESPONSES[i]] = Math.max(0, Math.floor(Number(given[RESPONSES[i]]) || 0))
    return out
  }
  var list = (event && event.attendees) || []
  for (i = 0; i < list.length; i++) if (list[i]) out[responseOf(list[i])]++
  return out
}

// Whether attendeeSummary(event, …, max) leaves names out.
function attendeesFold(event, max) {
  var list = (event && event.attendees) || []
  var self = list.some(function(a) { return a && a.self })
  return attendeeTotal(event) - (self ? 1 : 0) > max
}

// "Attendees (52): 30 accepted, 20 not answered, 2 declined". labels: title
// (%1 the count), accepted, tentative, pending, declined (%1 each) and
// separator.
function attendeeCountLine(event, labels) {
  var count = attendeeTotal(event)
  if (count === 0) return ""
  var r = attendeeResponses(event), parts = []
  for (var i = 0; i < RESPONSES.length; i++)
    if (r[RESPONSES[i]] > 0) parts.push(String(labels[RESPONSES[i]]).replace("%1", String(r[RESPONSES[i]])))
  return String(labels.title).replace("%1", String(count)) + (parts.length ? " " + parts.join(labels.separator) : "")
}

// The names by reply for the opened list: the organizer, then you, then the
// rest in feed order; more is everyone with that reply the feed left unnamed.
function attendeeGroups(event) {
  var r = attendeeResponses(event)
  var list = ((event && event.attendees) || []).filter(function(a) { return a && a.name })
  var groups = []
  for (var g = 0; g < RESPONSES.length; g++) {
    var key = RESPONSES[g]
    var people = list.filter(function(a) { return responseOf(a) === key })
      .map(function(a, i) { return { a: a, rank: (a.organizer ? 0 : a.self ? 1 : 2) * 100000 + i } })
      .sort(function(x, y) { return x.rank - y.rank })
      .map(function(x) { return x.a })
    var count = Math.max(r[key], people.length)
    if (count === 0) continue
    groups.push({ response: key, count: count, people: people, more: count - people.length })
  }
  return groups
}

// One line per reply: "Accepted (30): Ana (organizer), You, Ben, +27 more".
// labels: accepted, tentative, pending, declined (%1 the count), more (%1),
// you, organizer (%1 the name).
function attendeeGroupsText(event, labels) {
  return attendeeGroups(event).map(function(group) {
    var names = group.people.map(function(a) {
      var name = a.self ? String(labels.you) : String(a.name)
      return a.organizer ? String(labels.organizer).replace("%1", name) : name
    })
    if (group.more > 0) names.push(String(labels.more).replace("%1", String(group.more)))
    return String(labels[group.response]).replace("%1", String(group.count)) + " " + names.join(", ")
  }).join("\n")
}

// ---- new meetings and bookmarks ---------------------------------------------

var CREATE_MEETING = [
  { service: "meet", name: "Google Meet", url: "https://meet.new" },
  { service: "zoom", name: "Zoom", url: "https://zoom.us/start/videomeeting" },
  { service: "teams", name: "Microsoft Teams", url: "https://teams.microsoft.com/l/meeting/new" },
  { service: "jitsi", name: "Jitsi Meet", url: "https://meet.jit.si/" }
]

function createMeetingEntry(service) {
  for (var i = 0; i < CREATE_MEETING.length; i++) if (CREATE_MEETING[i].service === service) return CREATE_MEETING[i]
  return CREATE_MEETING[0]
}

// random: a function returning [0, 1), for Jitsi's room name.
// email: for Meet, the Google account to create it as (authuser, the way
// joining adds it). meet.new always redirects to authuser=0, and with a
// query it redirects to www.google.com, so this uses meet.google.com/new,
// MeetingBar's URL.
function createMeetingUrl(service, random, email) {
  var entry = createMeetingEntry(service)
  if (entry.service === "meet" && email) return "https://meet.google.com/new?authuser=" + encodeURIComponent(email)
  if (entry.service !== "jitsi") return entry.url
  var letters = "abcdefghijkmnpqrstuvwxyz23456789", room = "Kaigi-"
  for (var j = 0; j < 12; j++) room += letters.charAt(Math.floor((random || Math.random)() * letters.length))
  return entry.url + room
}

// The signed-in Google accounts a new Meet meeting can be created as, from
// kaigi-events' accounts list (one entry per Google calendar; several can
// share an account): [{ email, profile }], one per address, in config order.
// profile is the Chrome profile kaigi-events found for the account
// (resolvedProfile), else the calendar's or the global one. It only applies
// when meetings open as web apps.
function createMeetingAccounts(accounts, config) {
  var out = [], seen = {}
  var fallback = String((config && config.chromeProfile) || "")
  for (var i = 0; i < (accounts || []).length && out.length < 10; i++) {
    var a = accounts[i]
    var email = a && typeof a.email === "string" ? a.email.trim() : ""
    if (!email || seen[email.toLowerCase()]) continue
    seen[email.toLowerCase()] = true
    var profile = typeof a.resolvedProfile === "string" ? a.resolvedProfile : String(a.chromeProfile || "") || fallback
    out.push({ email: email, profile: profile })
  }
  return out
}

// Bookmarks are lines "Name https://…" (the URL is the last word) or a bare
// URL; entries whose URL the launcher would refuse are skipped.
function parseBookmarks(list) {
  var out = []
  for (var i = 0; i < (list || []).length && out.length < 20; i++) {
    var line = typeof list[i] === "string" ? list[i].trim() : ""
    var m = /^(.*?)\s*(\S+)$/.exec(line)
    if (!m || !launchableUrl(m[2])) continue
    out.push({ name: m[1] || m[2].replace(/^[a-z.-]+:\/\//, "").slice(0, 60), url: m[2] })
  }
  return out
}

function actionIdentity(event, kind, offsetSeconds) {
  var anchor = kind === "eventEnd" ? event.end : event.start
  return event.id + "|" + Math.floor(anchor / 1000) + "|" + kind + "|" + offsetSeconds
}

// One meeting on several calendars (invited on two accounts, or copied to a
// shared calendar) comes as one event per calendar, each with its own id and
// its own authuser on the link. Copies are the same meeting when they start
// together and their links match without authuser.
function sameMeetingKey(event) {
  if (!hasLink(event)) return ""
  var url = String(event.link.url).replace(/([?&])authuser=[^&#]*&?/g, "$1").replace(/[?&]+(#|$)/, "$1")
  return event.start + "|" + url.toLowerCase()
}

var COPY_RANK = { accepted: 0, tentative: 1, pending: 2 }

// Auto-join and the start and end notifications act on one copy of each
// meeting: the one you answered most surely (accepted, maybe, not answered,
// then unknown), an invitation before an event without guests, then the first
// in calendar order. A decline on any copy stops them unless another copy says
// yes or maybe. forJoin leaves out copies whose calendar does not auto-join
// unanswered invitations. Returns
// { key: { pick: event id or "", copies: [every copy] } }.
function meetingCopies(events, config, forJoin) {
  var groups = {}
  for (var i = 0; i < (events || []).length; i++) {
    var e = events[i]
    var key = sameMeetingKey(e)
    if (!key || e.status === "cancelled" || e.allDay || isDismissed(e, config)) continue
    var g = groups[key] || (groups[key] = { pick: "", rank: 99, declined: false, copies: [] })
    g.copies.push(e)
    if (e.participation === "declined") { g.declined = true; continue }
    if (!passesEventFilter(e, config) || (forJoin && e.participation === "pending" && e.autoJoinPending === false)) continue
    var rank = (e.participation in COPY_RANK ? COPY_RANK[e.participation] : 3) * 2 + (e.hasAttendees === false ? 1 : 0)
    if (rank < g.rank) { g.rank = rank; g.pick = e.id }
  }
  for (var k in groups) if (groups[k].declined && groups[k].rank >= COPY_RANK.pending * 2) groups[k].pick = ""
  return groups
}

// NotificationPlanner, evaluated on a tick instead of scheduled ahead: an
// action is due from its fire time until the grace window runs out, once.
// Returns [{ kind, event, identity }] sorted by fire time.
function dueActions(events, config, now, fired) {
  config = withDefaults(config)
  var grace = Math.max(0, Number(config.actionGraceSeconds) || 0) * 1000
  var out = []
  var plans = [
    { kind: "eventStart", enabled: !!config.joinEventNotification, offset: Number(config.joinEventNotificationTime) || 0, anchor: "start", oneCopy: "notify" },
    { kind: "eventEnd", enabled: !!config.endOfEventNotification, offset: Number(config.endOfEventNotificationTime) || 0, anchor: "end", oneCopy: "notify" },
    { kind: "autoJoin", enabled: !!config.automaticEventJoin, offset: Number(config.automaticEventJoinTime) || 0, anchor: "start", needsLink: true, oneCopy: "join" },
    { kind: "hookStart", enabled: config.eventHooks === true, offset: 0, anchor: "start" },
    { kind: "hookEnd", enabled: config.eventHooks === true, offset: 0, anchor: "end" }
  ]
  var copies = {
    join: config.automaticEventJoin ? meetingCopies(events, config, true) : {},
    notify: config.joinEventNotification || config.endOfEventNotification ? meetingCopies(events, config, false) : {}
  }
  for (var i = 0; i < (events || []).length; i++) {
    var e = events[i]
    if (!passesEventFilter(e, config)) continue
    // NotificationPlanner.shouldConsider
    if (isDismissed(e, config) || e.status === "cancelled" || e.participation === "declined" || e.allDay) continue
    for (var p = 0; p < plans.length; p++) {
      var plan = plans[p]
      if (!plan.enabled) continue
      if (plan.needsLink && !hasLink(e)) continue
      // A calendar can opt out of auto-joining invitations not answered yet
      // (kaigi-events sets autoJoinPending from its pendingAutoJoin setting).
      if (plan.kind === "autoJoin" && e.participation === "pending" && e.autoJoinPending === false) continue
      var anchor = plan.anchor === "end" ? e.end : e.start
      var fireAt = anchor - plan.offset * 1000
      // Of a meeting on several calendars only the chosen copy acts, and none
      // once any copy has (the choice can change when a fetch brings new
      // answers). An event without a link is a meeting of its own.
      var key = plan.oneCopy ? sameMeetingKey(e) : ""
      if (key) {
        var group = copies[plan.oneCopy][key]
        if (!group || group.pick !== e.id) continue
        var done = false
        for (var c = 0; c < group.copies.length; c++)
          if (fired && fired[actionIdentity(group.copies[c], plan.kind, plan.offset)]) done = true
        if (done) continue
      }
      // Past the anchor (start or end) a start-type action is stale.
      var lastUseful = Math.min(fireAt + grace, plan.anchor === "end" ? e.end + grace : e.end)
      if (now < fireAt || now > lastUseful) continue
      var identity = actionIdentity(e, plan.kind, plan.offset)
      if (fired && fired[identity]) continue
      out.push({ kind: plan.kind, event: e, identity: identity, fireAt: fireAt })
    }
  }
  out.sort(function(a, b) { return a.fireAt - b.fireAt })
  return out
}

// Auto-join trusts your answer as of the last fetch, which can be
// refreshMinutes old, so a meeting declined just before it starts would still
// open. Each auto-join therefore waits for a forced fetch begun no earlier than
// AUTO_JOIN_RECHECK before its fire time (checkedAt: when the last forced fetch
// that came back began), and asks for it that far ahead so it rarely waits.
// Returns { hold: { identity: true }, fetch: bool }: the due auto-joins to
// leave unclaimed for now, and whether a forced fetch is wanted.
var AUTO_JOIN_RECHECK = 20 * 1000

function autoJoinRecheck(events, config, now, fired, checkedAt) {
  var hold = {}
  var fetch = false
  var lists = [dueActions(events, config, now, fired), dueActions(events, config, now + AUTO_JOIN_RECHECK, fired)]
  for (var l = 0; l < lists.length; l++) {
    for (var i = 0; i < lists[l].length; i++) {
      var a = lists[l][i]
      if (a.kind !== "autoJoin" || (Number(checkedAt) || 0) >= a.fireAt - AUTO_JOIN_RECHECK) continue
      fetch = true
      if (l === 0) hold[a.identity] = true
    }
  }
  return { hold: hold, fetch: fetch }
}

// Fired-identity bookkeeping kept on disk; drop entries older than two days.
function pruneFired(fired, now) {
  var out = {}
  for (var key in fired || {}) if (now - Number(fired[key]) < 2 * 24 * 60 * MINUTE) out[key] = fired[key]
  return out
}

// Schemes the launcher may hand to a browser or xdg-open.
function launchableUrl(url) {
  return /^(https?|zoommtg|discord|msteams|jitsi-meet|slack|riversidefm|riverside\.fm|tuple|workchat):\/\/[^\s"'<>]+$/.test(String(url || ""))
}

// --- opening a meeting -------------------------------------------------------
//
// Ported from MeetingBar's MeetingOpener.swift / MeetingProvider.swift: each
// service may open in its native app (MeetingOpeningMode) instead of the
// browser. config.providerOpeningModes maps a service id to "default"
// (follow openMeetingsIn), "browser", "webapp", or one of the app modes below.

var OPENING_MODES = {
  zoom: ["zoomApp", "zoomWebApp"],
  zoomgov: ["zoomApp", "zoomWebApp"],
  teams: ["teamsApp"],
  jitsi: ["jitsiApp"],
  slack: ["slackApp"],
  riverside: ["riversideApp"],
  tuple: ["tupleApp"],
  facebook_workspace: ["workplaceApp"]
}

var APP_NAMES = {
  zoomApp: "Zoom", teamsApp: "Microsoft Teams", jitsiApp: "Jitsi", slackApp: "Slack",
  riversideApp: "Riverside", tupleApp: "Tuple", workplaceApp: "Workplace"
}

// The scheme each app mode hands to xdg-open (bin/kaigi-events reports which
// ones have a handler installed).
var APP_SCHEMES = {
  zoomApp: ["zoommtg"], teamsApp: ["msteams"], jitsiApp: ["jitsi-meet"], slackApp: ["slack"],
  riversideApp: ["riversidefm", "riverside.fm"], tupleApp: ["tuple"], workplaceApp: ["workchat"]
}

function setScheme(url, scheme) {
  return String(url).replace(/^[A-Za-z][A-Za-z0-9+.-]*:/, scheme + ":")
}

function isZoomHost(host) {
  return /(^|\.)zoom(-x)?\.(us|com|com\.cn|de)$/.test(host) || /(^|\.)zoomgov\.com$/.test(host)
}

// zoomWebOpenDestination: https://host/j/123?pwd=x -> zoommtg://host/join?confno=123&pwd=x.
// Personal rooms (/my/) never go through the app.
function zoomAppUrl(url) {
  if (/^https?:\/\/[^\/]+\/my\//.test(url) || url.indexOf("/j/") === -1) return ""
  return setScheme(url.replace(/\?/g, "&").replace("/j/", "/join?confno="), "zoommtg")
}

// ZoomNativeOpenStrategy's fallback, the reverse of zoomAppUrl.
function zoomHttpsUrl(url) {
  return setScheme(String(url).replace("&", "?").replace("/join?confno=", "/j/"), "https")
}

// ZoomWebAppURLPolicy: https://host/j/123456?pwd=x -> https://app.zoom.us/wc/123456/start?pwd=x.
function zoomWebAppUrl(url) {
  var m = /^https?:\/\/([^\/?#]+)\/j\/(\d{6,})\/?(\?[^#]*)?(#.*)?$/.exec(url)
  if (!m || !isZoomHost(m[1].toLowerCase())) return ""
  return "https://app.zoom.us/wc/" + m[2] + "/start" + (m[3] || "")
}

// SlackHuddleOpenStrategy: https://app.slack.com/huddle/T123/C456 -> slack://join-huddle?team=T123&id=C456.
function slackAppUrl(url) {
  var m = /^https?:\/\/[^\/?#]+\/huddle\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)/.exec(url)
  return m ? "slack://join-huddle?team=" + m[1] + "&id=" + m[2] : ""
}

// TupleNativeURLPolicy: https://tuple.app/c/abc?x -> tuple://c/abc?x.
function tupleAppUrl(url) {
  var m = /^https:\/\/tuple\.app\/c\/([^?#]+)(.*)$/i.exec(url)
  return m ? "tuple://c/" + m[1] + m[2] : ""
}

// WorkplaceNativeURLPolicy: workchat://room/?joinurl=<the https URL, encoded>.
function workplaceAppUrl(url) {
  var m = /^https?:\/\/([^\/?#]+)\/groupcall\/[^\/?#]+/.exec(url)
  if (!m) return ""
  var host = m[1].toLowerCase()
  if (host !== "workplace.com" && !/\.workplace\.com$/.test(host)) return ""
  var encoded = encodeURIComponent(url).replace(/[!'()*]/g, function(c) {
    return "%" + c.charCodeAt(0).toString(16).toUpperCase()
  })
  return "workchat://room/?joinurl=" + encoded
}

function appUrlsFor(mode, url) {
  switch (mode) {
  case "zoomApp": var z = zoomAppUrl(url); return z ? [z] : []
  case "teamsApp": return [setScheme(url, "msteams")]
  case "jitsiApp": return [setScheme(url, "jitsi-meet")]
  case "slackApp": var s = slackAppUrl(url); return s ? [s] : []
  case "riversideApp": return [setScheme(url, "riversidefm"), setScheme(url, "riverside.fm")]
  case "tupleApp": var t = tupleAppUrl(url); return t ? [t] : []
  case "workplaceApp": var w = workplaceAppUrl(url); return w ? [w] : []
  }
  return []
}

function providerMode(config, service) {
  var modes = config.providerOpeningModes
  var mode = modes && typeof modes === "object" ? modes[service] : undefined
  return typeof mode === "string" && mode ? mode : "default"
}

// A service set to a browser of its own: "browser:<desktop file ID>" (the IDs
// bin/kaigi-events lists as browsers). The ID ends up in argv, so it is held
// to the characters desktop IDs use and may not start with "-".
var BROWSER_MODE = /^browser:([A-Za-z0-9][A-Za-z0-9._-]{0,100}\.desktop)$/

function browserModeId(mode) {
  var m = BROWSER_MODE.exec(String(mode || ""))
  return m ? m[1] : ""
}

// How to open an event's link. handlers maps a URL scheme to whether an app
// is registered for it (missing = unknown, assume yes). browsers is the list
// of installed browsers ({ id, ... }), or null when not known yet (the chosen
// one is then taken to be there, as handlers are). Returns
// { url, via: "browser" | "webapp" | "app", unavailable } where unavailable
// names the app when its link fell back to the browser, or null. With a
// browser chosen for the service it adds { browser, missingBrowser }: browser
// is the ID to open browser links in, and missingBrowser the chosen ID when
// that browser is not installed (the default browser opens it instead).
function openPlan(link, config, handlers, browsers) {
  config = withDefaults(config)
  if (!link || !launchableUrl(link.url)) return null
  var url = String(link.url)
  var service = String(link.service || "")
  var mode = providerMode(config, service)
  var chosen = browserModeId(mode)
  if (chosen) {
    var installed = !Array.isArray(browsers) || browsers.some(function(b) { return b && b.id === chosen })
    var plan = openPlanVia(url, service, mode, "browser", handlers)
    if (plan.via === "browser") {
      plan.browser = installed ? chosen : ""
      plan.missingBrowser = installed ? "" : chosen
    }
    return plan
  }
  var via = mode === "browser" ? "browser"
    : mode === "webapp" ? "webapp"
    : config.openMeetingsIn === "webapp" ? "webapp" : "browser"
  return openPlanVia(url, service, mode, via, handlers)
}

function openPlanVia(url, service, mode, via, handlers) {

  function hasHandler(scheme) { return !handlers || handlers[scheme] !== false }
  function viaApp(candidates, name, fallback) {
    for (var i = 0; i < candidates.length; i++) {
      var scheme = candidates[i].split(":")[0]
      if (launchableUrl(candidates[i]) && hasHandler(scheme)) return { url: candidates[i], via: "app", unavailable: "" }
    }
    return { url: fallback, via: via, unavailable: name }
  }

  // zoommtg:// links in the event itself (MeetingBar's zoom_native).
  if (/^zoommtg:/.test(url)) return viaApp([url], "Zoom", zoomHttpsUrl(url))
  // Other custom schemes (discord://) only an app can open.
  if (!/^https?:/.test(url)) return { url: url, via: "app", unavailable: "" }

  var allowed = OPENING_MODES[service] || []
  if (allowed.indexOf(mode) === -1) return { url: url, via: via, unavailable: "" }
  if (mode === "zoomWebApp") return { url: zoomWebAppUrl(url) || url, via: via, unavailable: "" }
  var candidates = appUrlsFor(mode, url)
  if (candidates.length === 0) return { url: url, via: via, unavailable: "" }
  return viaApp(candidates, APP_NAMES[mode], url)
}

// argv to open url in an installed browser ({ exec, urlAt, profiles } from
// bin/kaigi-events), with the Chrome profile when that browser keeps it.
function browserArgv(browser, url, profile) {
  if (!browser || !Array.isArray(browser.exec) || !launchableUrl(url)) return null
  var at = Number(browser.urlAt)
  if (browser.exec.length < 2 || browser.exec.length > 20 || !(at >= 1 && at < browser.exec.length) || Math.floor(at) !== at) return null
  var argv = browser.exec.map(function(a) { return String(a) })
  argv[at] = String(url)
  if (browser.profiles === true && /^[A-Za-z0-9 _.-]{1,40}$/.test(String(profile || "")))
    argv.splice(at, 0, "--profile-directory=" + profile)
  return argv
}

// For the settings window: [{ service, name, modes: [mode...] }].
var OPENING_SERVICES = [
  { service: "meet", name: "Google Meet" },
  { service: "zoom", name: "Zoom" },
  { service: "zoomgov", name: "ZoomGov" },
  { service: "teams", name: "Microsoft Teams" },
  { service: "jitsi", name: "Jitsi" },
  { service: "slack", name: "Slack" },
  { service: "riverside", name: "Riverside" },
  { service: "tuple", name: "Tuple" },
  { service: "facebook_workspace", name: "Facebook Workspace" }
]

// Notification text goes through an Omarchy component whose text format the
// plugin does not control; keep markup-shaped input literal.
function plainNotificationText(text) {
  return String(text || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

// An event's notes as StyledText for the details: the text escaped, line
// breaks kept, and each http(s) address a link (the popup opens it with
// openUrl). Addresses are ASCII, so text written right after one is not taken
// into it; trailing punctuation and an unmatched ")" stay outside.
// A function so each call gets a regex of its own (a literal, since Qt's JS
// engine mangles one rebuilt from .source).
function notesUrlRegex() { return /https?:\/\/[A-Za-z0-9\-._~:\/?#\[\]@!$&*+,;=%()]+/g }

function escapeHtml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

function notesUrlEnd(url) {
  for (;;) {
    var last = url.charAt(url.length - 1)
    if (".,;:!?".indexOf(last) >= 0) url = url.slice(0, -1)
    else if (last === ")" && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) url = url.slice(0, -1)
    else return url
  }
}

function notesHtml(text) {
  text = String(text || "")
  var out = "", last = 0, m
  var rx = notesUrlRegex()
  while ((m = rx.exec(text)) !== null) {
    var url = notesUrlEnd(m[0])
    if (url.length <= "https://".length) continue
    // The href stays as written: Qt hands it back without decoding entities,
    // and the regex has no quote, angle bracket or space to break out with.
    out += escapeHtml(text.slice(last, m.index)) + '<a href="' + url + '">' + escapeHtml(url) + "</a>"
    last = m.index + url.length
    rx.lastIndex = last
  }
  return (out + escapeHtml(text.slice(last))).replace(/\n/g, "<br>")
}

// The address a notes link may open: http(s) only.
function notesLink(link) {
  link = String(link || "")
  return /^https?:\/\/[^\s"<>]+$/.test(link) && launchableUrl(link) ? link : ""
}

// ---- Google helper requests -------------------------------------------------
//
// Service.qml runs one bin/kaigi-google command at a time; these keep the
// requests made meanwhile. A request is the helper's argument list.

function isGoogleLogin(args) { return !!args && args[0] === "login" }

// Add a request. The same request twice (a double click) waits once, and a
// newer sign-in replaces one that has not started.
function googleEnqueue(queue, args) {
  var key = JSON.stringify(args)
  var out = []
  for (var i = 0; i < (queue || []).length; i++) {
    if (JSON.stringify(queue[i]) === key) return queue
    if (isGoogleLogin(args) && isGoogleLogin(queue[i])) continue
    out.push(queue[i])
  }
  out.push(args)
  return out
}

// Take the next request: { args, rest }, or null when nothing waits. A sign-in
// goes last: it waits for the browser, and a request left behind it would
// have to end it again.
function googleDequeue(queue) {
  if (!queue || !queue.length) return null
  var at = 0
  for (var i = 0; i < queue.length; i++) {
    if (!isGoogleLogin(queue[i])) { at = i; break }
  }
  return { args: queue[at], rest: queue.slice(0, at).concat(queue.slice(at + 1)) }
}

if (typeof module !== "undefined") {
  module.exports = {
    googleEnqueue: googleEnqueue,
    googleDequeue: googleDequeue,
    DEFAULT_CONFIG: DEFAULT_CONFIG,
    withDefaults: withDefaults,
    nextEvent: nextEvent,
    titleMode: titleMode,
    timeLeftParts: timeLeftParts,
    formatDuration: formatDuration,
    shortenTitle: shortenTitle,
    menuAppearance: menuAppearance,
    menuSections: menuSections,
    dueActions: dueActions,
    AUTO_JOIN_RECHECK: AUTO_JOIN_RECHECK,
    autoJoinRecheck: autoJoinRecheck,
    sameMeetingKey: sameMeetingKey,
    passesEventFilter: passesEventFilter,
    snoozeKey: snoozeKey,
    dueSnoozes: dueSnoozes,
    withDismissed: withDismissed,
    CREATE_MEETING: CREATE_MEETING,
    createMeetingUrl: createMeetingUrl,
    createMeetingAccounts: createMeetingAccounts,
    parseBookmarks: parseBookmarks,
    attendeeSummary: attendeeSummary,
    attendeeTotal: attendeeTotal,
    attendeeResponses: attendeeResponses,
    attendeesFold: attendeesFold,
    attendeeCountLine: attendeeCountLine,
    attendeeGroups: attendeeGroups,
    attendeeGroupsText: attendeeGroupsText,
    pendingAutoJoinRows: pendingAutoJoinRows,
    actionIdentity: actionIdentity,
    pruneFired: pruneFired,
    launchableUrl: launchableUrl,
    openPlan: openPlan,
    browserModeId: browserModeId,
    browserArgv: browserArgv,
    OPENING_MODES: OPENING_MODES,
    OPENING_SERVICES: OPENING_SERVICES,
    APP_NAMES: APP_NAMES,
    APP_SCHEMES: APP_SCHEMES,
    plainNotificationText: plainNotificationText,
    notesHtml: notesHtml,
    notesLink: notesLink,
    isOngoing: isOngoing
  }
}
