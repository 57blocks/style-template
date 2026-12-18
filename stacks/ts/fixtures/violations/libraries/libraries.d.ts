// Type stubs so these fixtures compile without installing every library the
// rules know about. Only the calls' shapes matter to the rules.
declare module "axios" {
  export interface AxiosRequestConfig {
    url?: string;
    method?: string;
    baseURL?: string;
    headers?: Record<string, string>;
    timeout?: number;
    signal?: AbortSignal;
  }
  export interface AxiosStatic {
    (config: AxiosRequestConfig): Promise<unknown>;
    get(url: string, config?: AxiosRequestConfig): Promise<unknown>;
    post(url: string, data?: unknown, config?: AxiosRequestConfig): Promise<unknown>;
    create(config?: AxiosRequestConfig): AxiosStatic;
  }
  const axios: AxiosStatic;
  export default axios;
}
declare module "got" {
  interface Got {
    (url: string, options?: { timeout?: { request?: number } }): Promise<unknown>;
    extend(options: { prefixUrl?: string; timeout?: { request?: number } }): Got;
  }
  const got: Got;
  export default got;
}
declare module "knex" {
  export interface Knex {
    (table: string): Knex.QueryBuilder;
  }
  export namespace Knex {
    interface QueryBuilder extends Promise<unknown[]> {
      whereRaw(sql: string, bindings?: unknown[]): QueryBuilder;
      orderByRaw(sql: string): QueryBuilder;
    }
  }
}
declare module "postgres" {
  namespace postgres {
    interface Sql {
      (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]>;
      unsafe(query: string): Promise<unknown[]>;
    }
  }
  export default postgres;
}
declare module "sequelize" {
  export function literal(sql: string): unknown;
}
declare module "typeorm" {
  interface QueryBuilder {
    select(columns: string): QueryBuilder;
    from(table: string, alias: string): QueryBuilder;
    where(sql: string, params?: Record<string, unknown>): QueryBuilder;
    getRawMany(): Promise<unknown[]>;
  }
  export interface DataSource {
    createQueryBuilder(): QueryBuilder;
  }
}
declare module "drizzle-orm" {
  export const sql: { raw(query: string): unknown };
}
