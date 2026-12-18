// /beta/?invite=<word>: a beta link a site admin posted. Whoever has the link can join that beta with no approval, up to the link's
// places and closing date (GET /api/plugin/beta-link says what it offers). Someone signed in joins with one button (POST beta-claim).
// Anyone else gives an email address and passes Cloudflare Turnstile's check (POST beta-join), and the email's link finishes it: on
// /signup/finish/ for a new account, back here signed in for an existing one. Nothing is added to an account from this form alone.
import { BETA_TERMS, PLUGIN_API, TURNSTILE_SITE_KEY } from './config.js'
import { dateOf, h, pluginApi, sb, toLogin, twoFactorStep } from './account.js'
import { loadTurnstile } from './turnstile.js'

// Everything the drawing functions read is declared before the first await below: they run during it.
const root = document.getElementById('app')
const INVITE = /^[a-z0-9][a-z0-9-]{2,39}$/
const typed = (new URLSearchParams(location.search).get('invite') ?? '').trim().toLowerCase()
const invite = INVITE.test(typed) ? typed : ''
const here = `/beta/?invite=${invite}`
let link = null

if (!invite) shut('closed')
else {
  link = await loadLink()
  if (!link) unreachable()
  else if (!link.open) shut(link.reason)
  else {
    const { data } = await sb.auth.getSession()
    if (!data.session) ask()
    else if (await twoFactorStep()) toLogin()
    else signedIn(data.session.user.email ?? '')
  }
}

async function loadLink() {
  try {
    const r = await fetch(`${PLUGIN_API}/beta-link?invite=${encodeURIComponent(invite)}`)
    return r.ok ? await r.json() : null
  } catch {
    return null
  }
}

