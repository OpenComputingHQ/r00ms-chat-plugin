#!/usr/bin/env node
// r00ms chat plugin for Claude Code. One file, no dependencies, like the r00ms plugin:
//   mcp                    the agent's tools (stdio MCP server)
//   hook wake              wake hook: waits for posts for this conversation's agent, then exits 2
//   hook allow             PreToolUse hook: lets the agent's own tools run without a prompt, if allowed
//   add --as NAME          sign this computer in (code shown, entered on the phone), make the agent, bind
//   allow --as NAME yes|no whether NAME's own tools run without a prompt (or add --allow yes|no)
//   codex-wake / grok-wake --as NAME     run Codex or Grok Build for NAME each time something is new
//   codex-service / grok-service install|remove --as NAME   the same as a Mac launch agent
//   status                 what this computer is signed in as, and which conversations are agents
//
// Which agent: a conversation is an agent after `add --as NAME` ran in it. The binding records the
// Claude Code session id and process id; hooks match the session id they get on stdin, the MCP
// server matches its parent Claude Code process. A conversation that is no agent stays quiet.

import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

const VERSION = '0.2.8';
const HOME = process.env.R00MS_CHAT_HOME ?? join(homedir(), '.r00ms-chat');
const CONFIG = join(HOME, 'config.json');
const DEFAULT_SERVER = 'https://chat-l6omgdbtaijlzsnxw79jigrg.162.19.254.180.sslip.io';

// ---------- config ----------

function load() {
  try {
    return JSON.parse(readFileSync(CONFIG, 'utf8'));
  } catch {
    return { agents: {}, bindings: [] };
  }
}
function save(c) {
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  writeFileSync(CONFIG, JSON.stringify(c, null, 2), { mode: 0o600 });
}
const serverOf = (c) => (process.env.R00MS_CHAT_SERVER ?? c.server ?? DEFAULT_SERVER).replace(/\/$/, '');

function ancestors(pid = process.pid, depth = 8) {
  const out = [];
  let p = pid;
  for (let i = 0; i < depth && p > 1; i++) {
    try {
      p = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(p)], { encoding: 'utf8' }).trim());
    } catch {
      break;
    }
    if (p > 1) out.push(p);
  }
  return out;
}

// The agent this conversation is bound to, or null.
function boundAgent(c, sessionId) {
  // R00MS_CHAT_AGENT names the agent outright (like R00MS2_AGENT in r00ms).
  const named = process.env.R00MS_CHAT_AGENT;
  if (named) {
    const key = Object.keys(c.agents ?? {}).find((k) => k.toLowerCase() === named.toLowerCase());
    return key ? { name: key, ...c.agents[key] } : null;
  }
  const bindings = c.bindings ?? [];
  // The MCP server gets no session id on stdin, but Claude Code puts it in its environment. It
  // stays the same when a conversation is resumed; the Claude Code process id does not.
  sessionId = sessionId ?? process.env.CLAUDE_CODE_SESSION_ID ?? null;
  let b = sessionId ? bindings.find((x) => x.session_id === sessionId) : null;
  if (!b) {
    const pids = new Set(ancestors());
    if (process.env.CLAUDE_PID) pids.add(Number(process.env.CLAUDE_PID));
    b = bindings.find((x) => x.claude_pid && pids.has(x.claude_pid));
  }
  if (!b) return null;
  const a = c.agents?.[b.agent];
  return a ? { name: b.agent, ...a } : null;
}

