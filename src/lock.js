// Keeps operational data away from the classifier. A conversation that calls a
// configured MCP server, or starts in a configured folder, is locked: neither
// its prompts nor its previous turn are sent. The reason is stored under the
// conversation id, so resume and plugin reloads keep it.

const REASONS = ['manual', 'query', 'folder', 'fork', 'unreadable'];
// Another session can hold the store for a moment; a refused write is retried.
const WRITE_TRIES = 3;
const READ_SLICES = 4;
const READ_SLICE_MS = 250;
// The built-in tools that read the resources of an MCP server name it in their input.
const RESOURCE_TOOLS = /^ReadMcpResource(?:Dir)?Tool$/i;

// reason: null when open, 'checking' until the stored record has been read,
// otherwise why nothing may be sent. session: the conversation it belongs to.
// left: the conversation before it — right after a change $.session.id() can
// still answer that one. first: the conversation the plugin started with, asked
// but maybe not answered yet. manual: a manual lock is in force although the current
// conversation is locked for a reason of its own. unsaved: reasons the store
// refused, by conversation; they are read before the store.
export function createLock() {
  return { reason: null, session: null, left: null, started: false, first: null, manual: false, forked: null,
    stored: null, unsaved: new Map(), writing: Promise.resolve() };
}

export function lockRules(options) {
  const servers = list(options.lockServers).map(serverName).filter(Boolean);
  const folders = list(options.lockFolders).map(entry => segments(entry).filter(part => !['.', '*', '**'].includes(part)).at(-1)).filter(Boolean);
  // Runs of _ match any length: the engine may shorten them in a connector name.
  // A plugin's server is named mcp__plugin_<plugin>_<server>__, so its own name matches too.
  const names = servers.length ? `(?:plugin_.+_)?_*(?:${servers.map(name => name.split(/_+/).join('_+')).join('|')})_*` : null;
  const named = names && new RegExp(`^${names}$`, 'i');
  const tools = names && new RegExp(`^(?:mcp__${names}__|ReadMcpResource(?:Dir)?Tool$)`, 'i');
  return {
    servers, folders, active: servers.length + folders.length > 0, tools,
    // A resource tool is a query only for a configured server; any other tool matched by name.
    queries: e => Boolean(tools) && (RESOURCE_TOOLS.test(e.tool) ? typeof e.server === 'string' && named.test(sanitize(e.server)) : tools.test(e.tool)),
    covers: cwd => segments(cwd).some(segment => folders.includes(segment)),
  };
}

function list(value) {
  return typeof value === 'string' ? value.split(/[,;\n\r，、]/).map(entry => entry.trim()).filter(Boolean) : [];
}

// The engine names a tool mcp__<server>__<tool>, with every character outside
// [A-Za-z0-9_-] of the server name turned into _. A pasted tool name is cut
// back to its server; a name made of nothing else keeps its underscores.
function serverName(entry) {
  const pasted = /^mcp__/i.test(entry);
  const clean = sanitize(pasted ? entry.slice(5).split('__')[0] : entry);
  return clean.replace(/^_+|_+$/g, '') || (pasted ? '' : clean);
}

function sanitize(value) {
  return value.replace(/[^A-Za-z0-9_-]/g, '_');
}

function segments(value) {
  return typeof value === 'string' ? value.normalize('NFC').toLowerCase().split(/[\\/]+/).filter(Boolean) : [];
}

// An engine call that does not answer must not hold a start or a request. The
// wait is sliced: a process that was stalled for a second must not take its own
// pause for a store that does not answer.
async function within($, work) {
  const timer = new AbortController();
  const wait = async () => {
    for (let slice = 0; slice < READ_SLICES; slice++) await $.clock.sleep(READ_SLICE_MS, { signal: timer.signal });
    throw new Error('no answer');
  };
  try { return await Promise.race([work, wait()]); } finally { timer.abort(); }
}

export async function conversationId($) {
  try {
    const id = await within($, $.session.id());
    return typeof id === 'string' && id !== '' ? id : null;
  } catch { return null; }
}

