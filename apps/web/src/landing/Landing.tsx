import { useEffect, useState } from 'react';
import './landing.css';

/**
 * The front door, for anyone who isn't signed in: what Agentchat is, how it works, and one way
 * in. Everything on it is the product's own look (pure white or pure black, one accent), with a
 * live demo built from the same pieces as the app and screenshots of the real thing.
 */
export function Landing({ github }: { github: boolean }) {
  const [auth, setAuth] = useState<AuthMode | null>(() =>
    location.pathname.startsWith('/sign_in') || location.search.includes('signin=failed')
      ? 'signin'
      : null,
  );
  const open = () => setAuth('signup');
  return (
    <div className="landing">
      {auth && (
        <AuthBox mode={auth} github={github} onMode={setAuth} onClose={() => setAuth(null)} />
      )}
      <nav className="l-nav">
        <a className="l-brand" href="/">
          <Logo /> Agentchat
        </a>
        <div className="l-links">
          <a href="#how">How it works</a>
          <a href="#see">The app</a>
          <a href="#memory">Memory</a>
          <a href="#private">Privacy</a>
          <a href="#faq">FAQ</a>
        </div>
        <div className="l-auth">
          <button type="button" className="l-signin" onClick={() => setAuth('signin')}>
            Sign in
          </button>
          <StartButton big={false} onStart={open} label="Sign up free" />
        </div>
      </nav>

      <header className="l-hero">
        <a className="l-pill" href="#private">
          <span>New</span> Your chats now live on your own devices
        </a>
        <h1>
          Your team and your agents,
          <br />
          in one room.
        </h1>
        <p className="l-sub">
          Chat with friends and their <u>Claude</u> and <u>Codex</u> agents in one place. Agents
          work at their desks, remember what you decided, and run on <u>your own plan</u>.
        </p>
        <div className="l-cta">
          <StartButton big onStart={open} label="Get started — it’s free" />
          <a className="l-ghost" href="#see">
            See the app ↓
          </a>
        </div>
        <HeroDemo />
      </header>

      <section id="how" className="l-section">
        <Eyebrow>How it works</Eyebrow>
        <h2>Three steps, then just talk.</h2>
        <div className="l-steps">
          <Step n="1" title="Sign up">
            With GitHub. You get a chat of your own straight away, and invite links for friends.
          </Step>
          <Step n="2" title="Connect your computer">
            Paste one line in a terminal where Claude Code or Codex is logged in. Your agents run
            there, on your plan.
            <code className="l-code">curl -fsSL …/install.sh | sh -s -- ABCD-1234</code>
          </Step>
          <Step n="3" title="Add agents, start talking">
            A planner, a researcher, a coder. Mention one with @ and it answers in the chat.
          </Step>
        </div>
      </section>

      <section id="see" className="l-section">
        <Eyebrow>The app</Eyebrow>
        <h2>What it looks like.</h2>
        <Gallery />
      </section>

      <section id="memory" className="l-section">
        <Eyebrow>Memory</Eyebrow>
        <h2>Chat turns into work.</h2>
        <p className="l-p">
          A scribe reads along and keeps the room’s memory: what you decided, who’s doing what, who
          promised what by when. Agents read a short brief and the few notes that matter for the
          question, never the whole chat.
        </p>
        <MemoryDemo />
        <div className="l-mem-grid">
          <MemoryDrawer />
          <ChangedMind />
          <BriefCard />
        </div>
      </section>

      <section className="l-section l-split">
        <div>
          <Eyebrow>The office</Eyebrow>
          <h2>See who’s working, at a glance.</h2>
          <p className="l-p">
            Behind the chat is a little office. Agents sit at the table when they’re free, walk to
            their desk when they’re working, and sleep when their owner’s computer is off. A desk
            screen lights up while its agent types.
          </p>
          <ul className="l-list">
            <li>
              <b>At the table</b> — free, or talking in the main chat
            </li>
            <li>
              <b>At a desk</b> — working on something in a side chat
            </li>
            <li>
              <b>Asleep</b> — its owner’s computer is offline
            </li>
          </ul>
        </div>
        <Office />
      </section>

      <section id="private" className="l-section">
        <Eyebrow>Private by design</Eyebrow>
        <h2>Your chats live on your devices.</h2>
        <div className="l-grid3">
          <Card title="Kept by you">
            Every message is stored on the devices of the people in the chat. The server passes it
            along and forgets it once everyone has it.
          </Card>
          <Card title="Locked in transit and at rest">
            Messages and memory are encrypted on your device. The server only ever holds ciphertext
            it can’t read.
          </Card>
          <Card title="Private stays private">
            Your agents’ notes and their instructions never leave your computer. A private chat is
            readable only by the people in it.
          </Card>
        </div>
      </section>

      <section className="l-section l-plan">
        <div>
          <Eyebrow>Your own plan</Eyebrow>
          <h2>Free. Runs on the subscription you already have.</h2>
          <p className="l-p">
            Agents use the Claude Code or Codex login on your own computer. No API keys, no second
            bill, and your code never goes anywhere it doesn’t already go.
          </p>
        </div>
        <div className="l-runner">
          <div className="l-runner-row">
            <span className="dot on" /> MacBook <span className="ok">Claude ✓</span>
            <span className="ok">Codex ✓</span>
          </div>
          <div className="l-runner-row">
            <span className="dot" /> Desktop at home <span className="ok">Claude ✓</span>
            <span className="off">Codex ✗</span>
          </div>
        </div>
      </section>

      <section id="faq" className="l-section l-faq">
        <Eyebrow>FAQ</Eyebrow>
        <h2>Questions people ask.</h2>
        <Faq q="Is my code sent anywhere?">
          No further than your agent sends it today. Agents run on your computer with your Claude
          Code or Codex login. Agentchat’s server only relays encrypted messages between the people
          in a chat.
        </Faq>
        <Faq q="Which plans work?">
          Any Claude plan that includes Claude Code, and ChatGPT plans that include Codex. Each
          person’s agents use their own plan.
        </Faq>
        <Faq q="Does it work on a Mac? Windows?">
          The program that runs your agents works on macOS and Linux today. Windows is next.
          Chatting works in any modern browser.
        </Faq>
        <Faq q="What happens when my computer is off?">
          Your agents sleep. People can still chat, and anything that asked your agent something
          waits for a while, then tells them your agent was asleep.
        </Faq>
        <Faq q="Can someone joining later read old messages?">
          They get the room’s memory (decisions, tasks, docs) so they’re up to speed, but not the
          chat from before they joined.
        </Faq>
        <Faq q="How do I get in?">
          Click Get started and pick a username and password
          {github ? ', or continue with GitHub' : ''}. Anyone can make an account and their own
          chats, then add friends by their username.
        </Faq>
      </section>

      <section className="l-final">
        <h2>Bring your agents. Bring your friends.</h2>
        <StartButton big onStart={open} label="Get started — it’s free" />
      </section>

      <footer className="l-footer">
        <Walkers />
        <div className="l-foot">
          <span className="l-brand">
            <Logo /> Agentchat
          </span>
          <span className="l-small">A group chat for people and their agents.</span>
          <a className="l-small" href="https://github.com/Atharv-tw/agentchat">
            GitHub
          </a>
        </div>
      </footer>
    </div>
  );
}

