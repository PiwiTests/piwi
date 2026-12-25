import { sql, type Column, type SQL } from 'drizzle-orm';

/** A timestamp column's UTC day, in whole days since 1970-01-01, as `trace_resource_days.day` counts them. */
export function utcDaySql(column: Column): SQL<number> {
  // SQLite keeps a timestamp as whole seconds, PostgreSQL as a timestamp without a time zone, in UTC.
  return column.getSQLType() === 'integer'
    ? sql<number>`${column} / 86400`
    : sql<number>`floor(extract(epoch FROM ${column}) / 86400)::int`;
}
