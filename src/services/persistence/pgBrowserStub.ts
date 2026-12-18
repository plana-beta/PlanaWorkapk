/**
 * Browser stub for 'pg'
 * Prevents Vite dev server and client build from attempting to prebundle node-postgres,
 * postgres-bytea, pg-types, and Node native modules (net, tls, Buffer) in browser contexts.
 */

export class Pool {
  constructor() {
    // Only thrown if instantiated directly in browser
    if (typeof window !== 'undefined') {
      console.warn('[pgBrowserStub] pg.Pool was instantiated in browser context. Direct DB connections must use backend proxy.');
    }
  }
  on() { return this; }
  connect() { return Promise.reject(new Error('pg.Pool cannot connect from browser.')); }
  query() { return Promise.reject(new Error('pg.Pool cannot query from browser.')); }
  end() { return Promise.resolve(); }
}

export class Client {
  constructor() {
    if (typeof window !== 'undefined') {
      console.warn('[pgBrowserStub] pg.Client was instantiated in browser context.');
    }
  }
  connect() { return Promise.reject(new Error('pg.Client cannot connect from browser.')); }
  query() { return Promise.reject(new Error('pg.Client cannot query from browser.')); }
  end() { return Promise.resolve(); }
}

const pgStub = {
  Pool,
  Client
};

export default pgStub;
