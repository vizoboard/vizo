declare module "elkjs/lib/elk.bundled.js" {
  export default class ELK {
    constructor(opts?: Record<string, unknown>);
    layout(graph: unknown, opts?: Record<string, unknown>): Promise<unknown>;
  }
}