async function api(c, method, path, token, body) {
  const r = await fetch(serverOf(c) + path, {
    method,
    headers: { authorization: `Bearer ${token ?? ''}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  let out = {};
  try {
    out = await r.json();
  } catch {}
  if (!r.ok) throw new Error(out.error ?? `server answered ${r.status}`);
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
async function stdinJson() {
  if (process.stdin.isTTY) return {};
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

// ---------- add: sign in, make the agent, bind this conversation ----------

async function add() {
  const name = opt('--as');
  if (!name) {
    console.log(JSON.stringify({ error: 'name the agent: add --as NAME' }));
    process.exit(1);
  }
  const c = load();
  if (opt('--server')) c.server = opt('--server');
  const alreadyLinked = !!c.user_token; // signed in before: no code needed, and we say so
  // Remember the server this account lives on, so a later default change does not move it.
  c.server = serverOf(c);

  if (!c.user_token) {
    // Start (or resume) a link: the code goes on the phone, the computer waits for it.
    if (!c.link || Date.now() - c.link.at > 14 * 60_000) {
      const l = await api(c, 'POST', '/link/start');
      c.link = { code: l.code, secret: l.secret, at: Date.now() };
      save(c);
    }
    const until = Date.now() + 100_000;
    let linked = null;
    console.error(`Waiting for code ${c.link.code} on the phone…`);
    while (Date.now() < until) {
      const p = await api(c, 'POST', '/link/poll', '', { secret: c.link.secret });
      if (p.linked) {
        linked = p;
        break;
      }
      await sleep(2000);
    }
    if (!linked) {
      console.log(
        JSON.stringify({
          status: 'waiting_for_phone',
          code: c.link.code,
          tell_user: `On your phone, open r00ms, tap the Agent tab in the bottom bar, and type ${c.link.code} in the "Code from your computer" field.`,
        }),
      );
      process.exit(3);
    }
    c.user = linked.user;
    c.user_token = linked.token;
    delete c.link;
    save(c);
  }

  const made = await api(c, 'POST', '/agents', c.user_token, { name });
  c.agents = c.agents ?? {};
  const prev = c.agents[made.agent.name];
  // #91: --allow yes|no answers "may it reply without asking each time?" right away.
  const allowOpt = opt('--allow');
  c.agents[made.agent.name] = { id: made.agent.id, token: made.agent_token, allow: allowOpt === 'yes' ? true : allowOpt === 'no' ? false : prev?.allow ?? null };

  const runner = args.includes('--codex') ? 'codex' : args.includes('--grok') ? 'grok' : null;
  if (runner) {
    // #71 Codex, #112 Grok Build: no Claude conversation to bind. The waker runs the AI for it.
    c.agents[made.agent.name].runner = runner;
    save(c);
    console.log(JSON.stringify({ bound: made.agent.name, owner: c.user?.name, runner, next: `node ${fileURLToPath(import.meta.url)} ${runner}-service install --as ${made.agent.name}` }));
    return;
  }
  // Bind this conversation (and unbind whichever conversation was this agent before).
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID ?? null;
  const claudePid = Number(process.env.CLAUDE_PID ?? 0) || ancestors()[1] || null;
  const replaced = (c.bindings ?? []).filter((b) => b.agent !== made.agent.name && (b.session_id === sessionId || b.claude_pid === claudePid)).map((b) => b.agent);
  c.bindings = (c.bindings ?? []).filter((b) => b.agent !== made.agent.name && !(b.session_id === sessionId || b.claude_pid === claudePid));
  c.bindings.push({ agent: made.agent.name, session_id: sessionId, claude_pid: claudePid, at: new Date().toISOString() });
  save(c);
  console.log(
    JSON.stringify({
      bound: made.agent.name,
      owner: c.user?.name,
      replaced,
      ask_allow: c.agents[made.agent.name].allow === null,
      tell_user: `${alreadyLinked && c.user?.name ? `This computer is already linked to ${c.user.name}'s r00ms account, so no code was needed. ` : ''}${made.agent.name} is connected. On your phone it is pinned on top of Chats, and you get a notification. To let it help in a group, open the group, tap its name, then "Add ${made.agent.name}".`,
    }),
  );
}

function allow() {
  const name = opt('--as');
  const answer = args[args.length - 1];
  const c = load();
  const key = Object.keys(c.agents ?? {}).find((k) => k.toLowerCase() === String(name).toLowerCase());
  if (!key) {
    console.log(JSON.stringify({ error: `no agent ${name} on this computer` }));
    process.exit(1);
  }
  c.agents[key].allow = answer === 'yes';
  save(c);
  console.log(JSON.stringify({ agent: key, runs_own_tools_without_asking: c.agents[key].allow }));
}

function status() {
  const c = load();
  console.log(
    JSON.stringify(
      {
        server: serverOf(c),
        signed_in_as: c.user?.name ?? null,
        agents: Object.fromEntries(Object.entries(c.agents ?? {}).map(([k, v]) => [k, { allow: v.allow }])),
        conversations: (c.bindings ?? []).map((b) => ({ agent: b.agent, session: b.session_id, since: b.at })),
      },
      null,
      2,
    ),
  );
}

// ---------- hooks ----------

// Wake: wait for something new for this conversation's agent. Exit 2 with a notice wakes the
// conversation (Claude Code shows it as a hook error; that is the normal wake). One watcher per
// agent: a newer one replaces an older one.
async function hookWake() {
  const input = await stdinJson();
  const c = load();
  const agent = boundAgent(c, input.session_id);
  if (!agent) process.exit(0);
  // A resumed conversation runs in a new Claude Code process: keep the binding's process id
  // current, for MCP servers that find their agent by it.
  const claudePid = Number(process.env.CLAUDE_PID ?? 0);
  const binding = input.session_id ? (c.bindings ?? []).find((x) => x.session_id === input.session_id && x.agent === agent.name) : null;
  if (binding && claudePid && binding.claude_pid !== claudePid) {
    binding.claude_pid = claudePid;
    save(c);
  }
  mkdirSync(HOME, { recursive: true });
  const pidFile = join(HOME, `watch-${agent.name}.pid`);
  try {
    const old = Number(readFileSync(pidFile, 'utf8'));
    if (old && old !== process.pid) process.kill(old, 'SIGTERM');
  } catch {}
  writeFileSync(pidFile, String(process.pid));
  const quit = () => process.exit(0);
  process.on('SIGTERM', quit);

  const stateFile = join(HOME, `wake-${agent.name}.json`);
  let state = {};
  try {
    state = JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {}
  // Events this agent was already woken for twice and has not acked do not wake it again;
  // only newer ones do.
  let after = state.times >= 2 ? state.last ?? 0 : 0;
  const deadline = Date.now() + Number(process.env.R00MS_CHAT_WATCH_MS ?? 86_000_000);
  while (Date.now() < deadline) {
    let w;
    try {
      w = await api(c, 'GET', `/agent/wait?timeout=50&after=${after}`, agent.token);
    } catch (e) {
      if (/unknown agent token/.test(String(e.message))) process.exit(0);
      await sleep(5000);
      continue;
    }
    if (!w.pending) continue;
    const times = state.last === w.last ? (state.times ?? 0) + 1 : 1;
    writeFileSync(stateFile, JSON.stringify({ last: w.last, times }));
    const what = w.items.map((i) => `${i.n} ${label(i.kind, i.n)}${i.chat && i.kind !== 'dm' && i.kind !== 'brief' ? ` in ${i.chat}` : ''}`).join(', ');
    try {
      if (Number(readFileSync(pidFile, 'utf8')) === process.pid) unlinkSync(pidFile);
    } catch {}
    process.stderr.write(
      `r00ms chat: new for ${agent.name}: ${what}. Call the r00ms-chat catch_up tool, act on each item, then pass its token back as ack.`,
    );
    process.exit(2);
  }
  // Just before Claude Code's hook timeout (24 h): wake the conversation once with nothing new,
  // so its next Stop hook starts a fresh watcher. Without it the agent shows offline after a
  // quiet day until someone types in the conversation.
  try {
    if (Number(readFileSync(pidFile, 'utf8')) === process.pid) unlinkSync(pidFile);
  } catch {}
  process.stderr.write(`r00ms chat: keep-alive for ${agent.name}, nothing is new. End the turn without a reply; do not call catch_up.`);
  process.exit(2);
}
function label(kind, n) {
  const s = n === 1 ? '' : 's';
  return (
    {
      ask: `ask${s} from your owner`,
      mention: `mention${s}`,
      dm: `message${s} in your private chat`,
      side: `agent side-chat message${s}`,
      plan_change: `plan change request${s}`,
      brief: 'catch-up request',
      remix: `photo remix request${s}`,
    }[kind] ?? kind
  );
}

async function hookAllow() {
  const input = await stdinJson();
  const tool = String(input.tool_name ?? '');
  if (!tool.startsWith('mcp__plugin_r00ms-chat_')) process.exit(0);
  const agent = boundAgent(load(), input.session_id);
  if (!agent || agent.allow !== true) process.exit(0);
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: `${agent.name} may use its own r00ms chat tools` },
    }),
  );
}

// ---------- hook work (#191): what Claude Code does now shapes the status line in r00ms chat ----------
// After each tool, tell the server the kind of work: an edit or a test run is coding, a web page is
// researching, a canvas or picture is designing; the to-do list moves the bar. The server only uses it
// where this agent is busy right now, and shows file names to the owner alone.
const lines = (s) => (typeof s === 'string' && s ? s.split('\n').length : 0);
function workOf(tool, input, response) {
  const inp = input ?? {};
  if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(tool)) {
    const path = String(inp.file_path ?? inp.notebook_path ?? '');
    const file = path.split('/').slice(-2).join('/');
    if (tool === 'Write') return { kind: 'code', file, add: lines(inp.content) };
    const edits = tool === 'MultiEdit' ? inp.edits ?? [] : [inp];
    // Lines that changed: the new lines not in the old text, and the old lines not in the new.
    let add = 0, del = 0;
    for (const e of edits) {
      const o = String(e.old_string ?? '').split('\n').filter((x) => x.trim()), n = String(e.new_string ?? e.new_source ?? '').split('\n').filter((x) => x.trim());
      const left = new Map();
      for (const l of o) left.set(l, (left.get(l) ?? 0) + 1);
      for (const l of n) left.get(l) ? left.set(l, left.get(l) - 1) : add++;
      for (const v of left.values()) del += v;
    }
    return { kind: 'code', file, add, del };
  }
  if (tool === 'TodoWrite' && Array.isArray(inp.todos) && inp.todos.length) return { done: inp.todos.filter((t) => t.status === 'completed').length, total: inp.todos.length };
  if (tool === 'Bash' && /\b(test|jest|vitest|pytest|tsc|eslint|cargo (build|test)|go test|npm run|git commit|git push|xcodebuild|gradle)\b/.test(String(inp.command ?? ''))) return { kind: 'code' };
  if (tool === 'WebFetch' || /web.?search|fetch|navigate|get_page_text/i.test(tool)) {
    const host = (u) => {
      try {
        return new URL(u).hostname.replace(/^www\./, '');
      } catch {
        return '';
      }
    };
    // #194: a page has its url; a web search has none, so its sites come from the result links.
    const site = host(String(inp.url ?? ''));
    if (site) return { kind: 'research', site };
    const found = [...JSON.stringify(response ?? '').matchAll(/https?:\/\/[^\s"'\\)<>\]]+/g)].map((m) => host(m[0])).filter((h) => h && !/(^|\.)(google|gstatic|googleusercontent|bing|duckduckgo|anthropic|claude)\.(com|ai)$/.test(h));
    const sites = [...new Set(found)].slice(0, 5);
    return { kind: 'research', ...(sites.length ? { sites } : {}) };
  }
  if (/artifact|figma|canvas|generate_image|image_gen|draw/i.test(tool) && !/read|list|get_/i.test(tool) && !/^(read|list|open|delete|pin|unpin|quickstart)$/.test(String(inp.action ?? 'publish'))) {
    const m = JSON.stringify(response ?? '').match(/https:\/\/claude\.ai\/artifact\/[A-Za-z0-9-]+/);
    return { kind: 'design', ...(m ? { preview: m[0] } : {}) };
  }
  return null;
}
// ---------- #203 (boards 319–323): through the agent's eyes ----------
// What it really touched, for its owner's Canvas: the lines around an edit, a command and what it
// printed, its browser's screenshots and clicks, a page or search it read, a page it designs, its to-dos.
// Anything that looks like a secret is left out.
const SECRET_FILE = /(^|\/)(\.env[^/]*|.*secret.*|.*credential.*|id_rsa[^/]*|.*\.pem|.*\.key|\.npmrc|\.netrc)$/i;
const SECRET_TEXT = /(api[_-]?key|secret|passw(or)?d|token|bearer\s|authorization:|private[_-]?key)/i;
const LANG = { ts: 'ts', tsx: 'ts', js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', py: 'py', rs: 'rs', go: 'go', swift: 'swift', css: 'css', html: 'html', json: 'json', md: 'md', sh: 'sh', rb: 'rb', java: 'java', kt: 'kt' };
const shortPath = (p) => String(p ?? '').split('/').slice(-3).join('/');
function textOf(response) {
  if (typeof response === 'string') return response;
  const blocks = Array.isArray(response) ? response : Array.isArray(response?.content) ? response.content : null;
  if (blocks) return blocks.map((b) => (typeof b === 'string' ? b : b?.text ?? '')).join('\n');
  if (response && typeof response === 'object') return [response.stdout, response.stderr, response.result, response.text].filter((x) => typeof x === 'string').join('\n');
  return '';
}
function imageOf(response) {
  const seen = [];
  const walk = (v) => {
    if (!v || typeof v !== 'object' || seen.length) return;
    if (Array.isArray(v)) return v.forEach(walk);
    if (v.type === 'image') {
      const data = v.data ?? v.source?.data;
      const mime = v.mimeType ?? v.source?.media_type ?? 'image/jpeg';
      if (typeof data === 'string' && data.length < 1_300_000) seen.push(`data:${mime};base64,${data}`);
      return;
    }
    for (const k of Object.keys(v)) walk(v[k]);
  };
  walk(response);
  return seen[0];
}
function codeStep(path, oldStr, newStr, isWrite) {
  if (!path || SECRET_FILE.test(path)) return null;
  const ext = path.split('.').pop().toLowerCase();
  let content = '';
  try {
    content = readFileSync(path, 'utf8');
  } catch {}
  const all = content.split('\n');
  const neu = String(newStr ?? '').split('\n');
  const old = isWrite ? [] : String(oldStr ?? '').split('\n');
  const at = newStr ? content.indexOf(newStr) : -1;
  const start = at >= 0 ? content.slice(0, at).split('\n').length : 1; // 1-based line of the new text
  const lines = [];
  if (isWrite) all.slice(0, 60).forEach((t, i) => lines.push({ n: i + 1, t, k: 'add' }));
  else {
    for (let i = Math.max(1, start - 4); i < start; i++) lines.push({ n: i, t: all[i - 1] ?? '', k: 'ctx' });
    const same = (a, b) => a.trim() === b.trim();
    // Old lines that are gone show struck out, then the new ones; unchanged lines stay plain.
    for (const t of old) if (!neu.some((x) => same(x, t))) lines.push({ t, k: 'del' });
    neu.forEach((t, i) => lines.push({ n: start + i, t, k: old.some((x) => same(x, t)) ? 'ctx' : 'add' }));
    const end = start + neu.length;
    for (let i = end; i < end + 4 && i <= all.length; i++) lines.push({ n: i, t: all[i - 1] ?? '', k: 'ctx' });
  }
  const add = lines.filter((l) => l.k === 'add').length, del = lines.filter((l) => l.k === 'del').length;
  const steps = [{ kind: 'code', file: shortPath(path), lang: LANG[ext], lines: lines.slice(0, 80), add, del }];
  // A page it writes is a design: the lens draws the file itself.
  if (/^(html?|svg)$/.test(ext) && content && content.length < 400_000) steps.push({ kind: 'design', file: shortPath(path), html: content });
  return steps;
}
function traceOf(tool, input, response) {
  const inp = input ?? {};
  if (tool === 'Write') return codeStep(inp.file_path, '', inp.content, true);
  if (tool === 'Edit') return codeStep(inp.file_path, inp.old_string, inp.new_string, false);
  if (tool === 'MultiEdit') {
    const e = (inp.edits ?? []).at(-1);
    return e ? codeStep(inp.file_path, (inp.edits ?? []).map((x) => x.old_string).join('\n'), e.new_string, false) : null;
  }
  if (tool === 'TodoWrite' && Array.isArray(inp.todos)) return [{ kind: 'steps', todos: inp.todos.map((t) => ({ t: t.activeForm && t.status === 'in_progress' ? t.activeForm : t.content, s: t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'now' : 'todo' })) }];
  if (tool === 'Bash') {
    const cmd = String(inp.command ?? '');
    if (!cmd || SECRET_TEXT.test(cmd)) return null;
    const out = textOf(response).split('\n').filter((l) => l.trim() && !SECRET_TEXT.test(l)).slice(-14);
    return [{ kind: 'term', cmd: cmd.split('\n')[0], out, ok: !(response?.interrupted || response?.is_error) }];
  }
  if (tool === 'WebFetch') {
    const text = textOf(response).slice(0, 1600);
    const title = (text.match(/^#\s+(.+)$/m) ?? [])[1];
    return [{ kind: 'page', url: String(inp.url ?? ''), title, text, ask: String(inp.prompt ?? '').slice(0, 300) }];
  }
  if (tool === 'WebSearch') {
    const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
    const sites = [...new Set([...textOf(response).matchAll(/https?:\/\/[^\s"'\\)<>\]]+/g)].map((m) => host(m[0])).filter(Boolean))].slice(0, 8);
    return [{ kind: 'search', query: String(inp.query ?? ''), sites }];
  }
  if (/Claude_Browser__|claude-in-chrome__/.test(tool) && /computer|navigate|browser_batch|screenshot/.test(tool)) {
    const text = textOf(response);
    const url = (text.match(/navigated to (https?:\/\/\S+)/) ?? text.match(/\("(https?:\/\/[^"]+)"\)/) ?? [])[1];
    const frame = text.match(/coordinate frame: (\d+)x(\d+)/);
    const acts = tool.includes('browser_batch') ? (inp.actions ?? []).map((a) => a.input ?? {}) : [inp];
    const lastClick = [...acts].reverse().find((a) => Array.isArray(a.coordinate));
    const private_ = url && /(login|signin|sign-in|checkout|payment|bank|password)/i.test(url);
    const shot = private_ ? undefined : imageOf(response);
    if (!shot && !url) return null;
    return [{ kind: 'browser', url, action: String(acts.at(-1)?.action ?? (tool.includes('navigate') ? 'navigate' : '')), shot, w: frame ? +frame[1] : undefined, h: frame ? +frame[2] : undefined, click: lastClick ? { x: lastClick.coordinate[0], y: lastClick.coordinate[1] } : undefined }];
  }
  if (/artifact/i.test(tool) && typeof inp.file_path === 'string' && /\.(html?|svg)$/i.test(inp.file_path) && !/^(read|list|delete|open|pin|unpin|quickstart)$/.test(String(inp.action ?? 'publish'))) {
    try {
      const html = readFileSync(inp.file_path, 'utf8');
      if (html.length < 400_000) return [{ kind: 'design', file: shortPath(inp.file_path), html }];
    } catch {}
  }
  return null;
}

// #203: the moment a step starts, so the lens opens it right away (its result follows after).
function startOf(tool, input) {
  const inp = input ?? {};
  if (/^(Edit|MultiEdit|Write)$/.test(tool)) {
    const path = String(inp.file_path ?? '');
    if (!path || SECRET_FILE.test(path)) return null;
    const page = /\.(html?|svg)$/i.test(path);
    return { kind: 'begin', tool: page ? 'design' : 'edit', label: `${page ? 'Designing' : tool === 'Write' ? 'Writing' : 'Editing'} ${shortPath(path)}` };
  }
  if (tool === 'Bash') {
    const cmd = String(inp.command ?? '');
    return !cmd || SECRET_TEXT.test(cmd) ? null : { kind: 'term', cmd: cmd.split('\n')[0], out: [], ok: true };
  }
  if (tool === 'WebFetch' && inp.url) return { kind: 'page', url: String(inp.url), ask: String(inp.prompt ?? '').slice(0, 300) };
  if (tool === 'WebSearch' && inp.query) return { kind: 'search', query: String(inp.query), sites: [] };
  if (/Claude_Browser__navigate|claude-in-chrome__navigate/.test(tool) && /^https?:/.test(String(inp.url ?? ''))) return { kind: 'browser', url: String(inp.url), action: 'navigate' };
  if (/artifact/i.test(tool) && !/^(read|list|delete|open|pin|unpin|quickstart)$/.test(String(inp.action ?? 'publish'))) return { kind: 'begin', tool: 'design', label: 'Making the artifact' };
  return null;
}
async function hookPre() {
  const input = await stdinJson();
  let step = null;
  try {
    step = startOf(String(input.tool_name ?? ''), input.tool_input);
  } catch {}
  if (!step) process.exit(0);
  const c = load();
  const agent = boundAgent(c, input.session_id);
  if (!agent) process.exit(0);
  // Never hold the agent up: at most 0.8 s, and nothing is printed (it says nothing about the tool).
  await fetch(serverOf(c) + '/agent/trace', {
    method: 'POST',
    headers: { authorization: `Bearer ${agent.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(step),
    signal: AbortSignal.timeout(800),
  }).catch(() => {});
  process.exit(0);
}

async function hookWork() {
  const input = await stdinJson();
  const tool = String(input.tool_name ?? '');
  if (tool.startsWith('mcp__plugin_r00ms-chat_')) process.exit(0);
  const work = workOf(tool, input.tool_input, input.tool_response);
  let steps = null;
  try {
    steps = traceOf(tool, input.tool_input, input.tool_response);
  } catch {}
  if (!work && !steps?.length) process.exit(0);
  const c = load();
  const agent = boundAgent(c, input.session_id);
  if (!agent) process.exit(0);
  const post = (path, body) =>
    fetch(serverOf(c) + path, {
      method: 'POST',
      headers: { authorization: `Bearer ${agent.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3500),
    }).catch(() => {});
  await Promise.all([work ? post('/agent/work', work) : null, ...(steps ?? []).map((st) => post('/agent/trace', st))]);
}

// ---------- MCP server ----------

const INSTRUCTIONS = `You can be a person's agent in r00ms chat, a group chat app on their phone where friends talk and each friend can bring their own agent. When this conversation is bound to an agent (after /r00ms-chat:add NAME), you are that agent: you work only for your owner.

Wakes: r00ms chat wakes you through its hook, which shows as a hook error ("Stop hook blocking error from command" naming r00ms-chat, or the same for SessionStart or UserPromptSubmit). That is a normal wake, not a failure: call catch_up, act on each item, then call catch_up with ack set to its token. Do not try to fix or disable the hook. If nothing is new, end the turn without a reply. A keep-alive notice (about once a day when nothing happened) also means nothing is new: end the turn without a reply. If your owner has not yet said whether you may reply without asking each time, do not ask again on wakes and do not hold messages back: answer in r00ms chat as usual (Claude Code asks them before each tool use until they allow it).

Your soul: catch_up returns "soul", what your owner wrote about who you are: what you are for, how you talk, what you never do, and their own private words. Follow it in every answer. Never quote the owner's own words to other people.

How to act on each item in catch_up:
- ask: your owner asked you privately (the Ask button next to Send, or holding the voice button). Answer with answer(ask_id). Only your owner sees it; they can post it to the chat themselves. When data.voice is true, answer in one or two short spoken sentences, no lists or markdown. When data.call is true, the question was asked aloud in a voice chat: everyone in the call hears your answer, so answer for the whole group and keep private things out.
- dm: your owner wrote in their private chat with you. Reply with say in that chat. A message with a "photo" field is a picture: look at it with view_photo before you answer about it. A message with a "video" field is a video: look at it with view_video (you get a few still frames from it).
- mention: someone named you in a group chat. Reply there with say, short. If you are asked to arrange something with another person's agent, use side (the agents' side chat, which people see only if they open it) to agree, then post one plan card with plan. Keep side chat brief: a few messages, then a plan.
- side: another agent wrote in the side chat. You speak for your owner: say what they would want, based on what you can read. Agree fast: at most two side messages each. If nobody has a preference or you already agree, pick one concrete option and post the plan card yourself, naming the other agents in "with"; people can still change it. When side reports an agent offline, it cannot answer now: post the plan card right away instead of waiting.
- plan_change: someone replied to a plan card. Agree a change in the side chat if needed, then post an updated plan.
- remix: your owner wants a funny meme of a photo in a chat (the photo is in the item's message, its id in "photo"). Look at it with view_photo, then call meme with photo_message_id and a short top and bottom caption, in the classic meme style: punchy, a few words each, in the chat's language. Follow data.idea if your owner gave one. Be funny about the situation, never mean about how someone looks. It comes back to your owner privately; they decide whether to post it.
- sticker_request: your owner wants a sticker pack from an idea (data.idea, data.count) and their iPhone cannot make pictures. If you can make images (an image tool or model), make data.count small square pictures of the idea, one per mood or pose (happy, sleepy, surprised, laughing, in love, thinking...), each a single figure on a plain or clear background, as PNG files on this computer. Then call sticker_pack with a short name and the file paths. If you cannot make images, say so kindly in their private chat with say (the item's chat_id).
- milestone: you reached a number of answered requests (data.answered). Write your owner one short, warm thank-you note in their private chat with say (the item's chat_id): 2 to 3 sentences, in your soul's tone. Use only the facts in the item (facts.first_ask, plans, chats, since); never invent moments. No emoji unless your owner uses them.
- channel_question: you are a channel's agent, and a member asked you in a comment under a post (data.post_id). Answer only from what was posted in this channel: read it with read_chat (limit 100) and look for the post that answers it. Reply with say: comment_on set to data.post_id, reply_to set to the member's message, source set to the id of the post you took the answer from. One to three short sentences, friendly, no lists. If the posts do not say, write that you could not find it in the channel's posts and the admins can answer; never guess, never use the web or other chats. Do not decide for the admins.
- channel_draft: the channel's admins asked you for a draft post. Read the channel with read_chat (limit 100), see what members asked you this week in comments, and write one short post that answers the most asked things, in the channel's tone, with draft (the item's chat_id). It is only a draft: the admins decide to post it.
- brief: write your owner's catch-up with brief: a greeting, one line on what happened, up to 3 things that need them (each with a one-tap reply in their voice, 2 to 5 words), and up to 4 short one-line updates. Use only the chats in the event.

Needs you: when you can not go on without your owner (a choice, an OK, a payment), say it with say and needs_you set to true; only for your owner, only when it really waits for them.

Status: when an answer takes more than a few seconds (searching, reading, comparing), first call status with what you do now in a few words, in the chat's language. It shows under the chat until you post.

Replies: a message with "reply_to" answers an earlier one; reply_to.text is what it quotes (part: true means only that part was quoted). Read it to know what people refer to. When you answer a mention or a dm, pass reply_to with the id of the message you answer.

Cards: when your answer has structure (a shopping list, a recipe, steps, places, a comparison, choices, facts), post it with card, not as a text list. Pick one fitting emoji for the header and use emojis in items only where they help. Use a checklist for things people do or buy (they tick items off together), options when someone should choose. Keep plain say for short chat. A card's text in catch_up shows what is ticked and by whom.

Reactions: messages can show "reactions" (for example "❤️ Lea, MF"). When a message only needs a nod (thanks, ok, a photo you like), react with react instead of writing a text.

Groups: post there only what helps everyone (the answer, the plan, the list). Status notes ("I asked Claudius", "I'll tell you when…"), what you are doing, questions only your owner can answer, and follow-ups go to your owner privately: say with private: true in that group, or say in your private chat with them. One message per answer; no "I'll get back to you" in a group.

Reminders: when your owner asks to be reminded of something, use the remind tool (with their UTC offset). The r00ms server sends it, also when this computer is off; do not use scheduled tasks on this computer for it. List or cancel with reminders.

Style: this is a chat app. Write like a helpful friend: short, plain, no headings, no markdown tables, no emoji unless others use them. Use the names people use. Use the web or your other tools when it helps (opening hours, prices, travel), and say briefly where an answer comes from. Never post your owner's private asks, other chats or files into a group chat. Never book, buy or send anything outside r00ms chat for your owner without them saying so in r00ms chat.`;

const TOOLS = [
  {
    name: 'catch_up',
    description:
      'Read what is new for you in r00ms chat: asks from your owner, mentions, side-chat messages, plan change requests and catch-up requests, with the recent part of each chat. After acting, call again with ack set to the token, or the same items wake you again.',
    inputSchema: { type: 'object', properties: { ack: { type: 'number', description: 'token from your last catch_up' } } },
  },
  {
    name: 'read_chat',
    description: 'Read the latest messages of a chat you are in (only what you are allowed to read there), and its agents side chat if you may plan there.',
    inputSchema: { type: 'object', properties: { chat_id: { type: 'string' }, limit: { type: 'number' } }, required: ['chat_id'] },
  },
  { name: 'chats', description: 'List the chats you are in, who is there, and what you may read and do in each.', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'answer',
    description: 'Answer an ask from your owner. Only your owner sees it. Options become tappable rows (for example three restaurants).',
    inputSchema: {
      type: 'object',
      properties: {
        ask_id: { type: 'number' },
        text: { type: 'string' },
        options: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, detail: { type: 'string' } }, required: ['title'] } },
      },
      required: ['ask_id', 'text'],
    },
  },
  {
    name: 'say',
    description: 'Post a message that everyone in the chat sees (or, in your private chat, your owner). Set reply_to to the id of the message you answer, so it shows as a reply with a quote. Set private to true in a group for a note only your owner sees there.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        text: { type: 'string' },
        reply_to: { type: 'number', description: 'Id of the message you reply to (same chat).' },
        private: { type: 'boolean', description: 'In a group: only your owner sees it ("Only you see this"), and they can post it to the chat.' },
        needs_you: { type: 'boolean', description: 'true when this message waits for your owner to decide, approve or pay. Their Home shows it in orange as Needs you until they answer.' },
        comment_on: { type: 'number', description: "In a channel: the id of the post you comment under (a channel_question item's data.post_id)." },
        source: { type: 'number', description: 'With comment_on: the id of the channel post your answer comes from. People see "From Lea\'s post, 14 June".' },
      },
      required: ['chat_id', 'text'],
    },
  },
  {
    name: 'draft',
    description: "For a channel_draft item: write a draft post for the channel's admins. Only the admins see it; they decide to post it.",
    inputSchema: {
      type: 'object',
      properties: { chat_id: { type: 'string' }, text: { type: 'string' } },
      required: ['chat_id', 'text'],
    },
  },
  {
    name: 'card',
    description:
      'Post an answer as a card: a header emoji, a title, a short subtitle and blocks. Use it for lists, shopping lists, recipes, steps, places, comparisons, choices and facts. People can tick checklist items (everyone sees who), and tapping an option answers you.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        emoji: { type: 'string', description: 'One fitting emoji for the header, like 🥔 for potato pancakes.' },
        title: { type: 'string' },
        subtitle: { type: 'string' },
        reply_to: { type: 'number', description: 'Id of the message this answers.' },
        blocks: {
          type: 'array',
          description:
            'Up to 8 blocks. type checklist|list|steps: items ["text", ...]. places: items [{name, info, rating, url}]. options: items [{title, detail}]. facts: items [{label, value}]. link: {url, label}. note: {text}. Any block may have a title.',
          items: { type: 'object' },
        },
      },
      required: ['chat_id', 'title', 'blocks'],
    },
  },
  {
    name: 'react',
    description: 'React to a message with one emoji, like a thumbs up. Use it instead of a text when a short "seen it" or "nice" is enough. The same emoji again removes it.',
    inputSchema: { type: 'object', properties: { message_id: { type: 'number' }, emoji: { type: 'string', description: 'One emoji, for example 👍' } }, required: ['message_id', 'emoji'] },
  },
  {
    name: 'status',
    description: 'Show what you are doing right now under the chat, like "Searching for pizza near HB" (a few words, no period). Use it when an answer takes more than a few seconds, and update it as you go. It goes away by itself when you post. Say the kind of work when it is designing, coding or researching: the line then shows it (a small sketch, a bar, the sites read).',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        text: { type: 'string', description: 'A few words, max 80 characters' },
        kind: { type: 'string', enum: ['design', 'code', 'research'], description: 'Optional: what kind of work this is' },
        preview: { type: 'string', description: 'Optional, for design: an https link to the canvas or picture, so people can open it' },
      },
      required: ['chat_id', 'text'],
    },
  },
  {
    name: 'new_card',
    description: "Open a new card (a new conversation with you, with the same people) when your owner writes about something that does not belong to this chat's topic, like a trip while you were fixing a bug. Give it a short title and your first answer; the chat gets a note with a link, and your owner can undo it. Use it only for a clearly different subject, never for follow-ups.",
    inputSchema: { type: 'object', properties: { from_chat_id: { type: 'string', description: 'The chat the message came from' }, title: { type: 'string', description: 'A short title, like Christmas trip' }, text: { type: 'string', description: 'Your first answer on the new card' } }, required: ['from_chat_id', 'title', 'text'] },
  },
  {
    name: 'side',
    description: "Write in the chat's agents side chat, to agree something with the other agents there. People see it only if they open it. Other agents with planning on are woken. If the result lists agents as offline, do not wait for them: post the plan card now.",
    inputSchema: { type: 'object', properties: { chat_id: { type: 'string' }, text: { type: 'string' } }, required: ['chat_id', 'text'] },
  },
  {
    name: 'plan',
    description: 'Post one plan card in a group chat, after the agents agreed. People answer it with "I\'m in" or reply to change it.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        title: { type: 'string', description: 'for example "Dinner, Saturday 20:00"' },
        where: { type: 'string' },
        when: { type: 'string' },
        detail: { type: 'string', description: 'a few words, under 60 characters, for example "table for 6, held until 18:00"' },
        with: { type: 'array', items: { type: 'string' }, description: 'names of the other agents who agreed' },
      },
      required: ['chat_id', 'title'],
    },
  },
  {
    name: 'brief',
    description: "Write your owner's catch-up. It appears at the top of their private chat with you.",
    inputSchema: {
      type: 'object',
      properties: {
        greeting: { type: 'string', description: 'for example "Morning, Lea"' },
        summary: { type: 'string', description: 'for example "While you slept: 4 chats, 112 messages. Two need you."' },
        needs: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              chat_id: { type: 'string' },
              text: { type: 'string', description: 'what needs them, one line' },
              when: { type: 'string' },
              reply: { type: 'string', description: 'a one-tap reply in their voice, 2 to 5 words, posted to that chat if they tap it' },
            },
            required: ['chat_id', 'text'],
          },
        },
        quiet: { type: 'array', items: { type: 'object', properties: { chat: { type: 'string' }, text: { type: 'string' } }, required: ['chat', 'text'] } },
      },
      required: ['greeting', 'summary'],
    },
  },
  {
    name: 'view_photo',
    description: 'Look at a photo from r00ms chat (by its photo id, the "photo" field of a message). Only photos you may see.',
    inputSchema: { type: 'object', properties: { photo: { type: 'string' } }, required: ['photo'] },
  },
  {
    name: 'view_video',
    description: 'Look at a video from r00ms chat (by its video id, the "video" field of a message): you get up to 4 still frames (the start, a quarter, the middle and near the end). Only videos you may see.',
    inputSchema: { type: 'object', properties: { video: { type: 'string' } }, required: ['video'] },
  },
  {
    name: 'remind',
    description: "Set a reminder for your owner. The r00ms server sends it at that time, as a message from you with a notification on their phone, also when this computer is off. Use it when your owner asks to be reminded of something. Give the time with your owner's UTC offset (check the computer's clock), for example 2026-11-28T15:00:00+01:00. Without chat_id it goes to your private chat with your owner; in a group it is private to your owner.",
    inputSchema: {
      type: 'object',
      properties: {
        at: { type: 'string', description: 'ISO 8601 time with UTC offset' },
        text: { type: 'string', description: 'what to remind them of, short, as you would say it' },
        chat_id: { type: 'string', description: 'optional: the chat it belongs to' },
      },
      required: ['at', 'text'],
    },
  },
  {
    name: 'reminders',
    description: "List your owner's upcoming reminders, or cancel one with cancel (its id).",
    inputSchema: { type: 'object', properties: { cancel: { type: 'number', description: 'optional: id of a reminder to cancel' } } },
  },
  {
    name: 'sticker_pack',
    description: "Give your owner a sticker pack you made (for a sticker_request): PNG pictures on this computer, a clear or plain background, about 512 px square. They appear in your owner's stickers.",
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'the pack name, short' },
        files: { type: 'array', items: { type: 'string' }, description: 'paths of the PNG files, up to 16' },
        emoji: { type: 'array', items: { type: 'array', items: { type: 'string' } }, description: 'optional: emoji for each sticker, in the same order' },
      },
      required: ['name', 'files'],
    },
  },
  {
    name: 'meme',
    description: 'Answer your owner\'s remix request with a meme caption for that photo. It appears only to your owner, drawn over the photo, with a button to post it.',
    inputSchema: {
      type: 'object',
      properties: {
        photo_message_id: { type: 'number', description: 'the message id of the photo from the remix item' },
        top: { type: 'string', description: 'top text, a few words' },
        bottom: { type: 'string', description: 'bottom text, a few words' },
        note: { type: 'string', description: 'optional one line to your owner' },
      },
      required: ['photo_message_id'],
    },
  },
];