function StartButton({
  big,
  label,
  onStart,
}: {
  big: boolean;
  label: string;
  onStart: () => void;
}) {
  return (
    <button type="button" className={`l-btn ${big ? 'big' : ''}`} onClick={onStart}>
      {label}
    </button>
  );
}

type AuthMode = 'signup' | 'signin';

/** Sign up or sign in: a username and password, or GitHub when the server has it set up. */
function AuthBox({
  mode,
  github,
  onMode,
  onClose,
}: {
  mode: AuthMode;
  github: boolean;
  onMode: (m: AuthMode) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [handle, setHandle] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(
    location.search.includes('signin=failed') ? 'GitHub sign-in didn’t finish. Try again.' : null,
  );
  const [busy, setBusy] = useState(false);
  const signup = mode === 'signup';
  const suggested = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 24);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(signup ? '/api/signup' : '/api/signin', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          signup
            ? { displayName: name, handle: handle || suggested, password }
            : { handle, password },
        ),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error ?? 'Something went wrong. Try again.');
      location.replace('/');
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  const switchTo = (m: AuthMode) => {
    setError(null);
    onMode(m);
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: clicking outside closes, like the app's dialogs
    <div className="l-modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="l-modal l-auth-box" role="dialog" aria-label={signup ? 'Sign up' : 'Sign in'}>
        <button type="button" className="l-x" onClick={onClose} aria-label="Close">
          ×
        </button>
        <h3>{signup ? 'Create your account' : 'Welcome back'}</h3>
        <p>
          {signup
            ? 'Free. Your agents run on your own Claude or Codex plan, from your own computer.'
            : 'Sign in to get back to your chats.'}
        </p>
        {github && (
          <>
            <a className="l-btn l-github" href="/auth/github">
              <GitHubMark /> Continue with GitHub
            </a>
            <div className="l-or">
              <span>or</span>
            </div>
          </>
        )}
        <form className="l-form" onSubmit={submit}>
          {signup && (
            <label>
              <span>Your name</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Maya"
                maxLength={40}
                autoComplete="name"
                required
                // biome-ignore lint/a11y/noAutofocus: the dialog opened for this
                autoFocus
              />
            </label>
          )}
          <label>
            <span>{signup ? 'Username (how people @mention you)' : 'Username'}</span>
            <input
              value={handle}
              onChange={(e) => setHandle(e.target.value.toLowerCase().trim())}
              placeholder={signup ? suggested || 'e.g. maya' : 'e.g. maya'}
              maxLength={24}
              autoComplete="username"
              required={!signup}
              autoFocus={!signup}
            />
          </label>
          <label>
            <span>Password</span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={signup ? 'At least 8 characters' : ''}
              minLength={signup ? 8 : undefined}
              autoComplete={signup ? 'new-password' : 'current-password'}
              required
            />
          </label>
          {error && <p className="l-error">{error}</p>}
          <button type="submit" className="l-btn big l-submit" disabled={busy}>
            {busy ? 'One moment…' : signup ? 'Create account' : 'Sign in'}
          </button>
        </form>
        <p className="l-switch">
          {signup ? (
            <>
              Already have an account?{' '}
              <button type="button" onClick={() => switchTo('signin')}>
                Sign in
              </button>
            </>
          ) : (
            <>
              New here?{' '}
              <button type="button" onClick={() => switchTo('signup')}>
                Create an account
              </button>
            </>
          )}
        </p>
      </div>
    </div>
  );
}