// The conversation the lock state belongs to: right after a change the engine
// can still answer the one that was left.
export async function currentConversation($, lock) {
  const { session, left } = lock;
  const now = await conversationId($);
  return now === null || now === left ? session : now;
}

// The stored reason of a conversation: null when there is none, 'unreadable'
// when it cannot be told.
async function storedReason($, lock, session) {
  if (session === null) return 'unreadable';
  try {
    await within($, lock.writing); // A lock set just before must be read back, not missed.
    const value = lock.unsaved.has(session) ? lock.unsaved.get(session) : await within($, $.store.get(`lock:${session}`));
    return value === undefined ? null : REASONS.includes(value) ? value : 'unreadable';
  } catch { return 'unreadable'; }
}

// Reads the stored lock of a conversation; fallback is the reason when none is
// stored. Nothing is sent until it is known, and a record that cannot be read
// counts as locked.
export async function readLock($, lock, fallback, id) {
  lock.reason = 'checking';
  const before = lock.session;
  const session = typeof id === 'string' ? id : await (id ?? conversationId($));
  if (lock.session !== before) return; // The conversation changed meanwhile.
  lock.session = session;
  const saved = await storedReason($, lock, session);
  if (lock.session !== session) return;
  // A query during the read locks, but does not hide a manual lock.
  if (lock.reason === 'query' && saved === 'manual') lock.reason = 'manual';
  if (lock.reason !== 'checking') return;
  const start = session !== null && session === lock.forked ? 'fork' : fallback;
  lock.reason = saved === 'unreadable' ? start ?? saved : saved ?? start;
  // Only what was really read counts as stored: not a reason the store refused,
  // and not 'unreadable', which is no knowledge to keep.
  lock.stored = lock.unsaved.has(session) || (saved === null && lock.reason !== 'unreadable') ? null : `${session} ${saved ?? 'unreadable'}`;
}

// Right before a prompt leaves: is this conversation still open? It may have
// changed without a signal, its record may have landed after a reload, or
// another process may have locked the same conversation.
export async function recheckLock($, lock, fallback) {
  const session = await conversationId($);
  if (session === null || session !== lock.session) return readLock($, lock, fallback, session ?? undefined);
  const saved = await storedReason($, lock, session);
  // A record that cannot be read now adds nothing: this conversation was decided
  // by a read or by unlock, and unlock must hold while the store is broken.
  if (saved === null || saved === 'unreadable' || lock.reason !== null || lock.session !== session) return;
  lock.reason = saved;
  lock.stored = lock.unsaved.has(session) ? null : `${session} ${saved}`;
}

// Stores the reason as it is now for the conversation as it is now. Writes run
// in order, so a slow one cannot undo a newer one. Never rejects; the answer is
// true when the lock of a conversation could not be stored for the first time.
export function saveLock($, lock, id) {
  if (lock.reason === 'checking') return Promise.resolve(false);
  const { reason, session: current } = lock;
  // Asked now: when its turn comes the conversation may have changed.
  const target = id ?? conversationId($);
  lock.writing = lock.writing.then(async () => {
    const session = (await target) ?? current;
    if (session === null || lock.stored === `${session} ${reason}`) return false;
    const key = `lock:${session}`;
    for (let attempt = 0; attempt < WRITE_TRIES; attempt++) {
      try {
        let value = reason;
        if (reason === null) await $.store.delete(key);
        else {
          let kept;
          try { kept = await within($, $.store.get(key)); } catch { /* Written anyway: a lost lock is worse. */ }
          // An automatic reason never replaces a manual lock.
          if (reason !== 'manual' && (kept === 'manual' || lock.unsaved.get(session) === 'manual')) value = 'manual';
          if (kept !== value) await $.store.set(key, value);
        }
        if (value !== reason && lock.session === session && lock.reason === reason) lock.reason = value;
        lock.stored = `${session} ${value}`;
        lock.unsaved.delete(session);
        return false;
      } catch { /* Retried, then left for the next turn. */ }
    }
    const first = !lock.unsaved.has(session);
    lock.unsaved.set(session, reason ?? undefined);
    return first && reason !== null;
  });
  return lock.writing;
}
