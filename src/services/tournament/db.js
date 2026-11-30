import { executeQuery, withTransaction } from "../../database.js";

// Runs a query on a transaction connection when given one, else on the pool (with
// executeQuery's reconnect retry). Returns rows for SELECT, the result header for writes.
export async function q(conn, sql, params = []) {
    const clean = params.map(p => (p === undefined ? null : p));
    if (conn) {
        const [result] = await conn.execute(sql, clean);
        return result;
    }
    const result = await executeQuery(sql, clean);
    const first = result[0];
    return result.length === 1 && first?.constructor?.name === "ResultSetHeader" ? first : result;
}

// "?, ?, ?" for an IN (...) list. execute() doesn't expand arrays itself.
export const placeholders = list => list.map(() => "?").join(", ");

export { withTransaction };

// Thrown for anything the user did wrong (shown to them as-is), as opposed to bugs.
export class TournamentError extends Error {}