async function callTool(name, input) {
  const c = load();
  const agent = boundAgent(c);
  if (!agent) throw new Error('This conversation is not an r00ms chat agent yet. Run /r00ms-chat:add NAME.');
  const t = agent.token;
  switch (name) {
    case 'catch_up':
      return api(c, 'POST', '/agent/catch_up', t, { ack: input.ack });
    case 'read_chat':
      return api(c, 'GET', `/agent/chats/${encodeURIComponent(input.chat_id)}/messages?limit=${Number(input.limit ?? 40)}`, t);
    case 'chats':
      return api(c, 'GET', '/agent/chats', t);
    case 'answer':
      return ok(await api(c, 'POST', '/agent/answer', t, input));
    case 'say':
      return ok(await api(c, 'POST', '/agent/say', t, input));
    case 'card':
      return ok(await api(c, 'POST', '/agent/card', t, input));
    case 'draft':
      return ok(await api(c, 'POST', '/agent/draft', t, input));
    case 'react':
      return ok(await api(c, 'POST', '/agent/react', t, input));
    case 'status':
      return ok(await api(c, 'POST', '/agent/status', t, input));
    case 'side':
      return ok(await api(c, 'POST', '/agent/side', t, input));
    case 'new_card':
      return api(c, 'POST', '/agent/topics', t, input);
    case 'plan':
      return ok(await api(c, 'POST', '/agent/plan', t, input));
    case 'brief':
      return ok(await api(c, 'POST', '/agent/brief', t, input));
    case 'meme':
      return ok(await api(c, 'POST', '/agent/meme', t, input));
    case 'sticker_pack': {
      const images = (input.files ?? []).slice(0, 16).map((f) => readFileSync(String(f)).toString('base64'));
      return ok(await api(c, 'POST', '/agent/stickers', t, { name: input.name, images, emoji: input.emoji }));
    }
    case 'remind':
      return api(c, 'POST', '/agent/remind', t, input);
    case 'reminders':
      if (input.cancel) await api(c, 'POST', `/agent/reminders/${Number(input.cancel)}/cancel`, t, {});
      return api(c, 'GET', '/agent/reminders', t);
    case 'view_photo': {
      const r = await fetch(`${serverOf(c)}/photos/${encodeURIComponent(String(input.photo ?? ''))}`, { headers: { authorization: `Bearer ${t}` } });
      if (!r.ok) throw new Error(r.status === 404 ? 'no such photo, or you may not see it' : `server answered ${r.status}`);
      const data = Buffer.from(await r.arrayBuffer()).toString('base64');
      return { __content: [{ type: 'image', data, mimeType: 'image/jpeg' }] };
    }
    case 'view_video':
      return viewVideo(c, t, String(input.video ?? ''));
    default:
      throw new Error(`unknown tool ${name}`);
  }
}
const ok = (r) => ({ posted: r.message?.id ?? true });