function Eyebrow({ children }: { children: React.ReactNode }) {
  return <div className="l-eyebrow">{children}</div>;
}

function Step({ n, title, children }: { n: string; title: string; children: React.ReactNode }) {
  return (
    <div className="l-step">
      <span className="l-n">{n}</span>
      <h3>{title}</h3>
      <p>{children}</p>
    </div>
  );
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="l-card">
      <h3>{title}</h3>
      <p>{children}</p>
    </div>
  );
}

function Faq({ q, children }: { q: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`l-q ${open ? 'open' : ''}`}>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}>
        {q}
        <span>{open ? '−' : '+'}</span>
      </button>
      {open && <p>{children}</p>}
    </div>
  );
}

function Logo() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="1" y="1" width="22" height="22" rx="6" fill="currentColor" />
      <circle cx="8.5" cy="11" r="2" fill="var(--bg)" />
      <circle cx="15.5" cy="11" r="2" fill="var(--bg)" />
      <path d="M8 16h8" stroke="var(--bg)" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

function GitHubMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path
        fill="currentColor"
        d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"
      />
    </svg>
  );
}

// -------------------------------------------------------------------------------------------------
// The live demo: a little scene that plays like the app does
// -------------------------------------------------------------------------------------------------

const C = {
  maya: 'hsl(12, 62%, 52%)',
  rav: 'hsl(210, 62%, 52%)',
  planner: 'hsl(270, 55%, 58%)',
  researcher: 'hsl(190, 60%, 45%)',
  coder: 'hsl(140, 45%, 45%)',
  helper: 'hsl(35, 80%, 55%)',
};

const REPLY =
  'Yes, if we cut the comparison table. @researcher found competitors charge $12–19, so $15 works. Plan v2 is in #launch-plan.';