/** "Make Things EQ", "A and B", "A, B and C". */
function names() {
  const n = (link?.products ?? []).map((p) => p.name)
  return n.length <= 1 ? (n[0] ?? 'the plugins') : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`
}

/** "it’s" for one plugin, "they’re" for several. */
function theyAre() {
  return (link?.products ?? []).length > 1 ? 'they’re' : 'it’s'
}

/** The link's limits, as one small line: places left, when it closes, when access ends. An empty list when it has none, so it can be
 *  spread into replaceChildren (which would print a null). */
function limits() {
  const parts = []
  if (typeof link.placesLeft === 'number') parts.push(`${link.placesLeft} ${link.placesLeft === 1 ? 'place' : 'places'} left.`)
  if (dateOf(link.closesAt)) parts.push(`Open until ${dateOf(link.closesAt)}.`)
  if (dateOf(link.accessEndsAt)) parts.push(`Beta access runs until ${dateOf(link.accessEndsAt)}.`)
  return parts.length ? [h('p', { class: 'fine' }, parts.join(' '))] : []
}

function shut(reason) {
  const full = reason === 'full'
  root.replaceChildren(
    h('h1', {}, full ? 'This beta is full' : 'This invite has closed'),
    h('p', { class: 'lede' }, full ? 'Every place on this invite has been taken.' : 'This invite isn’t taking new people. Check the link, or ask whoever sent it.'),
    h('p', { class: 'fine' }, h('a', { class: 'pill', href: '/plugins/', style: 'text-decoration:none' }, 'See the plugins')),
    h('p', { class: 'fine' }, 'Already joined? ', h('a', { href: '/downloads/' }, 'Go to your downloads'), '.'),
  )
}

function unreachable() {
  root.replaceChildren(
    h('h1', {}, 'Couldn’t load the invite'),
    h('p', { class: 'lede' }, 'The beta service didn’t answer. Try again in a moment.'),
    h('p', { class: 'fine' }, h('button', { class: 'pill', type: 'button', onclick: () => location.reload() }, 'Try again')),
  )
}

// A function, not a const: the top-level await above draws the page before a const on a later line exists.
function betaTerms() {
  return h('label', { class: 'check' }, h('input', { name: 'beta-terms', type: 'checkbox', required: true }), h('span', {}, BETA_TERMS))
}

/** Signed in already: one button adds the beta to this account. */
function signedIn(email) {
  const msg = h('p', { class: 'msg err', role: 'alert', hidden: true })
  const go = h('button', { class: 'pill', type: 'submit' }, 'Join the beta')
  const say = (text) => { msg.textContent = text; msg.hidden = false; go.disabled = false }
  const el = h('form', {
    onsubmit: async (e) => {
      e.preventDefault()
      msg.hidden = true; go.disabled = true
      try {
        const { status, data } = await pluginApi('beta-claim', { method: 'POST', body: { invite } })
        if (status === 200 && data.ok) { location.replace(`/downloads/${data.products?.[0]?.id ? `#${data.products[0].id}` : ''}`); return }
        if (status === 409) { shut('full'); return }
        if (status === 403) { shut('closed'); return }
        say(status === 429 ? 'That’s a lot of tries. Wait a minute and try again.' : 'Couldn’t join. Try again in a moment.')
      } catch {
        say('Couldn’t reach the beta service. Try again in a moment.')
      }
    },
  }, betaTerms(), msg, go)
  root.replaceChildren(
    h('h1', {}, 'Join the beta'),
    h('p', { class: 'lede' }, `You’re invited to try ${names()} while ${theyAre()} in beta, free. Joining adds ${(link?.products ?? []).length > 1 ? 'them' : 'it'} to your account`, email ? [', ', h('strong', {}, email)] : null, '.'),
    el,
    ...limits(),
    h('p', { class: 'fine' }, h('button', { class: 'link', type: 'button', onclick: async () => {
      await sb.auth.signOut({ scope: 'local' }).catch(() => {})
      ask()
    } }, 'Use a different account')),
  )
}

/** Not signed in: an address, the bot check, and an email with the link that finishes it. */
function ask() {
  const signIn = h('p', { class: 'fine' }, 'Already have an account? ', h('a', { href: `/login/?next=${encodeURIComponent(here)}` }, 'Sign in'), ' and it’s added to yours.')
  if (!TURNSTILE_SITE_KEY) {
    root.replaceChildren(h('h1', {}, 'Join the beta'), h('p', { class: 'lede' }, 'Joining by email isn’t available right now.'), signIn)
    return
  }
  const msg = h('p', { class: 'msg err', role: 'alert', hidden: true })
  const go = h('button', { class: 'pill', type: 'submit', disabled: true }, 'Join the beta')
  const check = h('div', { class: 'bot-check' })
  let token = ''
  let widget = null
  const say = (text) => { msg.textContent = text; msg.hidden = false }
  const el = h('form', {
    onsubmit: async (e) => {
      e.preventDefault()
      if (!token) return
      msg.hidden = true; go.disabled = true
      const email = String(new FormData(el).get('email')).trim()
      try {
        const r = await fetch(`${PLUGIN_API}/beta-join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ invite, email, turnstileToken: token }),
        })
        if (r.ok) { sent(email); return }
        const { error } = await r.json().catch(() => ({}))
        if (error === 'full' || error === 'closed') { shut(error); return }
        say(error === 'invalid_request' ? 'That doesn’t look like an email address.'
          : error === 'rate_limited' ? 'That’s a lot of tries. Wait a minute and try again.'
          : error === 'bot_check_failed' ? 'The check didn’t pass. Try it again.'
          : 'Couldn’t send the email. Try again in a moment.')
      } catch {
        say('Couldn’t reach the beta service. Try again in a moment.')
      }
      // A Turnstile token works once, so another try needs a new one.
      token = ''
      if (widget !== null) window.turnstile?.reset(widget)
    },
  }, h('label', {}, 'Email', h('input', { name: 'email', type: 'email', autocomplete: 'email', required: true, autofocus: true })), check, msg, go)
  root.replaceChildren(
    h('h1', {}, 'Join the beta'),
    h('p', { class: 'lede' }, `You’re invited to try ${names()} while ${theyAre()} in beta, free. We’ll email you a link to finish.`),
    el,
    ...limits(),
    signIn,
  )
  loadTurnstile().then((turnstile) => {
    widget = turnstile.render(check, {
      sitekey: TURNSTILE_SITE_KEY,
      theme: 'dark',
      callback: (t) => { token = t; go.disabled = false },
      'expired-callback': () => { token = ''; go.disabled = true },
      'error-callback': () => { token = ''; go.disabled = true; say('The check couldn’t load. Refresh the page and try again.') },
    })
  }).catch(() => say('The check couldn’t load. Turn off anything blocking it, then refresh the page.'))
}

function sent(email) {
  root.replaceChildren(
    h('h1', {}, 'Check your email'),
    h('p', { class: 'lede' }, 'We sent a link to ', h('strong', {}, email), '. It works for 24 hours. Check your spam folder too.'),
    h('p', { class: 'fine' }, 'Nothing there? ', h('button', { class: 'link', type: 'button', onclick: () => ask() }, 'Try again'), '.'),
  )
}