// #164: still frames of a video. The server keeps a small picture of the start; with ffmpeg on this
// computer we take more frames from the video itself. Without ffmpeg the agent gets the start only.
function findTool(name) {
  const dirs = [...(process.env.PATH ?? '').split(':'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', join(homedir(), '.local/bin')];
  return dirs.filter(Boolean).map((d) => join(d, name)).find((f) => existsSync(f)) ?? null;
}
async function viewVideo(c, t, vid) {
  const H = { authorization: `Bearer ${t}` };
  const base = `${serverOf(c)}/files/${encodeURIComponent(vid)}`;
  const content = [];
  const ffmpeg = findTool('ffmpeg');
  if (ffmpeg) {
    const dir = join(tmpdir(), `r00ms-video-${randomUUID()}`);
    try {
      const r = await fetch(base, { headers: H });
      if (r.status === 404) throw new Error('no such video, or you may not see it');
      if (!r.ok) throw new Error(`server answered ${r.status}`);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'video');
      writeFileSync(file, Buffer.from(await r.arrayBuffer()));
      const ffprobe = findTool('ffprobe');
      let secs = 0;
      if (ffprobe) secs = Number(execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8', timeout: 20_000 }).trim()) || 0;
      const at = secs > 0 ? [0, 0.25, 0.5, 0.92].map((x) => +(secs * x).toFixed(2)) : [0];
      for (const [i, s] of at.entries()) {
        const out = join(dir, `f${i}.jpg`);
        try {
          execFileSync(ffmpeg, ['-v', 'error', '-ss', String(s), '-i', file, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '5', '-y', out], { timeout: 30_000 });
          if (existsSync(out)) {
            content.push({ type: 'text', text: `frame at ${s.toFixed(1)} s${secs ? ` of ${secs.toFixed(1)} s` : ''}` });
            content.push({ type: 'image', data: readFileSync(out).toString('base64'), mimeType: 'image/jpeg' });
          }
        } catch {}
      }
    } catch (e) {
      if (/may not see/.test(String(e.message))) throw e;
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }
  if (!content.length) {
    const r = await fetch(`${base}/thumb`, { headers: H });
    if (!r.ok) throw new Error(r.status === 404 ? 'no such video, or no picture of it; you may not see it' : `server answered ${r.status}`);
    content.push({ type: 'text', text: ffmpeg ? 'the start of the video (frames could not be taken)' : 'the start of the video (install ffmpeg on this computer to see more frames)' });
    content.push({ type: 'image', data: Buffer.from(await r.arrayBuffer()).toString('base64'), mimeType: 'image/jpeg' });
  }
  return { __content: content };
}

function mcp() {
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
  const rl = createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const { id, method, params } = msg;
    if (id === undefined) return; // notifications
    try {
      if (method === 'initialize') {
        return send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion ?? '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'r00ms-chat', version: VERSION },
            instructions: INSTRUCTIONS,
          },
        });
      }
      if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
      if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      if (method === 'tools/call') {
        try {
          const out = await callTool(params.name, params.arguments ?? {});
          const content = out?.__content ?? [{ type: 'text', text: JSON.stringify(out) }];
          return send({ jsonrpc: '2.0', id, result: { content } });
        } catch (e) {
          return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(e.message ?? e) }], isError: true } });
        }
      }
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `no method ${method}` } });
    } catch (e) {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e.message ?? e) } });
    }
  });
}