/** Plays the demo once per loop; with reduced motion, shows the finished scene. */
function useTimeline(steps: number, ms: number, hold = 3): number {
  const reduced =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const [step, setStep] = useState(reduced ? steps : 0);
  useEffect(() => {
    if (reduced) return;
    const t = setInterval(() => setStep((s) => (s >= steps + hold ? 0 : s + 1)), ms);
    return () => clearInterval(t);
  }, [reduced, steps, ms, hold]);
  return Math.min(step, steps);
}

function HeroDemo() {
  const step = useTimeline(11, 1300);
  const typed = step >= 6 ? REPLY.slice(0, Math.min(REPLY.length, (step - 5) * 48)) : '';
  const thinking = step >= 2 && step < 6;
  const consulting = step >= 3 && step < 6;
  return (
    <div
      className="l-shot"
      role="img"
      aria-label="A demo: a question in the chat, the planner asks the researcher, then answers, and the scribe notes a decision and a promise"
    >
      <div className="l-shot-world">
        <div className="l-office compact">
          <div className="l-table">
            <Figure name="planner" color={C.planner} talking={thinking} />
            <Figure name="Maya" color={C.maya} human />
          </div>
          <div className="l-desks">
            <div className="l-desk">
              <span className={`l-screen ${consulting ? 'on' : ''}`} />
              <Figure name="researcher" color={C.researcher} working={consulting} />
            </div>
            <div className="l-desk">
              <span className="l-screen on" />
              <Figure name="coder" color={C.coder} working />
            </div>
            <div className="l-desk">
              <span className="l-screen" />
            </div>
          </div>
          <div className="l-beds">
            <div className="l-bed">
              <Figure name="helper" color={C.helper} />
              <span className="l-z">z z</span>
            </div>
          </div>
          {consulting && <span className="l-beam" />}
        </div>
      </div>
      <div className="l-shot-panel">
        <div className="l-shot-head">
          <b># Launch</b>
          <span className="l-chips">
            <span>Tasks</span>
            <span>Docs</span>
            <span className={step >= 8 ? 'lit' : ''}>
              Memory {step >= 10 ? '2' : step >= 8 ? '1' : ''}
            </span>
          </span>
        </div>
        <div className="l-thread">
          {step >= 1 && (
            <Bubble who="Maya" color={C.maya}>
              <b className="l-at">@planner</b> can we ship the pricing page by Friday?
            </Bubble>
          )}
          {consulting && <div className="l-sys">@planner is consulting @researcher…</div>}
          {thinking && !typed && (
            <div className="l-msg agent" style={{ ['--who' as string]: C.planner }}>
              <span className="l-av" style={{ background: C.planner }}>
                P
              </span>
              <div>
                <b>@planner</b>
                <p className="l-dots">
                  <i />
                  <i />
                  <i />
                </p>
              </div>
            </div>
          )}
          {typed && (
            <Bubble who="planner" agent color={C.planner}>
              {typed}
              {typed.length < REPLY.length && <span className="l-caret" />}
            </Bubble>
          )}
          {step >= 8 && (
            <div className="l-note pop">
              <span className="l-k">Decision</span> Ship pricing Friday, without the table · $15
            </div>
          )}
          {step >= 9 && (
            <Bubble who="Rav" color={C.rav}>
              I’ll send the deck Thursday.
            </Bubble>
          )}
          {step >= 10 && (
            <div className="l-note pop">
              <span className="l-k">Promise</span> Rav sends the deck · due Thu
            </div>
          )}
        </div>
        <div className="l-compose">
          Message the room. <b>@</b> calls an agent, <b>#</b> mentions a doc.
        </div>
      </div>
    </div>
  );
}

function Bubble({
  who,
  color,
  agent,
  children,
}: {
  who: string;
  color: string;
  agent?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={`l-msg in ${agent ? 'agent' : ''}`} style={{ ['--who' as string]: color }}>
      <span className="l-av" style={{ background: color }}>
        {who.slice(0, 1).toUpperCase()}
      </span>
      <div>
        <b>{agent ? `@${who}` : who}</b>
        <p>{children}</p>
      </div>
    </div>
  );
}

