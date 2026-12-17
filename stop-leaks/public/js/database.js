// A small key-value store in IndexedDB. It is used rather than localStorage
// because writes can be forced to disk at once. Chrome holds localStorage
// writes back for up to a minute, which a flat battery would lose.

const NAME = 'stop-leaks';
const TABLE = 'values';

const done = (request) =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

export class Database {
  constructor() {
    this.db = null;
    this.failed = false; // true while there are changes that could not be saved
    this.unsaved = new Map(); // key -> value, or undefined to delete
  }

  // Returns everything stored, as a Map. Never throws: without storage the
  // page still works, and says that nothing is being saved.
  async load() {
    try {
      await this._connect();
      const table = this.db.transaction(TABLE).objectStore(TABLE);
      const [keys, values] = await Promise.all([done(table.getAllKeys()), done(table.getAll())]);
      return new Map(keys.map((k, i) => [k, values[i]]));
    } catch (e) {
      console.warn('database:', e);
      this.failed = true;
      return new Map();
    }
  }

  set(key, value) {
    this.unsaved.set(key, value);
    this._flush();
  }

  delete(key) {
    this.set(key, undefined);
  }

  async _connect() {
    const request = indexedDB.open(NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(TABLE);
    const db = await done(request);
    db.onclose = () => { this.db = null; };
    this.db = db;
  }

  // Whatever fails to be written stays in `unsaved` and goes with the next
  // change, which is never more than a few seconds away while listening.
  _flush() {
    const batch = [...this.unsaved];
    const fail = (e) => {
      this.failed = true;
      console.warn('database:', e);
    };
    if (!this.db) {
      this.failed = true;
      this._connect().catch(fail);
      return;
    }
    try {
      const tx = this.db.transaction(TABLE, 'readwrite', { durability: 'strict' });
      const table = tx.objectStore(TABLE);
      for (const [key, value] of batch) {
        if (value === undefined) table.delete(key);
        else table.put(value, key);
      }
      tx.oncomplete = () => {
        for (const [key, value] of batch) if (this.unsaved.get(key) === value) this.unsaved.delete(key);
        this.failed = false;
      };
      tx.onabort = () => fail(tx.error);
    } catch (e) {
      this.db = null; // iPadOS can drop the connection under us
      fail(e);
    }
  }
}