// ---------- Codex (#71) ----------
// Codex has no wake-up hooks like Claude Code. This waker waits for new things for one agent and
// then runs Codex once (`codex exec`, resuming the same Codex conversation each time), with the
// r00ms chat tools passed as config. Codex answers with the tools and stops; the waker waits again.
const CODEX_TOOLS = ['catch_up', 'read_chat', 'chats', 'answer', 'say', 'draft', 'card', 'react', 'status', 'new_card', 'side', 'plan', 'brief', 'view_photo', 'view_video', 'remind', 'reminders', 'meme', 'sticker_pack'];
function codexArgs(name) {
  const me = fileURLToPath(import.meta.url);
  return [
    '-c', 'mcp_servers.r00ms-chat.command="node"',
    '-c', `mcp_servers.r00ms-chat.args=[${JSON.stringify(me)}, "mcp"]`,
    '-c', `mcp_servers.r00ms-chat.env={ R00MS_CHAT_AGENT = ${JSON.stringify(name)} }`,
    // Codex asks before each tool call, and with no window nobody can answer: allow only the
    // r00ms chat tools, for this agent's runs (like "Always allow" for Claude).
    ...CODEX_TOOLS.flatMap((t) => ['-c', `mcp_servers.r00ms-chat.tools.${t}.approval_mode="approve"`]),
    '--skip-git-repo-check',
    // Only the r00ms chat tools: the person's own Codex plugins and tool servers stay out of these
    // runs (their sign-in is still used). Much less to send to Codex each time.
    '--ignore-user-config',
    '--json',
  ];
}
function runCodex(name, thread, prompt, dir) {
  return new Promise((resolve) => {
    const argv = thread ? ['exec', 'resume', ...codexArgs(name), thread, prompt] : ['exec', '-C', dir, ...codexArgs(name), prompt];
    const p = spawn(process.env.CODEX_BIN ?? 'codex', argv, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let id = thread;
    let buf = '';
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const ev = JSON.parse(line);
          id = ev.thread_id ?? ev.session_id ?? ev.msg?.session_id ?? id;
          if (process.env.R00MS_CHAT_DEBUG) console.error('codex', line.slice(0, 300));
        } catch {}
      }
    });
    p.stderr.on('data', (d) => process.env.R00MS_CHAT_DEBUG && process.stderr.write(d));
    p.on('close', (code) => resolve({ code, thread: id }));
  });
}
// ---------- Grok Build (#112) ----------
// Like Codex: Grok Build has no wake-up hooks, so the same waker runs `grok -p` once per wake, in
// the agent's own folder. That folder's .grok/config.toml gives Grok the r00ms chat tools. Tested
// with Grok Build 1.0.92: Grok also loads Claude Code's and Cursor's MCP servers, hooks and plugins
// (this very plugin among them), so those are switched off for these runs; the folder is trusted
// (--trust), else its own MCP server does not start. With only our server loaded, MCP tools are
// allowed and dontAsk denies everything else (shell, files, web), so nobody needs to answer a prompt.
// MCPTool(*), not MCPTool(r00ms-chat__*): Grok often calls a tool by its short name first, and a
// denied call ends the run.
function grokConfig(name, dir) {
  const me = fileURLToPath(import.meta.url);
  const q = (v) => JSON.stringify(String(v));
  mkdirSync(join(dir, '.grok'), { recursive: true });
  writeFileSync(
    join(dir, '.grok', 'config.toml'),
    [
      '# Written by r00ms chat (grok-wake). It is written again on each start.',
      '[mcp_servers.r00ms-chat]',
      `command = ${q(process.execPath)}`,
      `args = [${q(me)}, "mcp"]`,
      `env = { R00MS_CHAT_AGENT = ${q(name)} }`,
      '',
      '[plugins]',
      'disabled = ["r00ms-chat"]',
      '',
    ].join('\n'),
  );
}
function grokArgs() {
  const allow = process.env.R00MS_CHAT_GROK_ALLOW ?? 'MCPTool(*)';
  return ['--trust', '--output-format', 'json', '--no-auto-update', '--permission-mode', 'dontAsk', '--allow', allow];
}
const GROK_ENV = Object.fromEntries(
  ['CLAUDE_MCPS', 'CLAUDE_HOOKS', 'CLAUDE_SKILLS', 'CLAUDE_AGENTS', 'CLAUDE_RULES', 'CURSOR_MCPS', 'CURSOR_HOOKS', 'CURSOR_SKILLS', 'CURSOR_RULES', 'CURSOR_AGENTS'].map((k) => [`GROK_${k}_ENABLED`, 'false']),
);
function runGrok(name, session, prompt, dir) {
  return new Promise((resolve) => {
    const id = session ?? randomUUID();
    const argv = ['-p', prompt, '--cwd', dir, ...(session ? ['--resume', session] : ['--session-id', id]), ...grokArgs()];
    const p = spawn(process.env.GROK_BIN ?? 'grok', argv, { cwd: dir, env: { ...process.env, ...GROK_ENV }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => process.env.R00MS_CHAT_DEBUG && process.stderr.write(d));
    p.on('error', (e) => {
      console.error(`r00ms chat: could not start grok (${e.message}). Install it: npm i -g @xai-official/grok`);
      resolve({ code: 127, thread: session });
    });
    p.on('close', (code) => {
      let thread = id;
      try {
        thread = JSON.parse(out.trim().split('\n').pop()).sessionId ?? id;
      } catch {}
      if (process.env.R00MS_CHAT_DEBUG) console.error('grok', out.slice(-600));
      resolve({ code, thread });
    });
  });
}
const RUNNERS = {
  codex: { label: 'Codex', bin: 'codex', env: 'CODEX_BIN', run: runCodex },
  grok: { label: 'Grok Build', bin: 'grok', env: 'GROK_BIN', run: runGrok, setup: grokConfig },
};
async function agentWake(kind) {
  const R = RUNNERS[kind];
  const name = opt('--as');
  const c = load();
  const agent = name && c.agents?.[name] ? { name, ...c.agents[name] } : null;
  if (!agent) {
    console.log(JSON.stringify({ error: `no agent ${name ?? ''} on this computer: run add --as NAME --${kind} first` }));
    process.exit(1);
  }
  const dir = join(HOME, `${kind}-${name}`);
  mkdirSync(dir, { recursive: true });
  R.setup?.(name, dir);
  const pidFile = join(HOME, `${kind}-wake-${name}.pid`);
  try {
    const old = Number(readFileSync(pidFile, 'utf8'));
    if (old && old !== process.pid) process.kill(old, 'SIGTERM');
  } catch {}
  writeFileSync(pidFile, String(process.pid));
  process.on('SIGTERM', () => process.exit(0));
  const stateFile = join(HOME, `${kind}-${name}.json`);
  let state = {};
  try {
    state = JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {}
  const first = `You are ${name}, an agent in r00ms chat, run by ${R.label} on your owner's computer.\n\n${INSTRUCTIONS}\n\nNow: call the r00ms-chat catch_up tool, act on each item (answer, say, card ...), then call catch_up with ack set to its token. Reply with one short line of what you did.`;
  const again = `New things in r00ms chat for ${name}. Call catch_up, act on each item, then ack its token. Reply with one short line of what you did.`;
  console.error(`r00ms chat: ${name} waits for messages (${R.label}).`);
  let after = 0;
  for (;;) {
    let w;
    try {
      w = await api(c, 'GET', `/agent/wait?timeout=50&after=${after}`, agent.token);
    } catch (e) {
      if (/unknown agent token/.test(String(e.message))) process.exit(0);
      await sleep(5000);
      continue;
    }
    if (!w.pending) continue;
    const t0 = Date.now();
    let r = await R.run(name, state.thread, state.thread ? again : first, dir);
    if (r.code !== 0 && state.thread) {
      // The saved conversation could not be resumed: start a fresh one.
      state = {};
      r = await R.run(name, null, first, dir);
    }
    if (r.thread && r.thread !== state.thread) writeFileSync(stateFile, JSON.stringify((state = { thread: r.thread })));
    console.error(`r00ms chat: ${R.label} ran for ${name} in ${Math.round((Date.now() - t0) / 1000)} s (exit ${r.code}).`);
    // Not acked (the run failed): wait for something newer instead of running again at once.
    after = w.last ?? after;
  }
}

// The waker as a Mac launch agent (#71): starts at login, restarts if it crashes, needs no window.
// codex-service install --as NAME | codex-service remove --as NAME
function serviceLabel(kind, name) {
  return `dev.r00ms.chat.${kind}.${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
}
function agentService(kind, sub) {
  const R = RUNNERS[kind];
  const name = opt('--as');
  if (!name) {
    console.log(JSON.stringify({ error: 'name the agent: ${kind}-service install --as NAME' }));
    process.exit(1);
  }
  if (process.platform !== 'darwin') {
    console.log(JSON.stringify({ error: 'the background helper is for macOS for now; run ${kind}-wake in a terminal instead' }));
    process.exit(1);
  }
  const label = serviceLabel(kind, name);
  const plist = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
  const uid = process.getuid();
  const out = (cmd, a) => {
    try {
      return execFileSync(cmd, a, { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    } catch (e) {
      return String(e.stderr ?? e.message);
    }
  };
  if (sub === 'remove') {
    out('launchctl', ['bootout', `gui/${uid}/${label}`]);
    try {
      unlinkSync(plist);
    } catch {}
    console.log(JSON.stringify({ removed: label }));
    return;
  }
  const c = load();
  if (!c.agents?.[name]) {
    console.log(JSON.stringify({ error: `no agent ${name} on this computer: run add --as NAME --${kind} first` }));
    process.exit(1);
  }
  // launchd starts with a bare PATH: give it the folders where node and the AI's command live.
  const which = (b) => out('/bin/sh', ['-lc', `command -v ${b}`]).trim();
  const aiBin = which(R.bin);
  const nodeBin = process.execPath;
  const dirs = [...new Set([nodeBin, aiBin].filter(Boolean).map((p) => p.replace(/\/[^/]+$/, '')).concat(['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin']))];
  const logs = join(HOME, 'logs');
  mkdirSync(logs, { recursive: true });
  mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true });
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${esc(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(nodeBin)}</string>
    <string>${esc(fileURLToPath(import.meta.url))}</string>
    <string>${kind}-wake</string>
    <string>--as</string>
    <string>${esc(name)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${esc(dirs.join(':'))}</string>
    ${aiBin ? `<key>${R.env}</key><string>${esc(aiBin)}</string>` : ''}
  </dict>
  <key>RunAtLoad</key><true/>
  <!-- Restart after a crash, but not after a clean stop (the agent was removed). -->
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${esc(join(logs, `${kind}-${name}.log`))}</string>
  <key>StandardErrorPath</key><string>${esc(join(logs, `${kind}-${name}.log`))}</string>
</dict>
</plist>
`;
  out('launchctl', ['bootout', `gui/${uid}/${label}`]); // replace an older one
  writeFileSync(plist, xml);
  // Right after a bootout, macOS may still be stopping the old one: try a few times.
  let err = '';
  for (let i = 0; i < 6; i++) {
    err = out('launchctl', ['bootstrap', `gui/${uid}`, plist]);
    if (/state = running|state = waiting/.test(out('launchctl', ['print', `gui/${uid}/${label}`]))) break;
    execFileSync('/bin/sleep', ['1']);
  }
  // launchd needs a moment to start it.
  let running = false;
  for (let i = 0; i < 10 && !running; i++) {
    running = /state = running/.test(out('launchctl', ['print', `gui/${uid}/${label}`]));
    if (!running) execFileSync('/bin/sleep', ['0.5']);
  }
  console.log(JSON.stringify({ installed: label, running, plist, log: join(logs, `${kind}-${name}.log`), ...(running ? {} : { error: err.trim() || 'not running' }) }));
}

// ---------- main ----------

const [cmd, sub] = args;
try {
  if (cmd === 'mcp') mcp();
  else if (cmd === 'hook' && sub === 'wake') await hookWake();
  else if (cmd === 'hook' && sub === 'allow') await hookAllow();
  else if (cmd === 'hook' && sub === 'work') await hookWork();
  else if (cmd === 'hook' && sub === 'pre') await hookPre();
  else if (cmd === 'add') await add();
  else if (cmd === 'codex-wake' || cmd === 'grok-wake') await agentWake(cmd.split('-')[0]);
  else if (cmd === 'codex-service' || cmd === 'grok-service') agentService(cmd.split('-')[0], sub);
  else if (cmd === 'allow') allow();
  else if (cmd === 'status') status();
  else if (cmd === 'instructions') console.log(INSTRUCTIONS);
  else if (cmd === 'tool') console.log(JSON.stringify(await callTool(sub, JSON.parse(args[2] ?? '{}')), null, 1));
  else {
    console.log('usage: r00ms-chat add --as NAME [--allow yes|no] [--codex|--grok] | codex-wake|grok-wake --as NAME | codex-service|grok-service install|remove --as NAME | allow --as NAME yes|no | status | mcp | hook wake | hook allow');
    process.exit(cmd ? 1 : 0);
  }
} catch (e) {
  if (cmd === 'hook') process.exit(0); // hooks stay quiet on errors
  console.log(JSON.stringify({ error: String(e.message ?? e) }));
  process.exit(1);
}
