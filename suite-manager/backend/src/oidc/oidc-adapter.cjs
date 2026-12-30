// Codes, sessions and grants live only in memory: each lasts minutes to days, and
// a restart that drops them costs the owner nothing, because every app keeps its
// own session and the next sign-in passes straight through on the MOS session.
// Clients are never stored here: they are derived from the installed apps.

// Anyone can start a sign-in, so what a stranger can create is capped in its own
// store and can never push out the owner's grants, codes and tokens.
const ANONYMOUS_MODELS = new Set(['Interaction', 'Session']);
const ANONYMOUS_CAP = 2_000;
const MAX_ENTRIES = 10_000;

class ModelStore {
  constructor(cap, now) {
    this.cap = cap;
    this.entries = new Map();
    this.now = now;
  }

  live(id) {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (entry.expiresAt && entry.expiresAt <= this.now()) {
      this.entries.delete(id);
      return undefined;
    }
    return entry;
  }

  makeRoom() {
    for (const id of this.entries.keys()) this.live(id);
    while (this.entries.size >= this.cap) this.entries.delete(this.entries.keys().next().value);
  }

  findBy(field, value) {
    for (const [id, entry] of this.entries) {
      if (entry.payload[field] === value && this.live(id)) return entry.payload;
    }
    return undefined;
  }
}

class MemoryArtifacts {
  constructor(now = () => Date.now()) {
    this.models = new Map();
    this.now = now;
  }

  storeFor(name) {
    if (!this.models.has(name)) this.models.set(name, new ModelStore(ANONYMOUS_MODELS.has(name) ? ANONYMOUS_CAP : MAX_ENTRIES, this.now));
    return this.models.get(name);
  }

  dropWhere(predicate) {
    for (const store of this.models.values()) {
      for (const [id, entry] of store.entries) if (predicate(entry.payload)) store.entries.delete(id);
    }
  }

  adapterFor(name) {
    const artifacts = this;
    const store = this.storeFor(name);
    return {
      async upsert(id, payload, expiresIn) {
        if (store.entries.size >= store.cap) store.makeRoom();
        store.entries.set(id, { expiresAt: expiresIn ? artifacts.now() + expiresIn * 1000 : null, payload });
      },
      async find(id) {
        return store.live(id)?.payload;
      },
      async findByUid(uid) {
        return store.findBy('uid', uid);
      },
      async findByUserCode(userCode) {
        return store.findBy('userCode', userCode);
      },
      async consume(id) {
        const entry = store.live(id);
        if (entry) entry.payload.consumed = Math.floor(artifacts.now() / 1000);
      },
      async destroy(id) {
        store.entries.delete(id);
      },
      async revokeByGrantId(grantId) {
        artifacts.dropWhere((payload) => payload.grantId === grantId);
      },
    };
  }
}

function clientAdapter(findClient) {
  const refuse = async () => { throw new Error('MOS derives its sign-in clients from the installed apps.'); };
  return {
    consume: refuse,
    destroy: refuse,
    async find(clientId) {
      return findClient(clientId) || undefined;
    },
    findByUid: async () => undefined,
    findByUserCode: async () => undefined,
    revokeByGrantId: refuse,
    upsert: refuse,
  };
}

// The factory also forgets everything one app holds, for when the owner turns its sign-in off.
function createAdapterFactory({ findClient, now }) {
  const artifacts = new MemoryArtifacts(now);
  const clients = clientAdapter(findClient);
  const factory = (name) => (name === 'Client' ? clients : artifacts.adapterFor(name));
  factory.forgetClient = (clientId) => artifacts.dropWhere((payload) => payload.clientId === clientId);
  return factory;
}

module.exports = { ANONYMOUS_CAP, MAX_ENTRIES, MemoryArtifacts, createAdapterFactory };