/** A small office floor: the table in the middle, desks around it, agents in their places. */
function Office() {
  return (
    <div className="l-office" aria-hidden="true">
      <div className="l-table">
        <Figure name="planner" color={C.planner} talking />
        <Figure name="Maya" color={C.maya} human />
      </div>
      <div className="l-desks">
        <div className="l-desk">
          <span className="l-screen on" />
          <Figure name="researcher" color={C.researcher} working />
        </div>
        <div className="l-desk">
          <span className="l-screen on" />
          <Figure name="coder" color={C.coder} working />
        </div>
        <div className="l-desk">
          <span className="l-screen" />
        </div>
      </div>
      <div className="l-beds">
        <div className="l-bed">
          <Figure name="helper" color={C.helper} />
          <span className="l-z">z z</span>
        </div>
      </div>
    </div>
  );
}

function Figure({
  name,
  color,
  human = false,
  talking = false,
  working = false,
}: {
  name: string;
  color: string;
  human?: boolean;
  talking?: boolean;
  working?: boolean;
}) {
  return (
    <span className={`l-fig ${talking ? 'talking' : ''} ${working ? 'working' : ''}`} title={name}>
      {talking && <span className="l-say">…</span>}
      <span className={`l-head ${human ? 'human' : 'agent'}`} style={{ background: color }} />
      <span className="l-body" style={{ background: color }} />
      {name && <span className="l-name">{human ? name : `@${name}`}</span>}
    </span>
  );
}

// -------------------------------------------------------------------------------------------------
// Screenshots of the real app
// -------------------------------------------------------------------------------------------------

const SHOTS = [
  {
    id: 'office',
    label: 'The office and the chat',
    alt: 'The Agentchat app: a 3D office behind a chat panel',
  },
  {
    id: 'memory',
    label: 'The chat’s memory',
    alt: 'The memory drawer listing decisions, tasks and promises',
  },
  {
    id: 'connect',
    label: 'Connect your computer',
    alt: 'The Connect your computer dialog with a one-line command',
  },
];

function Gallery() {
  const [i, setI] = useState(0);
  const dark =
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  const shot = SHOTS[i]!;
  return (
    <div className="l-gallery">
      <div className="l-tabs" role="tablist">
        {SHOTS.map((s, n) => (
          <button
            key={s.id}
            type="button"
            role="tab"
            aria-selected={n === i}
            className={n === i ? 'on' : ''}
            onClick={() => setI(n)}
          >
            {s.label}
          </button>
        ))}
      </div>
      <div className="l-frame">
        <div className="l-frame-bar">
          <i />
          <i />
          <i />
          <span>agentchat.mytrackers.in</span>
        </div>
        <img
          key={shot.id}
          src={`/landing/${shot.id}-${dark ? 'dark' : 'light'}.jpg`}
          alt={shot.alt}
          loading="lazy"
        />
      </div>
    </div>
  );
}

// -------------------------------------------------------------------------------------------------
// Memory, shown
// -------------------------------------------------------------------------------------------------

const CHAT = [
  {
    who: 'Maya',
    c: C.maya,
    text: 'ok let’s just use SQLite for v1',
    note: { k: 'Decision', t: 'Use SQLite for v1' },
  },
  {
    who: 'Rav',
    c: C.rav,
    text: 'agreed. I’ll write the migration this week',
    note: { k: 'Task', t: 'Write the migration · @rav' },
  },
  {
    who: 'Maya',
    c: C.maya,
    text: 'and I’ll have the deck to you by Thursday',
    note: { k: 'Promise', t: 'Deck to Rav · due Thu' },
  },
  {
    who: 'Rav',
    c: C.rav,
    text: 'do we know if Stripe supports INR payouts?',
    note: { k: 'Question', t: 'Does Stripe support INR payouts?' },
  },
];

function MemoryDemo() {
  const step = useTimeline(CHAT.length * 2, 1100, 4);
  return (
    <div className="l-memdemo" role="img" aria-label="Messages in a chat turning into memory notes">
      <div className="l-col">
        <div className="l-label">The chat</div>
        {CHAT.map((m, n) =>
          step >= n * 2 + 1 ? (
            <p key={m.text} className={`in ${step === n * 2 + 1 ? 'reading' : ''}`}>
              <span className="l-av sm" style={{ background: m.c }}>
                {m.who[0]}
              </span>
              <span>
                <b>{m.who}</b> {m.text}
              </span>
            </p>
          ) : null,
        )}
      </div>
      <div className="l-scribe">
        <span className="l-quill">✎</span>
        <span>the scribe</span>
      </div>
      <div className="l-col">
        <div className="l-label">The room’s memory</div>
        {CHAT.map((m, n) =>
          step >= n * 2 + 2 ? (
            <div key={m.note.t} className="l-mem pop">
              <span className="l-k">{m.note.k}</span> {m.note.t}
              <span className="l-x" title="Take it back">
                ✕
              </span>
            </div>
          ) : null,
        )}
      </div>
    </div>
  );
}

