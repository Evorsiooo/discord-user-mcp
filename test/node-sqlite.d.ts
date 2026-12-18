// Minimal typing for Node's built-in SQLite, used only by the tests.
declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(path: string);
    prepare(query: string): { all(...bindings: unknown[]): unknown[]; run(...bindings: unknown[]): unknown };
  }
}
