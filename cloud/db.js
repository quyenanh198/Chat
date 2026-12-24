// The part of better-sqlite3 that the server uses, on the SQLite inside a Durable Object. Both are synchronous.
export function openDb({ sql, transactionSync }) {
  return {
    exec(statements) {
      sql.exec(statements);
    },
    prepare: (query) => ({
      all: (...values) => sql.exec(query, ...values).toArray(),
      get: (...values) => sql.exec(query, ...values).toArray()[0],
      run(...values) {
        sql.exec(query, ...values).toArray();
        return sql.exec('SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid').one();
      },
    }),
    transaction: (run) => (...args) => transactionSync(() => run(...args)),
  };
}