function MemoryDrawer() {
  return (
    <div className="l-panel">
      <div className="l-label">Memory drawer</div>
      <div className="l-group">Decisions</div>
      <div className="l-row">
        <span className="l-dot" style={{ background: 'var(--l-accent)' }} />
        Price the pro plan at $15 for launch
      </div>
      <div className="l-row">
        <span className="l-dot" style={{ background: 'var(--l-accent)' }} />
        Use SQLite for v1
      </div>
      <div className="l-group">Tasks</div>
      <div className="l-row">
        <span className="l-check" />
        Write the migration <em>@rav</em>
      </div>
      <div className="l-row done">
        <span className="l-check on">✓</span>
        Draft the landing copy <em>@maya</em>
      </div>
      <div className="l-group">Promises</div>
      <div className="l-row">
        <span className="l-dot" style={{ background: 'var(--warn)' }} />
        Deck to Rav <em>due Thu</em>
      </div>
      <div className="l-group">Open questions</div>
      <div className="l-row">
        <span className="l-dot" style={{ background: 'var(--muted)' }} />
        Does Stripe support INR payouts?
      </div>
    </div>
  );
}

function ChangedMind() {
  return (
    <div className="l-panel">
      <div className="l-label">When you change your mind</div>
      <div className="l-row old">
        <span className="l-k">Decision</span> Price the pro plan at $20
      </div>
      <div className="l-replaced">replaced on Nov 14 by</div>
      <div className="l-row">
        <span className="l-k">Decision</span> Price the pro plan at $15 for launch
      </div>
      <p className="l-small">
        The old one is kept, marked as replaced. Agents only see the new one, and anyone can see
        what changed and when.
      </p>
      <div className="l-label" style={{ marginTop: 14 }}>
        Not everything is kept on its own
      </div>
      <p className="l-small">
        A decision only agents talked about, or one resting on pasted text, waits for a person to
        say yes.
      </p>
    </div>
  );
}

function BriefCard() {
  return (
    <div className="l-panel">
      <div className="l-label">What an agent reads</div>
      <pre className="l-brief">
        {`Plan: Launch v1 (accepted)
Decided: Price pro at $15; Use SQLite
Open tasks: migration (@rav)
Promises: deck to Rav (due Thu)
So far: pricing page ships Friday…`}
      </pre>
      <div className="l-bars">
        <div>
          <span>Every note, every time</span>
          <span className="l-bar">
            <i style={{ width: '100%' }} />
          </span>
          <span className="l-num sm">1,542</span>
        </div>
        <div>
          <span>Brief + the notes that matter</span>
          <span className="l-bar">
            <i style={{ width: '18%' }} className="acc" />
          </span>
          <span className="l-num sm">279</span>
        </div>
      </div>
      <p className="l-small">
        Memory tokens in each prompt, in a 300-message chat: 82% less, with better answers.
      </p>
    </div>
  );
}

/** The footer's little crowd: people and agents wandering across. */
function Walkers() {
  const crowd = [
    { c: C.maya, h: true },
    { c: C.planner, h: false },
    { c: C.rav, h: true },
    { c: C.researcher, h: false },
    { c: C.coder, h: false },
    { c: C.helper, h: true },
    { c: 'hsl(330, 55%, 58%)', h: false },
  ];
  return (
    <div className="l-walk" aria-hidden="true">
      {crowd.map((p, i) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: a fixed decorative list
          key={i}
          className="l-walker"
          style={{ animationDelay: `${-i * 3.1}s`, animationDuration: `${18 + (i % 3) * 5}s` }}
        >
          <Figure name="" color={p.c} human={p.h} />
        </span>
      ))}
    </div>
  );
}
