// An Express router that breaks BE-001 and BE-005 on purpose: handler files are
// found by path (routes/), not only by the Nest controller name.
// `// expect: XXX` applies to the next line; `// expect-clean: XXX` means it must not fire there.
import type { Request, Response } from "express";
// expect-clean: BE-001
import type { Pool } from "pg";
// expect: BE-001
import { Pool as Database } from "pg";

export const pool: Pool = new Database();

export async function getOrder(req: Request, res: Response): Promise<void> {
  try {
    res.json(await pool.query("select * from orders where id = $1", [req.params.id]));
  } catch (err) {
    // expect: BE-005
    res.status(500).json({ error: (err as Error).message });
    // expect-clean: BE-005
    res.status(500).json({ error: "internal error" });
  }
}
