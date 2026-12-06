/// <reference types="node" />
/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue';

  const component: DefineComponent<object, object, unknown>;
  export default component;
}

declare module 'node:sqlite' {
  // Node.js 26.11+ aliases Database/Statement while @types/node 26.6.11 only declares *Sync
  export { DatabaseSync as Database, StatementSync as Statement } from 'node:sqlite';
}
