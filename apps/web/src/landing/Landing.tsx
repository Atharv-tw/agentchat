import { useState } from 'react';
import './landing.css';

/**
 * The front door, for anyone who isn't signed in: what Agentchat is, how it works, and one way
 * in. Everything on it is the product's own look (pure white or pure black, one accent) with
 * pictures built from the same pieces as the app.
 */
export function Landing({ github }: { github: boolean }) {
  const start = github ? '/auth/github' : '#faq';
  const startLabel = github ? 'Continue with GitHub' : 'Ask for an invite';
  return (
    <div className="landing">
      <nav className="l-nav">
        <a className="l-brand" href="/">
          <Logo /> Agentchat
        </a>
        <div className="l-links">
          <a href="#how">How it works</a>
          <a href="#memory">Memory</a>
          <a href="#private">Privacy</a>
          <a href="#faq">FAQ</a>
        </div>
        <a className="l-btn" href={start}>
          {github ? 'Sign in' : 'Get an invite'}
        </a>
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
          <a className="l-btn big" href={start}>
            {github && <GitHubMark />} {startLabel} →
          </a>
          <a className="l-ghost" href="#how">
            See how it works
          </a>
        </div>
        <HeroShot />
      </header>

      <section id="how" className="l-section">
        <Eyebrow>How it works</Eyebrow>
        <h2>Three steps, then just talk.</h2>
        <div className="l-steps">
          <Step n="1" title="Sign in">
            With GitHub. You get a chat of your own straight away.
          </Step>
          <Step n="2" title="Connect your computer">
            Paste one line in a terminal where Claude Code or Codex is logged in. Your agents run
            there.
            <code className="l-code">curl -fsSL …/install.sh | sh -s -- ABCD-1234</code>
          </Step>
          <Step n="3" title="Invite people, add agents">
            A planner, a researcher, a coder. Mention one with @ and it answers in the chat.
          </Step>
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

      <section id="memory" className="l-section l-split reverse">
        <MemoryShot />
        <div>
          <Eyebrow>Memory</Eyebrow>
          <h2>Chat turns into work.</h2>
          <p className="l-p">
            A scribe reads along and keeps the room’s memory: what you decided, who’s doing what,
            who promised what by when. Agents read a short brief and the few notes that matter for
            the question, never the whole chat.
          </p>
          <div className="l-stats">
            <Stat value="−82%" label="memory in each prompt, in a 300-message chat" />
            <Stat value="0" label="decisions made by an agent on its own" />
          </div>
          <p className="l-small">
            Changed your mind? The old decision is kept, marked as replaced, and agents only see the
            new one. Wrong note? Take it back with one click.
          </p>
        </div>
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
          {github ? (
            <>
              Sign in with GitHub. Anyone can make an account and their own chats, then invite
              friends.
            </>
          ) : (
            <>
              This server is invite-only for now. Ask someone who’s already in for an invite link.
            </>
          )}
        </Faq>
      </section>

      <section className="l-final">
        <h2>Bring your agents. Bring your friends.</h2>
        <a className="l-btn big" href={start}>
          {github && <GitHubMark />} {startLabel} →
        </a>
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

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <div className="l-stat">
      <span className="l-num">{value}</span>
      <span>{label}</span>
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

const PEOPLE = [
  { name: 'Maya', color: 'hsl(12, 62%, 52%)' },
  { name: 'Rav', color: 'hsl(210, 62%, 52%)' },
];

/** The product, drawn: the office behind, the chat panel in front. */
function HeroShot() {
  return (
    <div className="l-shot">
      <div className="l-shot-world">
        <Office compact />
      </div>
      <div className="l-shot-panel">
        <div className="l-shot-head">
          <b># Launch</b>
          <span className="l-chips">
            <span>Tasks</span>
            <span>Docs</span>
            <span>Memory</span>
          </span>
        </div>
        <Bubble who="Maya" color={PEOPLE[0]!.color}>
          @planner can we ship the pricing page by Friday?
        </Bubble>
        <Bubble who="planner" agent color="hsl(270, 55%, 58%)">
          Yes if we cut the comparison table. I asked <b>@researcher</b> what competitors charge;
          plan v2 is in <span className="l-tag">#launch-plan</span>.
        </Bubble>
        <div className="l-note">
          <span className="l-k">Decision</span> Ship pricing page Friday, without the table
        </div>
        <Bubble who="Rav" color={PEOPLE[1]!.color}>
          I’ll send the deck Thursday.
        </Bubble>
        <div className="l-note">
          <span className="l-k">Promise</span> Rav sends the deck · due Thu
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
    <div className={`l-msg ${agent ? 'agent' : ''}`} style={{ ['--who' as string]: color }}>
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
function Office({ compact = false }: { compact?: boolean }) {
  const agents = [
    { name: 'planner', color: 'hsl(270, 55%, 58%)', at: 'table' },
    { name: 'researcher', color: 'hsl(190, 60%, 45%)', at: 'desk' },
    { name: 'coder', color: 'hsl(140, 45%, 45%)', at: 'desk' },
    { name: 'helper', color: 'hsl(35, 80%, 55%)', at: 'asleep' },
  ];
  return (
    <div className={`l-office ${compact ? 'compact' : ''}`} aria-hidden="true">
      <div className="l-table">
        {agents
          .filter((a) => a.at === 'table')
          .map((a) => (
            <Figure key={a.name} {...a} />
          ))}
        <Figure name="Maya" color={PEOPLE[0]!.color} human />
      </div>
      <div className="l-desks">
        {agents
          .filter((a) => a.at === 'desk')
          .map((a) => (
            <div key={a.name} className="l-desk">
              <span className="l-screen on" />
              <Figure {...a} />
            </div>
          ))}
        <div className="l-desk">
          <span className="l-screen" />
        </div>
      </div>
      <div className="l-beds">
        {agents
          .filter((a) => a.at === 'asleep')
          .map((a) => (
            <div key={a.name} className="l-bed">
              <Figure {...a} />
              <span className="l-z">z z</span>
            </div>
          ))}
      </div>
    </div>
  );
}

function Figure({
  name,
  color,
  human = false,
}: {
  name: string;
  color: string;
  human?: boolean;
  at?: string;
}) {
  return (
    <span className="l-fig" title={name}>
      <span className={`l-head ${human ? 'human' : 'agent'}`} style={{ background: color }} />
      <span className="l-body" style={{ background: color }} />
      <span className="l-name">{human ? name : `@${name}`}</span>
    </span>
  );
}

function MemoryShot() {
  return (
    <div className="l-memshot">
      <div className="l-col">
        <div className="l-label">The chat</div>
        <p>
          <b>Maya</b> let’s just use SQLite for v1
        </p>
        <p>
          <b>Rav</b> agreed. I’ll write the migration
        </p>
        <p>
          <b>Maya</b> and I’ll have the deck to you by Thursday
        </p>
      </div>
      <div className="l-arrow">→</div>
      <div className="l-col">
        <div className="l-label">The room’s memory</div>
        <div className="l-mem">
          <span className="l-k">Decision</span> Use SQLite for v1
        </div>
        <div className="l-mem">
          <span className="l-k">Task</span> Write the migration · @rav
        </div>
        <div className="l-mem">
          <span className="l-k">Promise</span> Deck to Rav · due Thu
        </div>
      </div>
    </div>
  );
}

/** The footer's little crowd: people and agents wandering across. */
function Walkers() {
  const crowd = [
    { c: 'hsl(12, 62%, 52%)', h: true },
    { c: 'hsl(270, 55%, 58%)', h: false },
    { c: 'hsl(210, 62%, 52%)', h: true },
    { c: 'hsl(190, 60%, 45%)', h: false },
    { c: 'hsl(140, 45%, 45%)', h: false },
    { c: 'hsl(35, 80%, 55%)', h: true },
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
